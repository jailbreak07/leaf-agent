import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { assertProtocolHygiene } from '../../node/src/index.ts';
import {
  withFileLock,
  parseCliPrefixFromModel,
  resolveTurnExecutionPlan,
  validateDelegateModelSyntax,
} from '../../platform/src/index.ts';
import { prepareAgyChildEnv } from '../src/harness-child-env.ts';
import { isResumeSessionNotFoundFailure } from '../src/harness-session-continuity.ts';
import { resolveProviderForActorModel } from '../src/host-turn-env.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import {
  classifySlotFailure,
  classifyTurnErrorCode,
  createRunnerHarnessRegistry,
  estimateCostCents,
  isContinuationCompatible,
  normalizeModelFamily,
  parseAllLocalRuntimes,
  profilesFromParsedLocalRuntimes,
  resolveNativeHarnessTarget,
  resolveRuntimeModelFamily,
} from '../src/index.ts';
import { isReasoningModel, resolveOpenAiMaxTokensField } from '../src/pi-core/provider-adapter.ts';
import type { ModelProvider, ModelRequest } from '../src/pi-core/provider.ts';
import {
  DEFAULT_AUTH_QUARANTINE_MS,
  DefaultFirstEnabledPolicy,
  ROOT_RESERVED_OVERFLOW_SLOTS,
  RuntimeRegistry,
  StickyWeightedRendezvousPolicy,
  probeSeedCredentialObservation,
  type CredentialProbeFsOps,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type RuntimeRegistryStateChangeEvent,
} from '../src/runtime-registry.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { withTmpDir, withTmpDirSync } from './helpers/tmp.ts';

function makeAgyProfile(
  id: string,
  seedHomeDir: string,
  overrides: Partial<RuntimeProfile> = {},
): RuntimeProfile {
  return {
    id,
    agentType: 'agy',
    enabled: true,
    seedHomeDir,
    maxConcurrency: 1,
    weight: 1,
    ...overrides,
  };
}

function makeTwoProfiles(rootDir: string, credentialSyncPaths?: readonly string[]): RuntimeProfile[] {
  return [
    { id: 'rt-a', port: 19401 },
    { id: 'rt-b', port: 19402 },
  ].map(({ id, port }) => {
    const seed = path.join(rootDir, `seed-${id}`);
    fs.mkdirSync(path.join(seed, '.cfg'), { recursive: true });
    return makeAgyProfile(id, seed, {
      upstreamProxyUrl: `http://127.0.0.1:${port}`,
      ...(credentialSyncPaths ? { credentialSyncPaths } : {}),
      maxConcurrency: 3,
    });
  });
}

describe('shared runtime capacity', () => {
  const request = {
    actorId: 'worker', agentType: 'agy', priorRuntimeId: 'rt-a', priorSessionId: null,
    priorLastTurnAtMs: null, priorCompacted: false, nowMs: Date.now(),
  };

  it('keeps the event loop responsive while waiting and enforces shared limits on a burst', async () => {
    await withTmpDir('leaf-admission-', async dataDir => {
      const profiles = makeTwoProfiles(dataDir).map(p => ({ ...p, maxConcurrency: 1 }));
      const runners = profiles.map(() => new RuntimeRegistry({ dataDir, profiles, policy: new DefaultFirstEnabledPolicy() }));
      const lock = path.join(dataDir, 'locks', 'runtime-capacity', 'admission.lock');
      let pending!: ReturnType<RuntimeRegistry['acquireAsync']>;
      await withFileLock(lock, async () => {
        let settled = false;
        pending = runners[0]!.acquireAsync(request).finally(() => { settled = true; });
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(settled, false);
      });
      const first = await pending;
      assert.ok(first.ok);
      const requests = Array.from({ length: 36 }, (_, i) => runners[i % 2]!.acquireAsync({ ...request, actorId: 'w' + i }));
      const results = await Promise.all(requests);
      assert.equal(results.filter(r => r.ok).length, 1);
      assert.deepEqual((await runners[1]!.getSnapshotsAsync()).map(s => s.inFlight), [1, 1]);
      first.lease.release();
      for (const r of results) if (r.ok) r.lease.release();
      assert.deepEqual(runners[0]!.getSnapshots().map(s => s.inFlight), [0, 0]);
    });
  });

  it('selects a free peer runtime instead of multiplying sticky capacity across registries', () => {
    withTmpDirSync('leaf-shared-slots-', (dataDir) => {
      const profiles = makeTwoProfiles(dataDir).map((p) => ({ ...p, maxConcurrency: 1 }));
      const create = () => new RuntimeRegistry({ dataDir, profiles, policy: new StickyWeightedRendezvousPolicy() });
      const node = create();
      const runner = create();
      const first = node.acquire(request);
      assert.ok(first.ok);
      assert.equal(first.lease.runtime.id, 'rt-a');
      assert.ok(!runner.getSaturatedAgentTypes().has('agy'));
      const second = runner.acquire({ ...request, actorId: 'another' });
      assert.ok(second.ok);
      assert.equal(second.lease.runtime.id, 'rt-b');
      assert.ok(node.getSaturatedAgentTypes().has('agy'));
      assert.deepEqual(node.getSnapshots().map((s) => s.inFlight), [1, 1]);
      assert.deepEqual(node.observeSnapshots().map((s) => s.inFlight), [1, 0]);
      first.lease.settle({ kind: 'success' });
      second.lease.release();
      assert.equal(runner.getAggregateCapabilities()[0]!.availableConcurrency, 2);
    });
  });

  it('returns busy on a broken lock directory and recovers without a private admission', () => {
    withTmpDirSync('leaf-capacity-fault-', (dataDir) => {
      const alerts: RuntimeRegistryAlert[] = [];
      const registry = new RuntimeRegistry({ dataDir, profiles: makeTwoProfiles(dataDir), onAlert: (a) => alerts.push(a) });
      const locks = path.join(dataDir, 'locks');
      fs.writeFileSync(locks, '');
      assert.equal(registry.getAggregateCapabilities()[0]!.availableConcurrency, 0);
      assert.equal(registry.getSaturatedAgentTypes().size, 0);
      assert.deepEqual(registry.acquire(request), { ok: false, reason: 'all_at_capacity' });
      assert.equal(registry.getTotalInFlight(), 0);
      assert.equal(alerts.at(-1)?.code, 'runtime_capacity_error');
      fs.unlinkSync(locks);
      const retry = registry.acquire(request);
      assert.ok(retry.ok);
      retry.lease.release();
    });
  });

  it('does not hide all-cooldown or all-auth pools when no slot is in flight', () => {
    withTmpDirSync('leaf-zero-flight-unavailable-', (tmpDir) => {
      const profiles = [0, 1, 2, 3].map((i) => makeAgyProfile(`rt-${i}`, path.join(tmpDir, `seed-${i}`), {
        upstreamProxyUrl: `http://127.0.0.1:${19900 + i}`,
      }));
      for (const profile of profiles) fs.mkdirSync(profile.seedHomeDir, { recursive: true });
      let nowMs = Date.now();
      const registry = new RuntimeRegistry({ profiles, now: () => nowMs });
      for (const profile of profiles) {
        const acquired = registry.acquire({ ...request, actorId: profile.id, nowMs });
        assert.equal(acquired.ok, true);
        if (acquired.ok) acquired.lease.settle({ kind: 'rate_limit_429', retryAfterMs: 60_000, nowMs });
      }
      assert.equal(registry.getTotalInFlight(), 0);
      assert.equal(registry.getSaturatedAgentTypes().has('agy'), false);
      assert.equal(registry.isSaturatedAtCapacity('agy'), false);

      const mixed = new RuntimeRegistry({ profiles, now: () => nowMs });
      for (const profile of profiles.slice(0, 3)) {
        const acquired = mixed.acquire({ ...request, actorId: profile.id, nowMs });
        assert.equal(acquired.ok, true);
        if (acquired.ok) acquired.lease.settle({ kind: 'rate_limit_429', retryAfterMs: 60_000, nowMs });
      }
      const busy = mixed.acquire({ ...request, actorId: 'busy', nowMs });
      assert.equal(busy.ok, true);
      assert.equal(mixed.getSaturatedAgentTypes().has('agy'), true);
      assert.equal(mixed.isSaturatedAtCapacity('agy'), true);
      if (busy.ok) busy.lease.release();
    });
  });

  it('runTurnLoop returns busy before claiming a turn when every runtime is in cooldown', async () => {
    const k = await createTestKernel('leaf-i5293-all-cooldown-loop-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    try {
      const profiles = [0, 1].map((i) => makeAgyProfile(`rt-${i}`, path.join(k.dir, `seed-${i}`), {
        upstreamProxyUrl: `http://127.0.0.1:${19900 + i}`,
      }));
      for (const profile of profiles) fs.mkdirSync(profile.seedHomeDir, { recursive: true });
      const registry = new RuntimeRegistry({ profiles, dataDir: path.join(k.dir, 'runtime-state') });
      for (const profile of profiles) {
        registry.recordRateLimit429(profile.id, { retryAfterMs: 60_000, nowMs: Date.now() });
      }
      await k.client.upsertActor({
        id: 'w-all-cooldown', kind: 'worker', name: 'w-all-cooldown', status: 'idle', model: 'agy', workDir: k.dir,
      });
      await k.client.postInbox({
        targetActorId: 'w-all-cooldown', senderId: 'user', kind: 'user_message', payload: { text: 'retry later' },
      });

      let executorCalls = 0;
      const summary = await runTurnLoop({
        actorId: 'w-all-cooldown', sessionId: 's-all-cooldown', dbPath: k.dbPath, socketPath: k.sockPath,
        tracesDir: k.tracesDir, existingClient: k.client, existingStore: k.store, runtimeRegistry: registry,
        agyCliExecutor: async () => {
          executorCalls += 1;
          throw new Error('all-cooldown turn must not invoke the CLI');
        },
      });

      assert.equal(summary.status, 'busy');
      assert.equal(summary.reason, 'all_cooldown');
      assert.ok(typeof summary.retryAfterMs === 'number' && summary.retryAfterMs > 0);
      assert.equal(executorCalls, 0);
      assert.equal(summary.drainedInboxSeqs.length, 0);
      assert.equal(k.db.raw.prepare(`SELECT 1 FROM turn_attempts WHERE actor_id = 'w-all-cooldown'`).get(), undefined);
    } finally {
      await k.cleanup();
    }
  });

  it('runTurnLoop returns busy before claiming a turn when every runtime is genuinely in flight', async () => {
    const k = await createTestKernel('leaf-i5293-capacity-preclaim-loop-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    try {
      const profiles = [0, 1].map((i) => makeAgyProfile(`rt-${i}`, path.join(k.dir, `seed-${i}`), {
        upstreamProxyUrl: `http://127.0.0.1:${19910 + i}`,
      }));
      for (const profile of profiles) fs.mkdirSync(profile.seedHomeDir, { recursive: true });
      const registry = new RuntimeRegistry({ profiles, dataDir: path.join(k.dir, 'runtime-state') });
      for (const actorId of ['holder-a', 'holder-b']) {
        const held = registry.acquire({
          agentType: 'agy', actorId, actorKind: 'worker', priorRuntimeId: null, priorSessionId: null,
          priorLastTurnAtMs: null, priorCompacted: false, nowMs: Date.now(),
        });
        assert.equal(held.ok, true);
      }
      assert.equal(registry.isSaturatedAtCapacity('agy'), true);
      await k.client.upsertActor({
        id: 'w-preclaim-busy', kind: 'worker', name: 'w-preclaim-busy', status: 'idle', model: 'agy', workDir: k.dir,
      });
      await k.client.postInbox({
        targetActorId: 'w-preclaim-busy', senderId: 'user', kind: 'user_message', payload: { text: 'wait for slot' },
      });

      let executorCalls = 0;
      const summary = await runTurnLoop({
        actorId: 'w-preclaim-busy', sessionId: 's-preclaim-busy', dbPath: k.dbPath, socketPath: k.sockPath,
        tracesDir: k.tracesDir, existingClient: k.client, existingStore: k.store, runtimeRegistry: registry,
        agyCliExecutor: async () => {
          executorCalls += 1;
          throw new Error('pre-claim capacity gate must prevent CLI execution');
        },
      });

      assert.equal(summary.status, 'busy');
      assert.equal(summary.reason, 'runtime_at_capacity');
      assert.equal(executorCalls, 0);
      assert.equal(summary.drainedInboxSeqs.length, 0);
      assert.equal(k.db.raw.prepare(`SELECT 1 FROM turn_attempts WHERE actor_id = 'w-preclaim-busy'`).get(), undefined);
    } finally {
      await k.cleanup();
    }
  });
});

describe('RuntimeRegistry Root Overflow Slot Reservation', () => {
  it('DefaultFirstEnabledPolicy and RuntimeRegistry.acquire never starve root on single-account maxConcurrency=1 pool', () => {
    withTmpDirSync('leaf-r59-reg-default-', (tmpDir) => {
      const seedA = path.join(tmpDir, 'seed-a');
      fs.mkdirSync(seedA, { recursive: true });
      const reg = new RuntimeRegistry({
        profiles: [makeAgyProfile('rt-a', seedA, { maxConcurrency: 1 })],
        stateDir: path.join(tmpDir, 'state'),
        policy: new DefaultFirstEnabledPolicy(),
        validateIsolation: false,
      });

      const nowMs = Date.now();
      const baseReq = {
        agentType: 'agy' as const,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      };
      const w1 = reg.acquire({ ...baseReq, actorId: 'worker-1', actorKind: 'worker', priorRuntimeId: null });
      assert.equal(w1.ok, true);

      const w2 = reg.acquire({ ...baseReq, actorId: 'worker-2', actorKind: 'worker', priorRuntimeId: null });
      assert.equal(w2.ok, false);
      if (!w2.ok) assert.equal(w2.reason, 'all_at_capacity');

      const root = reg.acquire({ ...baseReq, actorId: 'agent1', actorKind: 'root', priorRuntimeId: 'rt-a' });
      assert.equal(root.ok, true);
      if (root.ok) {
        assert.equal(root.lease.runtime.id, 'rt-a');
        assert.equal(root.lease.reason, 'default_first_enabled');
      }

      assert.equal(ROOT_RESERVED_OVERFLOW_SLOTS, 1);
      const root2 = reg.acquire({ ...baseReq, actorId: 'agent-root-2', actorKind: 'root', priorRuntimeId: null });
      assert.equal(root2.ok, false);
      if (!root2.ok) assert.equal(root2.reason, 'all_at_capacity');

      if (root.ok) root.lease.release();
      if (w1.ok) w1.lease.release();
    });
  });

  it('StickyWeightedRendezvousPolicy prefers non-saturated runtimes first and falls back to sticky/HRW root overflow when all saturated', () => {
    withTmpDirSync('leaf-r59-reg-hrw-', (tmpDir) => {
      const seedA = path.join(tmpDir, 'seed-a');
      const seedB = path.join(tmpDir, 'seed-b');
      fs.mkdirSync(seedA, { recursive: true });
      fs.mkdirSync(seedB, { recursive: true });

      const reg = new RuntimeRegistry({
        profiles: [makeAgyProfile('rt-a', seedA), makeAgyProfile('rt-b', seedB)],
        stateDir: path.join(tmpDir, 'state'),
        policy: new StickyWeightedRendezvousPolicy(),
        validateIsolation: false,
      });

      const nowMs = Date.now();
      const baseReq = {
        agentType: 'agy' as const,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      };
      const wA = reg.acquire({ ...baseReq, actorId: 'worker-a', actorKind: 'worker', priorRuntimeId: 'rt-a' });
      assert.equal(wA.ok, true);

      const rootPreferFree = reg.acquire({ ...baseReq, actorId: 'agent1', actorKind: 'root', priorRuntimeId: 'rt-a' });
      assert.equal(rootPreferFree.ok, true);
      if (rootPreferFree.ok) {
        assert.equal(rootPreferFree.lease.runtime.id, 'rt-b');
        rootPreferFree.lease.release();
      }

      const wB = reg.acquire({ ...baseReq, actorId: 'worker-b', actorKind: 'worker', priorRuntimeId: 'rt-b' });
      assert.equal(wB.ok, true);

      const wC = reg.acquire({ ...baseReq, actorId: 'worker-c', actorKind: 'worker', priorRuntimeId: null });
      assert.equal(wC.ok, false);
      if (!wC.ok) assert.equal(wC.reason, 'all_at_capacity');

      const rootStickyOverflow = reg.acquire({ ...baseReq, actorId: 'agent1', actorKind: 'root', priorRuntimeId: 'rt-a' });
      assert.equal(rootStickyOverflow.ok, true);
      if (rootStickyOverflow.ok) {
        assert.equal(rootStickyOverflow.lease.runtime.id, 'rt-a');
        assert.equal(rootStickyOverflow.lease.reason, 'sticky_hit');
        rootStickyOverflow.lease.release();
      }

      const rootFreshOverflow = reg.acquire({ ...baseReq, actorId: 'agent1', actorKind: 'root', priorRuntimeId: null });
      assert.equal(rootFreshOverflow.ok, true);
      if (rootFreshOverflow.ok) {
        assert.equal(rootFreshOverflow.lease.reason, 'fresh_assign');
        rootFreshOverflow.lease.release();
      }

      if (wA.ok) wA.lease.release();
      if (wB.ok) wB.lease.release();
    });
  });
});

describe('RuntimeRegistry Pure Observation, Persist Faults & CredentialObservation', () => {
  it('getAggregateCapabilities(), getRedactedTelemetry(), and observeSnapshots() cause 0 state mutations, 0 persist writes, and 0 events', async () => {
    await withTmpDir('leaf-d3-1b-pure-observe-', async (tmpDir) => {
      const dataDir = path.join(tmpDir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const profiles = makeTwoProfiles(tmpDir, ['.cfg/session.json']);
      const credA = path.join(profiles[0]!.seedHomeDir, '.cfg', 'session.json');
      const baseMtimeSec = Math.floor(Date.now() / 1000) - 300;
      fs.writeFileSync(credA, JSON.stringify({ token: 'old' }));
      fs.utimesSync(credA, baseMtimeSec, baseMtimeSec);

      const now = Date.parse('2026-12-17T10:00:00Z');
      const events: RuntimeRegistryStateChangeEvent[] = [];
      const alerts: RuntimeRegistryAlert[] = [];
      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir,
        env: {},
        now: () => now,
        onAlert: (a) => alerts.push(a),
        onStateChange: (e) => events.push(e),
      });

      registry.recordAuthExpired('rt-a', { reason: 'login expired', nowMs: now });
      registry.recordRateLimit429('rt-b', { retryAfterMs: 60_000, nowMs: now });
      await registry.flushPersistedState();

      const stateFile = path.join(dataDir, 'runtime-state.json');
      const persistedBefore = fs.readFileSync(stateFile, 'utf8');
      const persistedStatBefore = fs.statSync(stateFile);
      events.length = 0;
      alerts.length = 0;

      const freshMtimeSec = Math.floor(Date.now() / 1000) + 120;
      fs.writeFileSync(credA, JSON.stringify({ token: 'refreshed' }));
      fs.utimesSync(credA, freshMtimeSec, freshMtimeSec);

      fs.mkdirSync(path.join(dataDir, 'locks'), { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, 'locks', 'runtime-halted-rt-b.json'),
        JSON.stringify({ runtimeId: 'rt-b', agentType: 'agy', haltedAt: now + 1_000, reason: 'external 403', errorCode: 'ACCOUNT_FATAL_403' }),
      );

      const inWindowMs = now + 5_000;
      const pastExpiryMs = now + DEFAULT_AUTH_QUARANTINE_MS + 60_000;

      const obsInWindow = registry.observeSnapshots('agy', inWindowMs);
      assert.equal(obsInWindow.find((s) => s.profile.id === 'rt-a')?.state, 'auth_required');
      assert.equal(obsInWindow.find((s) => s.profile.id === 'rt-b')?.state, 'cooldown');

      const capsInWindow = registry.getAggregateCapabilities(inWindowMs);
      assertProtocolHygiene(capsInWindow, 'd3-1b-caps-in-window');
      assert.equal(capsInWindow[0]?.health, 'unavailable');

      const telInWindow = registry.getRedactedTelemetry(inWindowMs);
      assert.equal(telInWindow.persistErrorCount, 0);
      assert.equal(telInWindow.lastPersistErrorAt, null);
      assert.equal(telInWindow.runtimes.find((r) => r.id === 'rt-a')?.state, 'auth_required');
      assert.equal(telInWindow.runtimes.find((r) => r.id === 'rt-b')?.state, 'cooldown');

      const capsFuture = registry.getAggregateCapabilities(pastExpiryMs);
      assertProtocolHygiene(capsFuture, 'd3-1b-caps-future');
      assert.equal(capsFuture[0]?.health, 'healthy');
      const telFuture = registry.getRedactedTelemetry(pastExpiryMs);
      assert.equal(telFuture.runtimes.find((r) => r.id === 'rt-a')?.state, 'active');
      assert.equal(telFuture.runtimes.find((r) => r.id === 'rt-b')?.state, 'active');

      const obsAfterFutureRead = registry.observeSnapshots('agy', inWindowMs);
      const rtAAfter = obsAfterFutureRead.find((s) => s.profile.id === 'rt-a')!;
      const rtBAfter = obsAfterFutureRead.find((s) => s.profile.id === 'rt-b')!;
      assert.equal(rtAAfter.state, 'auth_required');
      assert.equal(rtAAfter.authQuarantinedUntil, now + DEFAULT_AUTH_QUARANTINE_MS);
      assert.equal(rtBAfter.state, 'cooldown');
      assert.equal(rtBAfter.cooldownUntil, now + 60_000);
      assert.equal(rtBAfter.haltedAt, null);

      await registry.flushPersistedState();
      assert.equal(events.length, 0);
      assert.equal(alerts.length, 0);
      assert.equal(fs.readFileSync(stateFile, 'utf8'), persistedBefore);
      assert.equal(fs.statSync(stateFile).mtimeMs, persistedStatBefore.mtimeMs);

      const acq = registry.acquire({
        agentType: 'agy', actorId: 'actor-1', priorRuntimeId: null, priorSessionId: null,
        priorLastTurnAtMs: null, priorCompacted: false, nowMs: inWindowMs,
      });
      assert.equal(acq.ok, true);
      if (acq.ok) {
        assert.equal(acq.lease.runtime.id, 'rt-a');
        acq.lease.release();
      }
      assert.ok(events.some((e) => e.kind === 'auth_quarantine_cleared' && e.runtimeId === 'rt-a'));
      assert.equal(registry.observeSnapshots('agy', inWindowMs).find((s) => s.profile.id === 'rt-b')?.state, 'halted_fatal');
      await registry.flushPersistedState();
    });
  });

  it('persist failure increments error counter, exposes redacted telemetry, emits critical alert, and keeps admission non-crashing', async () => {
    await withTmpDir('leaf-d3-1b-persist-fault-', async (tmpDir) => {
      const dataDir = path.join(tmpDir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const profiles = makeTwoProfiles(tmpDir);
      let now = Date.parse('2026-12-17T10:30:00Z');
      const alerts: RuntimeRegistryAlert[] = [];

      const registry = new RuntimeRegistry({
        profiles, policy: new DefaultFirstEnabledPolicy(), dataDir, now: () => now, onAlert: (a) => alerts.push(a),
      });
      assert.equal(registry.getPersistErrorCount(), 0);
      assert.equal(registry.getRedactedTelemetry(now).persistErrorCount, 0);
      assert.equal(registry.getRedactedTelemetry(now).lastPersistErrorAt, null);

      const statePathAsDir = path.join(dataDir, 'runtime-state.json');
      fs.mkdirSync(statePathAsDir, { recursive: true });

      registry.recordRateLimit429('rt-a', { retryAfterMs: 60_000, nowMs: now });
      await registry.flushPersistedState();

      assert.equal(registry.getPersistErrorCount(), 1);
      const tel1 = registry.getRedactedTelemetry(now);
      assert.equal(tel1.persistErrorCount, 1);
      assert.equal(tel1.lastPersistErrorAt, now);
      assert.ok(tel1.lastPersistErrorCode && tel1.lastPersistErrorCode.length > 0);
      assert.doesNotMatch(JSON.stringify(tel1), /1940[12]|seed-rt-/);

      const persistAlerts1 = alerts.filter((a) => a.code === 'runtime_state_persist_failed');
      assert.equal(persistAlerts1.length, 1);
      assert.equal(persistAlerts1[0]!.level, 'critical');
      assert.equal(persistAlerts1[0]!.ts, now);

      const acq = registry.acquire({
        agentType: 'agy', actorId: 'actor-survivor', priorRuntimeId: null, priorSessionId: null,
        priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
      });
      assert.equal(acq.ok, true);
      if (acq.ok) {
        assert.equal(acq.lease.runtime.id, 'rt-b');
        acq.lease.release();
      }

      now += 5_000;
      registry.recordAuthExpired('rt-b', { reason: 'expired', nowMs: now });
      await registry.flushPersistedState();
      assert.equal(registry.getPersistErrorCount(), 2);
      assert.equal(registry.getRedactedTelemetry(now).persistErrorCount, 2);
      assert.equal(registry.getRedactedTelemetry(now).lastPersistErrorAt, now);
      assert.equal(alerts.filter((a) => a.code === 'runtime_state_persist_failed').length, 2);

      fs.rmSync(statePathAsDir, { recursive: true, force: true });
      now += 5_000;
      registry.clearAuthQuarantine('rt-b', now);
      await registry.flushPersistedState();
      assert.equal(registry.getPersistErrorCount(), 2);
      assert.equal(fs.statSync(statePathAsDir).isFile(), true);

      const noAlertDir = path.join(tmpDir, 'data-no-alert');
      fs.mkdirSync(noAlertDir, { recursive: true });
      const regNoAlert = new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy(), dataDir: noAlertDir, now: () => now });
      fs.mkdirSync(path.join(noAlertDir, 'runtime-state.json'), { recursive: true });
      const logged: string[] = [];
      const origErr = console.error;
      console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
      try {
        regNoAlert.recordRateLimit429('rt-a', { retryAfterMs: 60_000, nowMs: now });
        await regNoAlert.flushPersistedState();
      } finally {
        console.error = origErr;
      }
      assert.equal(regNoAlert.getPersistErrorCount(), 1);
      assert.ok(logged.some((line) => line.includes('runtime_state_persist_failed') && line.includes('"level":"critical"')));
    });
  });

  it('typed CredentialObservation distinguishes unreadable (EACCES/EIO) from absent (ENOENT) and unconfigured', () => {
    withTmpDirSync('leaf-d3-1b-cred-obs-', (tmpDir) => {
      const chmodTargets: Array<{ p: string; mode: number }> = [];
      try {
        const profile = makeTwoProfiles(tmpDir, ['.cfg/token.json'])[0]!;
        const cfgDir = path.join(profile.seedHomeDir, '.cfg');
        const tokenPath = path.join(cfgDir, 'token.json');

        assert.deepEqual(probeSeedCredentialObservation({ ...profile, agentType: 'custom', credentialSyncPaths: undefined }, {}), { kind: 'unconfigured' });
        assert.deepEqual(probeSeedCredentialObservation({ ...profile, credentialSyncPaths: [] }, {}), { kind: 'unconfigured' });

        const absentObs = probeSeedCredentialObservation(profile, {});
        assert.equal(absentObs.kind, 'absent');
        if (absentObs.kind === 'absent') assert.equal(absentObs.configuredCount, 1);

        const eioErr = Object.assign(new Error('EIO: i/o error, stat'), { code: 'EIO' });
        const eioFsOps: CredentialProbeFsOps = {
          realpathSync: fs.realpathSync,
          lstatSync: (() => { throw eioErr; }) as unknown as typeof fs.lstatSync,
          statSync: fs.statSync,
          accessSync: fs.accessSync,
        };
        const eioObs = probeSeedCredentialObservation(profile, {}, eioFsOps);
        assert.equal(eioObs.kind, 'unreadable');
        if (eioObs.kind === 'unreadable') {
          assert.deepEqual(eioObs.unreadablePaths, ['.cfg/token.json']);
          assert.deepEqual(eioObs.errorCodes, ['EIO']);
        }

        fs.writeFileSync(tokenPath, JSON.stringify({ ok: true }));
        assert.equal(probeSeedCredentialObservation(profile, {}).kind, 'present');

        if (typeof process.getuid === 'function' && process.getuid() !== 0) {
          fs.chmodSync(tokenPath, 0o000);
          chmodTargets.push({ p: tokenPath, mode: 0o600 });
          const fileUnreadableObs = probeSeedCredentialObservation(profile, {});
          assert.equal(fileUnreadableObs.kind, 'unreadable');
          if (fileUnreadableObs.kind === 'unreadable') {
            assert.deepEqual(fileUnreadableObs.unreadablePaths, ['.cfg/token.json']);
            assert.ok(fileUnreadableObs.errorCodes.includes('EACCES'));
          }

          const now = Date.parse('2026-12-17T11:00:00Z');
          const alerts: RuntimeRegistryAlert[] = [];
          const registry = new RuntimeRegistry({
            profiles: [profile], policy: new DefaultFirstEnabledPolicy(), env: {}, now: () => now, onAlert: (a) => alerts.push(a),
          });
          registry.recordAuthExpired(profile.id, { reason: 'login needed', nowMs: now });
          assert.equal(registry.getLastCredentialObservation(profile.id)?.kind, 'unreadable');
          const tel = registry.getRedactedTelemetry(now);
          assert.equal(tel.runtimes[0]?.credentialObservationKind, 'unreadable');
          assert.doesNotMatch(JSON.stringify(tel), /seed-rt-|token\.json/);
          assert.equal(alerts.filter((a) => a.code === 'runtime_credential_unreadable').length, 1);

          registry.refreshState('agy', now + 5_000);
          assert.equal(registry.observeSnapshots('agy', now + 5_000)[0]?.state, 'auth_required');
          assert.equal(alerts.filter((a) => a.code === 'runtime_credential_unreadable').length, 1);

          fs.chmodSync(tokenPath, 0o600);
          fs.chmodSync(cfgDir, 0o000);
          chmodTargets.push({ p: cfgDir, mode: 0o700 });
          const dirUnreadableObs = probeSeedCredentialObservation(profile, {});
          assert.equal(dirUnreadableObs.kind, 'unreadable');
          if (dirUnreadableObs.kind === 'unreadable') assert.ok(dirUnreadableObs.errorCodes.includes('EACCES'));
          fs.chmodSync(cfgDir, 0o700);
        }
      } finally {
        for (const { p, mode } of chmodTargets.reverse()) {
          try { fs.chmodSync(p, mode); } catch {}
        }
      }
    });
  });

  it('multi-file seed update on non-max-mtime file is detected, deletion does not clear quarantine, and 4h TTL auto-recovery stays intact', () => {
    withTmpDirSync('leaf-d3-1b-multifile-', (tmpDir) => {
      const [profileA, profileB] = makeTwoProfiles(tmpDir, ['.cfg/primary.json', '.cfg/refresh.json']) as [RuntimeProfile, RuntimeProfile];
      const baseSec = Math.floor(Date.now() / 1000) - 1_000;
      const primarySec = baseSec + 500;
      const refreshSec = baseSec + 100;

      for (const p of [profileA, profileB]) {
        const prim = path.join(p.seedHomeDir, '.cfg', 'primary.json');
        const refr = path.join(p.seedHomeDir, '.cfg', 'refresh.json');
        fs.writeFileSync(prim, JSON.stringify({ role: 'primary' }));
        fs.utimesSync(prim, primarySec, primarySec);
        fs.writeFileSync(refr, JSON.stringify({ role: 'refresh', v: 1 }));
        fs.utimesSync(refr, refreshSec, refreshSec);
      }

      const obsBefore = probeSeedCredentialObservation(profileA, {});
      assert.equal(obsBefore.kind, 'present');
      if (obsBefore.kind !== 'present') throw new Error('expected present');
      assert.equal(obsBefore.configuredCount, 2);
      assert.ok(obsBefore.fileMtimesMs['.cfg/primary.json']! > obsBefore.fileMtimesMs['.cfg/refresh.json']!);
      assert.equal(obsBefore.maxMtimeMs, obsBefore.fileMtimesMs['.cfg/primary.json']);

      const now = Date.parse('2026-12-17T12:00:00Z');
      const events: RuntimeRegistryStateChangeEvent[] = [];
      const registry = new RuntimeRegistry({
        profiles: [profileA, profileB], policy: new DefaultFirstEnabledPolicy(), env: {}, now: () => now, onStateChange: (e) => events.push(e),
      });
      registry.recordAuthExpired('rt-a', { reason: 'auth expired', nowMs: now });
      registry.recordAuthExpired('rt-b', { reason: 'auth expired', nowMs: now });
      events.length = 0;

      registry.refreshState('agy', now + 1_000);
      assert.equal(registry.observeSnapshots('agy', now + 1_000).find((s) => s.profile.id === 'rt-a')?.state, 'auth_required');

      fs.rmSync(path.join(profileB.seedHomeDir, '.cfg', 'refresh.json'));
      registry.refreshState('agy', now + 2_000);
      assert.equal(registry.observeSnapshots('agy', now + 2_000).find((s) => s.profile.id === 'rt-b')?.state, 'auth_required');

      const refreshA = path.join(profileA.seedHomeDir, '.cfg', 'refresh.json');
      const updatedRefreshSec = baseSec + 250;
      fs.writeFileSync(refreshA, JSON.stringify({ role: 'refresh', v: 2 }));
      fs.utimesSync(refreshA, updatedRefreshSec, updatedRefreshSec);

      const obsAfter = probeSeedCredentialObservation(profileA, {});
      assert.equal(obsAfter.kind, 'present');
      if (obsAfter.kind !== 'present') throw new Error('expected present');
      assert.equal(obsAfter.maxMtimeMs, obsBefore.maxMtimeMs);
      assert.notEqual(obsAfter.signature, obsBefore.signature);
      assert.ok(obsAfter.fileMtimesMs['.cfg/refresh.json']! > obsBefore.fileMtimesMs['.cfg/refresh.json']!);

      assert.equal(registry.observeSnapshots('agy', now + 3_000).find((s) => s.profile.id === 'rt-a')?.state, 'auth_required');

      const acq = registry.acquire({
        agentType: 'agy', actorId: 'actor-multifile', priorRuntimeId: null, priorSessionId: null,
        priorLastTurnAtMs: null, priorCompacted: false, nowMs: now + 3_000,
      });
      assert.equal(acq.ok, true);
      if (acq.ok) {
        assert.equal(acq.lease.runtime.id, 'rt-a');
        acq.lease.release();
      }
      assert.ok(events.some((e) => e.kind === 'auth_quarantine_cleared' && e.runtimeId === 'rt-a'));

      const afterTtlMs = now + DEFAULT_AUTH_QUARANTINE_MS + 1_000;
      registry.refreshState('agy', afterTtlMs);
      assert.equal(registry.observeSnapshots('agy', afterTtlMs).find((s) => s.profile.id === 'rt-b')?.state, 'active');
    });
  });
});

describe('Codex Routing, Family Cooldown & API/Local Delegate Routing', () => {
  it('classifies gpt-6.x / codex aliases as gpt family with reasoning & pricing parity', () => {
    const proModels = [
      'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-reserve', 'codex-auto-review',
      'codex/gpt-6.3-astra', 'codex-cli/gpt-6.3-astra', 'oar-codex/gpt-6.2-sol',
      'delegate:codex/gpt-6.3-astra', 'delegate:codex/gpt-reserve', 'delegate:codex/codex-auto-review',
    ];
    for (const model of proModels) {
      assert.equal(normalizeModelFamily(model), 'gpt');
      assert.equal(resolveRuntimeModelFamily({ rawCli: 'codex', effectiveModel: model, hasEffectiveModel: true }), 'gpt');
    }
    for (const cliAlias of ['codex', 'codex-cli', 'oar-codex', 'codex-oar', 'codex-app-server', 'codex-persistent']) {
      assert.equal(resolveRuntimeModelFamily({ rawCli: cliAlias, effectiveModel: undefined, hasEffectiveModel: true }), 'gpt');
    }
    for (const model of ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-reserve', 'codex-auto-review']) {
      assert.equal(resolveOpenAiMaxTokensField(model, undefined, {}), 'max_completion_tokens');
      assert.equal(isReasoningModel('openai-responses', model, null), true);
    }
    assert.equal(estimateCostCents('openai', 'gpt-6.3-astra', 1_000_000, 1_000_000, { env: {} }), 1800);
    assert.equal(estimateCostCents('openai', 'gpt-6.2-astra', 1_000_000, 1_000_000, { env: {} }), 1500);
    assert.equal(estimateCostCents('openai', 'gpt-6.2-sol', 1_000_000, 1_000_000, { env: {} }), 1500);
  });

  it('routes codex/gpt-6.3-astra, oar-codex/gpt-6.3-astra, and delegate:codex/gpt-6.3-astra across platform SSoT and runner registry', () => {
    assert.deepEqual(parseCliPrefixFromModel('codex/gpt-6.3-astra'), { cli: 'codex', matchedPrefix: 'codex', strippedModel: 'gpt-6.3-astra' });
    assert.deepEqual(parseCliPrefixFromModel('oar-codex/gpt-6.3-astra'), {
      cli: 'codex', matchedPrefix: 'oar-codex', strippedModel: 'gpt-6.3-astra', preferredDriverId: 'oar-codex',
    });

    const nativePlan = resolveTurnExecutionPlan({ actor: { id: 'root', kind: 'root', model: 'codex/gpt-6.3-astra' }, env: {} });
    assert.equal(nativePlan.transport, 'native-cli');
    assert.equal(nativePlan.runtimeMode, 'codex-cli');
    assert.equal(nativePlan.rawCli, 'codex');
    assert.equal(nativePlan.continuationKey, 'codex');
    assert.equal(nativePlan.strippedModel, 'gpt-6.3-astra');

    assert.deepEqual(validateDelegateModelSyntax('delegate:codex/gpt-6.3-astra'), {
      ok: true, engine: 'codex', model: 'gpt-6.3-astra', canonicalCli: 'codex',
    });

    const delegatePlan = resolveTurnExecutionPlan({ actor: { id: 'del-model-1', kind: 'worker', model: 'delegate:codex/gpt-6.3-astra' }, env: {} });
    assert.equal(delegatePlan.transport, 'delegate-cli');
    assert.equal(delegatePlan.rawCli, 'codex');
    assert.equal(delegatePlan.engine, 'delegate:codex');
    assert.equal(delegatePlan.continuationKey, 'codex');
    assert.equal(delegatePlan.strippedModel, 'gpt-6.3-astra');

    const runnerReg = createRunnerHarnessRegistry({ PATH: process.env.PATH ?? '', CODEX_API_KEY: 'sk-ambient-must-not-leak' });
    const nativeTarget = resolveNativeHarnessTarget({ resolvedModelRaw: 'codex/gpt-6.3-astra', harnessRegistry: runnerReg, env: {} });
    assert.equal(nativeTarget.rawCli, 'codex');
    assert.equal(nativeTarget.continuationKey, 'codex');
    assert.equal(nativeTarget.runtimeMode, 'codex-cli');
    assert.equal(runnerReg.resolve({ model: 'codex/gpt-6.3-astra', env: {} })?.id, 'oar-codex');
    assert.equal(runnerReg.resolve({ model: 'oar-codex/gpt-6.3-astra', env: {} })?.id, 'oar-codex');
  });

  it('parses LEAF_DELEGATE_CODEX_ACCOUNTS_JSON, enforces slot failover on cooldownByFamily.gpt, and seeds CODEX_HOME + proxy env', async () => {
    await withTmpDir('leaf-codex-pool-', async (tmp) => {
      const seed1 = path.join(tmp, 'seed-codex-1');
      const seed2 = path.join(tmp, 'seed-codex-2');
      fs.mkdirSync(path.join(seed1, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(seed1, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok-slot-1' } }), { mode: 0o600 });
      fs.mkdirSync(seed2, { recursive: true });

      const parsed = parseAllLocalRuntimes('codex', {
        LEAF_DELEGATE_CODEX_ACCOUNTS_JSON: JSON.stringify([
          { id: 'codex-pro-1', seedHomeDir: seed1, upstreamProxyUrl: 'http://127.0.0.1:18101', maxConcurrency: 4 },
          { id: 'codex-pro-2', seedHomeDir: seed2, upstreamProxyUrl: 'http://127.0.0.1:18102', maxConcurrency: 4 },
        ]),
      });
      assert.equal(parsed.length, 2);
      assert.equal(parsed[0]!.agentType, 'codex');
      assert.equal(parsed[0]!.upstreamProxyUrl, 'http://127.0.0.1:18101');

      const nowMs = 1_770_000_000_000;
      const registry = new RuntimeRegistry({
        profiles: profilesFromParsedLocalRuntimes(parsed), policy: new StickyWeightedRendezvousPolicy(), now: () => nowMs,
      });

      const acq1 = registry.acquire({
        agentType: 'codex', actorId: 'del-model-astra', modelFamily: normalizeModelFamily('gpt-6.3-astra'),
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs,
      });
      assert.equal(acq1.ok, true);
      if (!acq1.ok) throw new Error('expected codex slot acquisition');
      const firstSlotId = acq1.lease.runtime.id;
      const otherSlotId = firstSlotId === 'codex-pro-1' ? 'codex-pro-2' : 'codex-pro-1';

      acq1.lease.settle({ kind: 'rate_limit_429', retryAfterMs: 120_000, modelFamily: 'gpt', nowMs });
      const snap1 = registry.getSnapshots('codex', nowMs).find((s) => s.profile.id === firstSlotId)!;
      assert.ok(snap1.cooldownByFamily?.gpt);
      assert.equal(snap1.cooldownByFamily?.claude, undefined);

      const acq2 = registry.acquire({
        agentType: 'codex', actorId: 'del-model-astra', modelFamily: normalizeModelFamily('gpt-6.2-sol'),
        priorRuntimeId: firstSlotId, priorSessionId: 'thr-old', priorLastTurnAtMs: nowMs, priorCompacted: false, nowMs: nowMs + 1_000,
      });
      assert.equal(acq2.ok, true);
      if (!acq2.ok) throw new Error('expected failover');
      assert.equal(acq2.lease.runtime.id, otherSlotId);
      assert.equal(acq2.lease.switchedRuntime, true);
      acq2.lease.settle({ kind: 'success', modelFamily: 'gpt', nowMs: nowMs + 2_000 });

      const dbDir = path.join(tmp, 'data');
      fs.mkdirSync(dbDir, { recursive: true });
      const prepared = await prepareAgyChildEnv({
        baseEnv: { PATH: process.env.PATH ?? '', CODEX_API_KEY: 'sk-ambient-stripped' },
        actor: { id: 'actor-codex-2', kind: 'worker', name: 'codex:actor-codex-2', parentId: 'root', projectId: null, status: 'running', model: 'codex/gpt-6.3-astra', workDir: tmp, spentCents: 0, budgetCents: -1, updatedAt: nowMs },
        client: { socketPath: path.join(tmp, 'kernel.sock') } as never,
        store: { dbPath: path.join(dbDir, 'state.db') } as never,
        tracesDir: path.join(dbDir, 'traces'), cwd: tmp, turnId: 'turn-codex-1', leaseEpoch: 1,
        runtime: { id: 'codex-pro-2', seedHomeDir: seed2, upstreamProxyUrl: 'http://127.0.0.1:18102' },
        dbPath: path.join(dbDir, 'state.db'), engine: 'codex', trackActiveLease: false, ephemeralOneShot: false,
      });
      try {
        assert.equal(prepared.env.HTTPS_PROXY, 'http://127.0.0.1:18102');
        assert.equal(prepared.env.HTTP_PROXY, 'http://127.0.0.1:18102');
        assert.equal(prepared.env.ALL_PROXY, 'http://127.0.0.1:18102');
        assert.equal(prepared.env.https_proxy, 'http://127.0.0.1:18102');
        assert.equal(prepared.env.NO_PROXY, '127.0.0.1,localhost');
        assert.equal(prepared.env.CODEX_API_KEY, undefined);
        assert.ok(prepared.env.CODEX_HOME && prepared.env.CODEX_HOME.endsWith(`${path.sep}.codex`));
        assert.equal(fs.existsSync(prepared.env.CODEX_HOME), true);
      } finally {
        await prepared.cleanup();
      }

      for (const aliasEngine of ['oar-codex', 'codex-cli'] as const) {
        const aliasPrepared = await prepareAgyChildEnv({
          baseEnv: { PATH: process.env.PATH ?? '' },
          actor: { id: `actor-${aliasEngine}`, kind: 'worker', name: aliasEngine, parentId: 'root', projectId: null, status: 'running', model: `${aliasEngine}/gpt-6.3-astra`, workDir: tmp, spentCents: 0, budgetCents: -1, updatedAt: nowMs },
          client: { socketPath: path.join(tmp, 'kernel.sock') } as never,
          store: { dbPath: path.join(dbDir, 'state.db') } as never,
          tracesDir: path.join(dbDir, 'traces'), cwd: tmp, turnId: `turn-${aliasEngine}`, leaseEpoch: 1,
          runtime: { id: 'codex-pro-2', seedHomeDir: seed2, upstreamProxyUrl: 'http://127.0.0.1:18102' },
          dbPath: path.join(dbDir, 'state.db'), engine: aliasEngine, trackActiveLease: false, ephemeralOneShot: false,
        });
        try {
          assert.ok(aliasPrepared.env.CODEX_HOME && aliasPrepared.env.CODEX_HOME.endsWith(`${path.sep}.codex`));
          assert.equal(fs.existsSync(aliasPrepared.env.CODEX_HOME), true);
        } finally {
          await aliasPrepared.cleanup();
        }
      }
    });
  });

  it('enforces fail-closed cross-engine resume isolation and recognizes Codex missing rollout + login auth errors', () => {
    assert.equal(isContinuationCompatible('codex', 'codex'), true);
    assert.equal(isContinuationCompatible('agy', 'codex'), false);
    assert.equal(isContinuationCompatible('claude', 'codex'), false);
    assert.equal(isContinuationCompatible('devin', 'codex'), false);
    assert.equal(isContinuationCompatible(null, 'codex'), false);

    assert.equal(
      isResumeSessionNotFoundFailure({
        exitCode: 1,
        stderr: 'Error: thread/resume: thread/resume failed: no rollout found for thread id 00000000-0000-0000-0000-000000000000 (code -32600)',
      }),
      true,
    );
    assert.equal(
      isResumeSessionNotFoundFailure({
        exitCode: 0,
        stderr: 'no rollout found for thread id 00000000-0000-0000-0000-000000000000',
      }),
      false,
    );

    const authClassified = classifySlotFailure({ stderr: 'Error: Not logged in. Run `codex login` or set CODEX_API_KEY.' });
    assert.equal(authClassified.outcome, 'auth_expired');
    assert.equal(authClassified.errorCode, 'AUTH_REQUIRED');
    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'codex', exitCode: 1, stderr: 'Run `codex login` or set CODEX_API_KEY.' }),
      'auth_error',
    );
  });

  it('routes api:custom/<model>, delegate:ollama/<model>, and delegate:api workers through HTTP API without invoking delegateExecutor', async () => {
    const k = await createTestKernel('leaf-api-delegate-route-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const policyPath = path.join(k.dir, 'policy.json');
    const settingsPath = path.join(k.dir, 'settings.json');
    const providerKeysPath = path.join(k.dir, 'provider-keys.json');
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        schemaVersion: 1,
        defaultModel: 'api:custom/qwen3:8b',
        roleModels: { worker: { model: 'api:custom/qwen3:8b', effort: 'high' }, reviewer: { sandboxMode: 'read_only' } },
      }, null, 2),
    );
    const baseSettings = { rootRuntime: 'api', projectRuntime: 'api', providerKind: 'custom', 'model.root': 'qwen3:8b' };
    fs.writeFileSync(settingsPath, JSON.stringify(baseSettings));
    fs.writeFileSync(
      providerKeysPath,
      JSON.stringify({
        version: 1,
        defaultProvider: 'custom',
        providers: {
          custom: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b', slots: [{ id: 'default', apiKey: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' }] },
          openai: { slots: [{ id: 'default', apiKey: 'sk-test-openai-i4343' }] },
        },
      }),
      { mode: 0o600 },
    );

    try {
      const ollamaPlan = resolveTurnExecutionPlan({ actor: { id: 'del-ollama-1', kind: 'worker', model: 'delegate:ollama/qwen3:8b' }, env: {} });
      assert.equal(ollamaPlan.transport, 'http-api');
      assert.equal(ollamaPlan.runtimeMode, 'api');
      assert.equal(ollamaPlan.apiProviderHint, 'custom');
      assert.equal(ollamaPlan.modelRaw, 'api:custom/qwen3:8b');

      const bareDelegateApiPlan = resolveTurnExecutionPlan({ actor: { id: 'del-api-bare', kind: 'worker', model: 'delegate:api' }, env: {} });
      assert.equal(bareDelegateApiPlan.transport, 'http-api');
      assert.equal(bareDelegateApiPlan.runtimeMode, 'api');

      const fakeDefaultProvider: ModelProvider = { kind: 'custom', generate: async () => { throw new Error('unused'); } };
      const openaiResolved = resolveProviderForActorModel(
        'delegate:openai/gpt-4o', fakeDefaultProvider, new Map(), { LEAF_PROVIDER_KEYS_FILE: providerKeysPath }, { explicitEnvProvided: true },
      );
      assert.equal(openaiResolved?.kind, 'openai');

      await k.client.upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'api:custom/qwen3:8b', workDir: k.dir, budgetCents: -1 });
      const issue = await k.client.request<{ id: string }>({
        op: 'issue.create', actorId: 'agent1', issue: { title: 'API delegate worker test', status: 'doing', body: 'test' },
      });

      const apiRequests: ModelRequest[] = [];
      let delegateCliCalls = 0;
      const spyApiProvider: ModelProvider = {
        kind: 'custom',
        async generate(req) {
          apiRequests.push(req);
          return { text: `completed ${req.model}`, toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10, costCents: 0 } };
        },
      };
      const failIfCliDelegate = {
        async runDelegate() {
          delegateCliCalls += 1;
          throw new Error('Native CLI delegateExecutor must NOT be invoked for API/local workers');
        },
      };

      const runApiWorker = (actorId: string, sessionId: string) =>
        runFixtureTurn({
          dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
          actorId, sessionId, policyFilePath: policyPath, settingsPath,
          provider: spyApiProvider, delegateExecutor: failIfCliDelegate,
          env: { LEAF_PROVIDER_KEYS_FILE: providerKeysPath },
        });

      // Case A: api:custom/qwen3:8b + monthly budget recheck
      await k.client.upsertActor({
        id: 'del-api-ollama1', kind: 'worker', name: 'api:del-api-ollama1', parentId: 'agent1', status: 'idle',
        model: 'api:custom/qwen3:8b', workDir: k.dir, budgetCents: -1, issueId: issue.id, requireOpenIssue: true,
      });
      await k.client.postInbox({
        targetActorId: 'del-api-ollama1', senderId: 'agent1', kind: 'delegate', refId: issue.id,
        payload: { cli: 'api:custom/qwen3:8b', goal: 'Audit local code', role: 'reviewer', sandboxMode: 'read_only' },
      });

      k.db.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at) VALUES ('charge','agent1','assistant','assistant',10,?)`).run(Date.now());
      fs.writeFileSync(settingsPath, JSON.stringify({ ...baseSettings, monthlyBudgetCents: 10 }));
      const blocked = await runApiWorker('del-api-ollama1', 'sess-budget');
      assert.equal(blocked.status, 'blocked');
      assert.match(blocked.reason ?? '', /每月/);
      assert.equal(apiRequests.length, 0);

      fs.writeFileSync(settingsPath, JSON.stringify(baseSettings));
      const resA = await runApiWorker('del-api-ollama1', 'sess-api-a');
      assert.equal(resA.status, 'completed');
      assert.equal(delegateCliCalls, 0);
      assert.equal(apiRequests.length, 1);
      assert.equal(apiRequests[0]!.model, 'qwen3:8b');
      assert.match(apiRequests[0]!.system, /Write scope: read-only/);

      // Case B: legacy delegate:ollama/qwen3:8b
      await k.client.upsertActor({
        id: 'del-ollama-legacy', kind: 'worker', name: 'ollama:legacy', parentId: 'agent1', status: 'idle',
        model: 'delegate:ollama/qwen3:8b', workDir: k.dir, budgetCents: -1, issueId: issue.id, requireOpenIssue: true,
      });
      await k.client.postInbox({
        targetActorId: 'del-ollama-legacy', senderId: 'agent1', kind: 'delegate', refId: issue.id,
        payload: { cli: 'ollama/qwen3:8b', goal: 'Run on ollama' },
      });
      const resB = await runApiWorker('del-ollama-legacy', 'sess-api-b');
      assert.equal(resB.status, 'completed');
      assert.equal(delegateCliCalls, 0);
      assert.equal(apiRequests.length, 2);
      assert.equal(apiRequests[1]!.model, 'qwen3:8b');

      // Case B2: intentional slashed model ID (e.g. OpenRouter) under api:custom/ preserves vendor/model
      await k.client.upsertActor({
        id: 'del-openrouter-slashed', kind: 'worker', name: 'api:openrouter', parentId: 'agent1', status: 'idle',
        model: 'api:custom/anthropic/claude-3.5-sonnet', workDir: k.dir, budgetCents: -1, issueId: issue.id, requireOpenIssue: true,
      });
      await k.client.postInbox({
        targetActorId: 'del-openrouter-slashed', senderId: 'agent1', kind: 'delegate', refId: issue.id,
        payload: { cli: 'api:custom/anthropic/claude-3.5-sonnet', goal: 'Run slashed OpenRouter model' },
      });
      const resB2 = await runApiWorker('del-openrouter-slashed', 'sess-api-b2');
      assert.equal(resB2.status, 'completed');
      assert.equal(apiRequests.length, 3);
      assert.equal(apiRequests[2]!.model, 'anthropic/claude-3.5-sonnet');

      // Case C: bare placeholder api:custom resolves configured provider model
      await k.client.upsertActor({
        id: 'del-api-placeholder', kind: 'worker', name: 'api:placeholder', parentId: 'agent1', status: 'idle',
        model: 'api:custom', workDir: k.dir, budgetCents: -1, issueId: issue.id, requireOpenIssue: true,
      });
      await k.client.postInbox({
        targetActorId: 'del-api-placeholder', senderId: 'agent1', kind: 'delegate', refId: issue.id,
        payload: { cli: 'api:custom', goal: 'Run with provider-keys model fallback' },
      });
      const resC = await runApiWorker('del-api-placeholder', 'sess-api-c');
      assert.equal(resC.status, 'completed');
      assert.equal(delegateCliCalls, 0);
      assert.equal(apiRequests.length, 4);
      assert.equal(apiRequests[3]!.model, 'qwen3:8b');
    } finally {
      await k.cleanup();
    }
  });
});
