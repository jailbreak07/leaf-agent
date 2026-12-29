import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RuntimeRegistry, type RuntimeProfile } from '../src/index.ts';

function makeProfiles(rootDir: string): RuntimeProfile[] {
  return [
    {
      id: 'slot-a',
      agentType: 'agy',
      enabled: true,
      seedHomeDir: path.join(rootDir, 'seed-a'),
      upstreamProxyUrl: 'http://127.0.0.1:18101',
      maxConcurrency: 1,
      weight: 1,
    },
    {
      id: 'slot-b',
      agentType: 'agy',
      enabled: true,
      seedHomeDir: path.join(rootDir, 'seed-b'),
      upstreamProxyUrl: 'http://127.0.0.1:18102',
      maxConcurrency: 1,
      weight: 1,
    },
  ];
}

function acquire(registry: RuntimeRegistry, modelFamily?: string) {
  return registry.acquire({
    agentType: 'agy',
    actorId: 'actor-1',
    actorKind: 'worker',
    ...(modelFamily ? { modelFamily } : {}),
    priorRuntimeId: null,
    priorSessionId: null,
    priorLastTurnAtMs: null,
    priorCompacted: true,
    nowMs: 1_700_000_000_000,
  });
}

describe('pooled model-family incompatibility failover', () => {
  it('quarantines only the rejected family, skips that slot, and reports all_model_unavailable', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-model-family-'));
    const registry = new RuntimeRegistry({
      profiles: makeProfiles(root),
      validateIsolation: false,
      now: () => 1_700_000_000_000,
    });

    const first = acquire(registry, 'gpt');
    assert.equal(first.ok, true);
    if (!first.ok) return;
    const settled = first.lease.settle({
      kind: 'model_unavailable',
      modelFamily: 'gpt',
      model: 'gpt-test',
      errorCode: 'model_404',
      reason: 'requested model is not available',
      nowMs: 1_700_000_000_000,
    });
    assert.equal(settled.kind, 'model_unavailable');
    assert.equal(settled.runtimeId, 'slot-a');

    const gptA = registry.getSnapshots('agy', 1_700_000_000_000, 'gpt').find((s) => s.profile.id === 'slot-a');
    const claudeA = registry.getSnapshots('agy', 1_700_000_000_000, 'claude').find((s) => s.profile.id === 'slot-a');
    assert.equal(gptA?.state, 'model_unavailable');
    assert.equal(gptA?.available, 0);
    assert.equal(claudeA?.state, 'active');

    const failover = acquire(registry, 'gpt');
    assert.equal(failover.ok, true);
    if (!failover.ok) return;
    assert.equal(failover.lease.runtime.id, 'slot-b');
    failover.lease.release();

    const second = registry.recordModelUnavailable('slot-b', {
      modelFamily: 'gpt',
      model: 'gpt-test',
      errorCode: 'model_404',
      reason: 'requested model is not available',
      nowMs: 1_700_000_000_001,
    });
    assert.equal(second.modelFamily, 'gpt');
    const blocked = acquire(registry, 'gpt');
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.reason, 'all_model_unavailable');
  });

  it('keeps unknown model families unchanged and clears a family state after a later success', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-model-family-'));
    const registry = new RuntimeRegistry({
      profiles: makeProfiles(root),
      validateIsolation: false,
      now: () => 1_700_000_000_000,
    });
    const lease = acquire(registry);
    assert.equal(lease.ok, true);
    if (!lease.ok) return;
    const unknown = lease.lease.settle({
      kind: 'model_unavailable',
      modelFamily: 'custom-model-family',
      model: 'custom-model',
      nowMs: 1_700_000_000_000,
    });
    assert.equal(unknown.kind, 'model_unavailable');
    assert.equal(registry.getSnapshots('agy', 1_700_000_000_000)[0]?.state, 'active');

    const staleLease = acquire(registry, 'gpt');
    assert.equal(staleLease.ok, true);
    if (!staleLease.ok) return;
    registry.recordModelUnavailable('slot-a', {
      modelFamily: 'gpt',
      model: 'gpt-test',
      nowMs: 1_700_000_000_010,
    });
    const staleSuccess = staleLease.lease.settle({ kind: 'success', modelFamily: 'gpt', nowMs: 1_700_000_000_011 });
    assert.equal(staleSuccess.kind, 'success');
    assert.equal(staleSuccess.clearedModelUnavailable, false);
    const before = registry.getSnapshots('agy', 1_700_000_000_010, 'gpt').find((s) => s.profile.id === 'slot-a');
    assert.equal(before?.state, 'model_unavailable');
    registry.recordSuccess('slot-a', 1_700_000_000_020, 1_700_000_000_020, registry.getHealthGeneration(), 'gpt');
    const after = registry.getSnapshots('agy', 1_700_000_000_020, 'gpt').find((s) => s.profile.id === 'slot-a');
    assert.equal(after?.state, 'active');
  });

  it('persists family incompatibility and restores it on a fresh registry', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-model-family-'));
    const dataDir = path.join(root, 'state');
    fs.mkdirSync(dataDir, { recursive: true });
    const profiles = makeProfiles(root);
    const registry = new RuntimeRegistry({ profiles, dataDir, validateIsolation: false, now: () => 1_700_000_000_000 });
    registry.recordModelUnavailable('slot-a', {
      modelFamily: 'gpt',
      model: 'gpt-test',
      errorCode: 'model_404',
      reason: 'requested model is not available',
      nowMs: 1_700_000_000_000,
    });
    await registry.flushPersistedState();

    const restored = new RuntimeRegistry({ profiles, dataDir, validateIsolation: false, now: () => 1_700_000_000_001 });
    const snap = restored.getSnapshots('agy', 1_700_000_000_001, 'gpt').find((s) => s.profile.id === 'slot-a');
    assert.equal(snap?.state, 'model_unavailable');
    assert.equal(snap?.modelUnavailableByFamily?.gpt?.errorCode, 'model_404');
    const next = acquire(restored, 'gpt');
    assert.equal(next.ok, true);
    if (next.ok) {
      assert.equal(next.lease.runtime.id, 'slot-b');
      next.lease.release();
    }
  });
});
