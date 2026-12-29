import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  RuntimeRegistry,
  StickyWeightedRendezvousPolicy,
  type RuntimeProfile,
} from '../src/runtime-registry.ts';
import { withTmpDir, withTmpDirSync } from './helpers/tmp.ts';

function makeProfiles(rootDir: string): RuntimeProfile[] {
  return ['slot-a', 'slot-b', 'slot-c', 'slot-d'].map((id) => {
    const seedHomeDir = path.join(rootDir, id);
    fs.mkdirSync(seedHomeDir, { recursive: true });
    return {
      id,
      agentType: 'agy',
      enabled: true,
      seedHomeDir,
      maxConcurrency: 6,
      weight: 1,
    };
  });
}

function acquireFresh(registry: RuntimeRegistry, actorId: string, nowMs: number) {
  const result = registry.acquire({
    agentType: 'agy',
    actorId,
    actorKind: 'worker',
    priorRuntimeId: null,
    priorSessionId: null,
    priorLastTurnAtMs: null,
    priorCompacted: false,
    nowMs,
  });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.reason);
  result.lease.settle({ kind: 'success', nowMs });
  return result.lease.runtime.id;
}

describe('AGY fresh pool load balancing', () => {
  it('fills four equal-capacity accounts evenly when turns share one millisecond', () => {
    withTmpDirSync('leaf-agy-load-balance-', (tmpDir) => {
      const registry = new RuntimeRegistry({
        profiles: makeProfiles(tmpDir),
        policy: new StickyWeightedRendezvousPolicy(),
        validateIsolation: false,
      });
      const counts = new Map<string, number>();
      for (let i = 0; i < 24; i += 1) {
        const runtimeId = acquireFresh(registry, `actor-${i}`, 1_700_000_000_000);
        counts.set(runtimeId, (counts.get(runtimeId) ?? 0) + 1);
      }
      assert.deepEqual([...counts.values()].sort((a, b) => a - b), [6, 6, 6, 6]);
      assert.deepEqual(registry.getAggregateCapabilities(), [{
        agentType: 'agy',
        maxConcurrency: 24,
        availableConcurrency: 24,
        health: 'healthy',
      }]);
    });
  });

  it('does not stick a prior runtime without a resumable session, while resumable sessions stay pinned', () => {
    withTmpDirSync('leaf-agy-affinity-', (tmpDir) => {
      const registry = new RuntimeRegistry({
        profiles: makeProfiles(tmpDir),
        policy: new StickyWeightedRendezvousPolicy(),
        validateIsolation: false,
      });
      const nowMs = 1_700_000_000_000;
      const fresh = registry.acquire({
        agentType: 'agy',
        actorId: 'fresh-with-old-runtime',
        actorKind: 'worker',
        priorRuntimeId: 'slot-d',
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(fresh.ok, true);
      if (!fresh.ok) throw new Error(fresh.reason);
      assert.equal(fresh.lease.reason, 'fresh_assign');
      const selected = fresh.lease.runtime.id;
      fresh.lease.release();

      const resumed = registry.acquire({
        agentType: 'agy',
        actorId: 'resumed-session',
        actorKind: 'worker',
        priorRuntimeId: selected,
        priorSessionId: 'session-1',
        priorLastTurnAtMs: nowMs,
        priorCompacted: false,
        nowMs: nowMs + 1,
      });
      assert.equal(resumed.ok, true);
      if (!resumed.ok) throw new Error(resumed.reason);
      assert.equal(resumed.lease.runtime.id, selected);
      assert.equal(resumed.lease.reason, 'sticky_hit');
      resumed.lease.release();
    });
  });

  it('keeps rotating fresh turns across separate registries sharing the capacity directory', async () => {
    await withTmpDir('leaf-agy-cross-runner-rotation-', async (tmpDir) => {
      const profiles = makeProfiles(tmpDir);
      const dataDir = path.join(tmpDir, 'runtime-state');
      const first = new RuntimeRegistry({ profiles, dataDir, policy: new StickyWeightedRendezvousPolicy(), validateIsolation: false });
      const firstId = acquireFresh(first, 'first-runner-actor', 1_700_000_000_000);
      const second = new RuntimeRegistry({ profiles, dataDir, policy: new StickyWeightedRendezvousPolicy(), validateIsolation: false });
      const secondId = acquireFresh(second, 'second-runner-actor', 1_700_000_000_000);
      assert.notEqual(secondId, firstId);
    });
  });

});
