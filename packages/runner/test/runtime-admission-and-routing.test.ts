import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolveDelegateSpec } from '../../execd/src/index.ts';
import {
  DefaultFirstEnabledPolicy,
  RuntimeRegistry,
  ScheduleWindowRotationPolicy,
  type DelegateExecutionRequest,
  type RuntimeProfile,
} from '../src/index.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { classifyRuntimePreAcquireGate } from '../src/runner-loop.ts';
import { RuntimeCapacity } from '../src/runtime-capacity.ts';
import { loadRuntimeSelectorPolicy, type RuntimeRegistryAlert } from '../src/runtime-registry.ts';
import type { RuntimeSnapshot } from '../src/runtime-registry-policies.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { makeIsolatedEnv } from './helpers/tmp.ts';

function makeRenameProfile(rootDir: string): RuntimeProfile {
  return {
    id: 'agy-single',
    agentType: 'agy',
    enabled: true,
    seedHomeDir: path.join(rootDir, 'seed'),
    upstreamProxyUrl: 'http://127.0.0.1:18101',
  };
}

const ADMISSION_PROFILE = {
  id: 'rt-admission',
  agentType: 'agy',
  enabled: true,
  seedHomeDir: 'seed-admission',
  maxConcurrency: 1,
  weight: 1,
} as const;

function makeSnapshot(overrides: Partial<RuntimeSnapshot> = {}): RuntimeSnapshot {
  return {
    profile: ADMISSION_PROFILE,
    state: 'active',
    inFlight: 0,
    available: 1,
    cooldownUntil: null,
    consecutive429s: 0,
    lastUsedAt: null,
    last429At: null,
    haltedAt: null,
    haltReason: null,
    haltErrorCode: null,
    ...overrides,
  };
}

function fakeRegistry(snapshots: RuntimeSnapshot[]): Pick<RuntimeRegistry, 'hasRuntimesFor' | 'getSnapshotsAsync'> {
  return {
    hasRuntimesFor: () => true,
    getSnapshotsAsync: async () => snapshots,
  };
}

async function seedDelegateTurn(t: TestContext, model: string) {
  const h = await createTestKernel('leaf-delegate-alias-');
  t.after(h.cleanup);
  const actorId = 'worker';
  await h.client.upsertActor({ id: actorId, kind: 'worker', name: actorId, model, workDir: h.workDir });
  await h.client.postInbox({
    targetActorId: actorId,
    senderId: 'user',
    kind: 'user_message',
    payload: { text: 'hello' },
  });
  return {
    actorId,
    sessionId: 'session',
    dbPath: h.dbPath,
    socketPath: h.sockPath,
    tracesDir: h.tracesDir,
    env: makeIsolatedEnv(h.dir),
    requireSandboxedDelegate: true,
  };
}

describe('runtime-state atomic rename retry and queued flush recovery', () => {
  for (const errno of ['EPERM', 'EACCES'] as const) {
    it(`retries ${errno}, cleans the failed temp file, and persists queued 429 state on the next flush`, async () => {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-runtime-rename-${errno.toLowerCase()}-`));
      const statePath = path.join(rootDir, 'runtime-state.json');
      const profile = makeRenameProfile(rootDir);
      fs.mkdirSync(profile.seedHomeDir!, { recursive: true });
      const nowMs = Date.parse('2026-12-25T10:00:00Z');
      const alerts: Array<{ code: string }> = [];
      const registry = new RuntimeRegistry({
        profiles: [profile],
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: rootDir,
        now: () => nowMs,
        validateIsolation: false,
        onAlert: (alert) => alerts.push(alert),
      });

      const originalRenameSync = fs.renameSync;
      let injectedRenameAttempts = 0;
      (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((
        oldPath: fs.PathLike,
        newPath: fs.PathLike,
      ) => {
        if (String(newPath) === statePath && injectedRenameAttempts < 4) {
          injectedRenameAttempts += 1;
          const error = Object.assign(new Error(`${errno}: simulated rename contention`), { code: errno });
          throw error;
        }
        return originalRenameSync(oldPath, newPath);
      }) as typeof fs.renameSync;

      try {
        registry.recordRateLimit429('agy-single', {
          modelFamily: 'claude',
          retryAfterMs: 60_000,
          nowMs,
        });
        // The first bounded retry pass reports the failed commit and leaves
        // its mutation batch queued for an explicit later flush.
        await registry.flushPersistedState();
      } finally {
        (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = originalRenameSync;
      }

      assert.equal(injectedRenameAttempts, 4, 'rename contention must use only the bounded retry budget');
      assert.equal(registry.getPersistErrorCount(), 1);
      assert.equal(alerts.filter((alert) => alert.code === 'runtime_state_persist_failed').length, 1);
      assert.equal(fs.existsSync(statePath), false, 'a failed atomic commit must not publish a partial state file');
      const orphanedTemps = fs.readdirSync(rootDir).filter((entry) => entry.startsWith('runtime-state.json.tmp.'));
      assert.deepEqual(orphanedTemps, [], 'failed atomic commit must unlink its orphaned temp file');
      assert.equal(registry.getSnapshots('agy', nowMs, 'claude')[0]?.state, 'cooldown');

      // No unrelated write is needed. The next explicit flush re-drives the
      // queued 429 operation after the transient rename contention clears.
      await registry.flushPersistedState();
      assert.equal(fs.existsSync(statePath), true);

      const peer = new RuntimeRegistry({
        profiles: [profile],
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: rootDir,
        now: () => nowMs,
        validateIsolation: false,
      });
      assert.equal(peer.getSnapshots('agy', nowMs, 'claude')[0]?.state, 'cooldown');
      const acquired = peer.acquire({
        agentType: 'agy',
        actorId: 'peer',
        actorKind: 'worker',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        modelFamily: 'claude',
        nowMs,
      });
      assert.equal(acquired.ok, false);
      if (!acquired.ok) assert.equal(acquired.reason, 'all_cooldown');

      fs.rmSync(rootDir, { recursive: true, force: true });
    });
  }
});

describe('cooldown/capacity runtime admission gate and zero-step release quarantine', () => {
  it('keeps one root overflow lease separate from ordinary worker capacity', () => {
    for (const maxConcurrency of [1, 3]) {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-role-capacity-${maxConcurrency}-`));
      const profile = { ...ADMISSION_PROFILE, maxConcurrency, seedHomeDir: path.join(rootDir, 'seed') };
      fs.mkdirSync(profile.seedHomeDir, { recursive: true });
      const registry = new RuntimeRegistry({
        dataDir: path.join(rootDir, 'runtime-state'), profiles: [profile],
        policy: new DefaultFirstEnabledPolicy(), validateIsolation: false,
      });
      const context = (actorId: string, actorKind: 'root' | 'worker') => ({
        agentType: 'agy', actorId, actorKind, priorRuntimeId: null, priorSessionId: null,
        priorLastTurnAtMs: null, priorCompacted: false, nowMs: Date.now(),
      } as const);
      const root = registry.acquire(context(`root-${maxConcurrency}`, 'root'));
      assert.equal(root.ok, true);
      const rootWorkers = Array.from({ length: maxConcurrency }, (_, i) =>
        registry.acquire(context(`root-workers-${maxConcurrency}-${i}`, 'worker')),
      );
      assert.equal(rootWorkers.every((lease) => lease.ok), true);
      assert.equal(registry.acquire(context(`worker-over-${maxConcurrency}`, 'worker')).ok, false);
      assert.equal(registry.acquire(context(`root-over-${maxConcurrency}`, 'root')).ok, false);
      if (root.ok) root.lease.release();
      for (const lease of rootWorkers) if (lease.ok) lease.lease.release();

      const workers = Array.from({ length: maxConcurrency }, (_, i) =>
        registry.acquire(context(`workers-first-${maxConcurrency}-${i}`, 'worker')),
      );
      assert.equal(workers.every((lease) => lease.ok), true);
      const rootAfterWorkers = registry.acquire(context(`root-after-workers-${maxConcurrency}`, 'root'));
      assert.equal(rootAfterWorkers.ok, true);
      assert.equal(registry.acquire(context(`worker-after-root-${maxConcurrency}`, 'worker')).ok, false);
      assert.equal(registry.acquire(context(`root-second-${maxConcurrency}`, 'root')).ok, false);
      if (rootAfterWorkers.ok) rootAfterWorkers.lease.release();
      for (const lease of workers) if (lease.ok) lease.lease.release();
      const refill = registry.acquire(context(`refill-${maxConcurrency}`, 'worker'));
      assert.equal(refill.ok, true);
      if (refill.ok) refill.lease.release();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps schedule host capacity role-aware in both admission orders', () => {
    for (const maxConcurrency of [1, 3]) {
      const schedule = new ScheduleWindowRotationPolicy({
        timezone: 'UTC',
        maxJitterMinutes: 0,
        hostMaxConcurrency: maxConcurrency,
        shifts: [{ runtimeId: ADMISSION_PROFILE.id, activeStart: '00:00', drainStart: '23:00', shiftEnd: '23:59' }],
      });
      const makeRegistry = () => {
        const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-schedule-role-${maxConcurrency}-`));
        const profile = { ...ADMISSION_PROFILE, maxConcurrency, seedHomeDir: path.join(rootDir, 'seed') };
        fs.mkdirSync(profile.seedHomeDir, { recursive: true });
        return {
          rootDir,
          registry: new RuntimeRegistry({
            dataDir: path.join(rootDir, 'runtime-state'), profiles: [profile],
            policy: schedule, validateIsolation: false,
          }),
        };
      };
      const context = (actorId: string, actorKind: 'root' | 'worker') => ({
        agentType: 'agy', actorId, actorKind, priorRuntimeId: null, priorSessionId: null,
        priorLastTurnAtMs: null, priorCompacted: false, nowMs: Date.now(),
      } as const);

      const rootFirst = makeRegistry();
      const root = rootFirst.registry.acquire(context(`schedule-root-first-${maxConcurrency}`, 'root'));
      assert.equal(root.ok, true);
      const workersAfterRoot = Array.from({ length: maxConcurrency }, (_, i) =>
        rootFirst.registry.acquire(context(`schedule-workers-after-root-${maxConcurrency}-${i}`, 'worker')),
      );
      assert.equal(workersAfterRoot.every((lease) => lease.ok), true);
      assert.equal(rootFirst.registry.acquire(context(`schedule-worker-over-${maxConcurrency}`, 'worker')).ok, false);
      assert.equal(rootFirst.registry.acquire(context(`schedule-root-second-${maxConcurrency}`, 'root')).ok, false);
      if (root.ok) root.lease.release();
      for (const lease of workersAfterRoot) if (lease.ok) lease.lease.release();
      fs.rmSync(rootFirst.rootDir, { recursive: true, force: true });

      const workersFirst = makeRegistry();
      const workers = Array.from({ length: maxConcurrency }, (_, i) =>
        workersFirst.registry.acquire(context(`schedule-workers-first-${maxConcurrency}-${i}`, 'worker')),
      );
      assert.equal(workers.every((lease) => lease.ok), true);
      const rootAfterWorkers = workersFirst.registry.acquire(context(`schedule-root-after-workers-${maxConcurrency}`, 'root'));
      assert.equal(rootAfterWorkers.ok, true);
      assert.equal(workersFirst.registry.acquire(context(`schedule-worker-after-root-${maxConcurrency}`, 'worker')).ok, false);
      assert.equal(workersFirst.registry.acquire(context(`schedule-root-after-root-${maxConcurrency}`, 'root')).ok, false);
      if (rootAfterWorkers.ok) rootAfterWorkers.lease.release();
      for (const lease of workers) if (lease.ok) lease.lease.release();
      fs.rmSync(workersFirst.rootDir, { recursive: true, force: true });
    }
  });

  it('does not double-subtract root load for an in-memory multi-profile host cap', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-schedule-memory-host-'));
    const profiles = [1, 2].map((index) => ({
      ...ADMISSION_PROFILE,
      id: `rt-memory-${index}`,
      maxConcurrency: 1,
      seedHomeDir: path.join(rootDir, `seed-${index}`),
    }));
    for (const profile of profiles) fs.mkdirSync(profile.seedHomeDir, { recursive: true });
    const registry = new RuntimeRegistry({
      profiles,
      policy: new ScheduleWindowRotationPolicy({
        timezone: 'UTC',
        maxJitterMinutes: 0,
        hostMaxConcurrency: 1,
        shifts: profiles.map((profile) => ({
          runtimeId: profile.id, activeStart: '00:00', drainStart: '23:00', shiftEnd: '23:59',
        })),
      }),
      validateIsolation: false,
    });
    const context = (actorId: string, actorKind: 'root' | 'worker') => ({
      agentType: 'agy', actorId, actorKind, priorRuntimeId: null, priorSessionId: null,
      priorLastTurnAtMs: null, priorCompacted: false, nowMs: Date.now(),
    } as const);
    const root = registry.acquire(context('memory-root', 'root'));
    assert.equal(root.ok, true);
    const worker = registry.acquire(context('memory-worker-1', 'worker'));
    assert.equal(worker.ok, true);
    const worker2 = registry.acquire(context('memory-worker-2', 'worker'));
    assert.equal(worker2.ok, false);
    if (!worker2.ok) assert.equal(worker2.reason, 'all_at_capacity');
    if (worker.ok) worker.lease.release();
    if (root.ok) root.lease.release();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('keeps the half-open circuit probe single-flight across roles', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-half-open-role-'));
    const profile = { ...ADMISSION_PROFILE, seedHomeDir: path.join(rootDir, 'seed') };
    fs.mkdirSync(profile.seedHomeDir, { recursive: true });
    let now = 100_000;
    const registry = new RuntimeRegistry({
      dataDir: path.join(rootDir, 'runtime-state'), profiles: [profile],
      policy: new DefaultFirstEnabledPolicy(), validateIsolation: false, now: () => now,
    });
    registry.recordRateLimit429(profile.id, { nowMs: now, retryAfterMs: 1_000 });
    now += 30_001;
    const context = (actorId: string, actorKind: 'root' | 'worker') => ({
      agentType: 'agy', actorId, actorKind, priorRuntimeId: null, priorSessionId: null,
      priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
    } as const);
    const root = registry.acquire(context('root', 'root'));
    assert.equal(root.ok, true);
    const worker = registry.acquire(context('worker', 'worker'));
    assert.equal(worker.ok, false);
    if (root.ok) root.lease.release();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('applies the same role-aware accounting to CLI leases', () => {
    for (const limit of [1, 3]) {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-cli-role-capacity-${limit}-`));
      const leases = RuntimeCapacity.forCli(path.join(rootDir, 'settings.json'));
      const root = leases.reserveCli('agy', limit + 1, 'root');
      assert.equal(typeof root, 'function');
      const workers = Array.from({ length: limit }, () => leases.reserveCli('agy', limit, 'worker'));
      assert.equal(workers.every((lease) => typeof lease === 'function'), true);
      assert.equal(leases.reserveCli('agy', limit, 'worker'), undefined);
      assert.equal(leases.reserveCli('agy', limit + 1, 'root'), undefined);
      for (const release of workers) release?.();
      root?.();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps ordinary CLI lease names compatible and heals a released root remnant', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cli-lease-compat-'));
    const leases = RuntimeCapacity.forCli(path.join(rootDir, 'settings.json'));
    const leaseDir = path.join(rootDir, 'locks', 'cli', 'runtime-capacity');
    const workerRelease = leases.reserveCli('agy', 1, 'worker');
    assert.equal(typeof workerRelease, 'function');
    const workerFiles = fs.readdirSync(leaseDir).filter((entry) => entry !== 'admission.lock');
    assert.equal(workerFiles.length, 1);
    assert.equal(workerFiles[0]?.endsWith('.worker'), false, 'ordinary leases must keep the legacy filename shape');
    assert.equal(leases.cliFull('agy', 1, 'worker'), true);
    workerRelease?.();

    const rootRelease = leases.reserveCli('agy', 2, 'root');
    assert.equal(typeof rootRelease, 'function');
    const rootFiles = fs.readdirSync(leaseDir).filter((entry) => entry.endsWith('.root'));
    assert.equal(rootFiles.length, 1);
    const rootFile = path.join(leaseDir, rootFiles[0]!);
    const originalRmSync = fs.rmSync;
    let injected = false;
    (fs as unknown as { rmSync: typeof fs.rmSync }).rmSync = ((target: fs.PathLike, options?: fs.RmDirOptions | fs.RmOptions) => {
      if (String(target) === rootFile && !injected) {
        injected = true;
        throw Object.assign(new Error('simulated transient lease cleanup failure'), { code: 'EBUSY' });
      }
      return originalRmSync(target, options as never);
    }) as typeof fs.rmSync;
    try {
      rootRelease?.();
    } finally {
      (fs as unknown as { rmSync: typeof fs.rmSync }).rmSync = originalRmSync;
    }
    assert.equal(fs.existsSync(rootFile), true, 'the injected failure should leave a remnant for the next scan');
    assert.equal(leases.cliFull('agy', 2, 'root'), false, 'released same-process root remnants must not consume capacity');
    assert.equal(fs.existsSync(rootFile), false, 'the next scan should retry and remove the remnant');
    assert.equal(injected, true);
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('classifies temporary pool outages with the earliest recovery hint and leaves permanent auth states alone', async () => {
    const now = 100_000;
    const cooldown = await classifyRuntimePreAcquireGate(
      fakeRegistry([
        makeSnapshot({ state: 'cooldown', available: 0, cooldownUntil: now + 8_000 }),
        makeSnapshot({ state: 'auth_required', available: 0, authQuarantinedUntil: now + 3_000 }),
        makeSnapshot({ profile: { ...ADMISSION_PROFILE, enabled: false }, available: 1 }),
      ]),
      'agy',
      'gemini',
      now,
    );
    assert.deepEqual(cooldown, { reason: 'all_cooldown', retryAfterMs: 3_000 });

    const authOnly = await classifyRuntimePreAcquireGate(
      fakeRegistry([makeSnapshot({ state: 'auth_required', available: 0 })]),
      'agy',
      'gemini',
      now,
    );
    assert.equal(authOnly, null);

    const saturated = await classifyRuntimePreAcquireGate(
      fakeRegistry([makeSnapshot({ available: 0, inFlight: 1 })]),
      'agy',
      'gemini',
      now,
    );
    assert.deepEqual(saturated, { reason: 'runtime_at_capacity' });

    const rootOverflow = await classifyRuntimePreAcquireGate(
      fakeRegistry([makeSnapshot({ available: 0, inFlight: 1 })]),
      'agy',
      'gemini',
      now,
      'root',
    );
    assert.equal(rootOverflow, null);
    const workerBehindRoot = await classifyRuntimePreAcquireGate(
      fakeRegistry([makeSnapshot({ available: 0, inFlight: 2, rootInFlightCount: 1 })]),
      'agy',
      'gemini',
      now,
      'worker',
    );
    assert.deepEqual(workerBehindRoot, { reason: 'runtime_at_capacity' });
  });

  it('returns busy before Kernel claim when every runtime is cooling down', async () => {
    const k = await createTestKernel('leaf-pre-acquire-cooldown-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const seedHome = path.join(k.dir, 'seed-agy');
    fs.mkdirSync(seedHome, { recursive: true });
    try {
      const registry = new RuntimeRegistry({
        dataDir: path.join(k.dir, 'runtime-state'),
        profiles: [{ ...ADMISSION_PROFILE, seedHomeDir: seedHome }],
      });
      const cooldownAt = Date.now();
      registry.recordRateLimit429('rt-admission', { retryAfterMs: 60_000, nowMs: cooldownAt });
      await k.client.upsertActor({
        id: 'pre-acquire-worker',
        kind: 'worker',
        name: 'Pre-acquire worker',
        status: 'idle',
        model: 'agy/gemini-3',
      });
      await k.client.postInbox({
        targetActorId: 'pre-acquire-worker',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'retry after cooldown' },
      });

      let executorCalls = 0;
      const summary = await runTurnLoop({
        actorId: 'pre-acquire-worker',
        sessionId: 'pre-acquire-session',
        dbPath: k.dbPath,
        tracesDir: k.tracesDir,
        socketPath: k.sockPath,
        existingClient: k.client,
        existingStore: k.store,
        runtimeRegistry: registry,
        agyCliExecutor: async () => {
          executorCalls += 1;
          throw new Error('pre-acquire gate must avoid the CLI');
        },
      });

      assert.equal(summary.status, 'busy');
      assert.equal(summary.reason, 'all_cooldown');
      assert.ok((summary.retryAfterMs ?? 0) > 0);
      assert.equal(executorCalls, 0);
      const attemptCount = (
        k.db.raw.prepare(`SELECT COUNT(*) AS count FROM turn_attempts WHERE actor_id = ?`).get('pre-acquire-worker') as {
          count: number;
        }
      ).count;
      assert.equal(Number(attemptCount), 0);
    } finally {
      await k.cleanup();
    }
  });

  it('escalates repeated zero-step releases and clears the guard on actor.resume', async () => {
    const k = await createTestKernel('leaf-zero-step-guard-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    try {
      const actorId = 'zero-step-worker';
      await k.client.upsertActor({ id: actorId, kind: 'worker', name: actorId, status: 'idle' });
      await k.client.postInbox({
        targetActorId: actorId,
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'exercise release guard' },
      });

      const release = async (turnId: string): Promise<void> => {
        const acquired = await k.client.acquireTurn(actorId, turnId);
        assert.equal(acquired.ok, true, `expected ${turnId} to acquire, got ${JSON.stringify(acquired)}`);
        if (!acquired.ok) return;
        const released = await k.client.releaseTurn(actorId, turnId, acquired.leaseEpoch);
        assert.equal(released.released, true);
      };
      await release('zero-step-1');
      await release('zero-step-2');

      const blocked500 = await k.client.acquireTurn(actorId, 'zero-step-3');
      assert.equal(blocked500.ok, false);
      if (!blocked500.ok) {
        assert.equal(blocked500.reason, 'actor_quarantined');
        assert.equal(blocked500.quarantineReason, 'zero_step_release');
        assert.ok((blocked500.retryAfterMs ?? 0) > 0 && (blocked500.retryAfterMs ?? 0) <= 500);
      }

      await new Promise((resolve) => setTimeout(resolve, 520));
      await release('zero-step-3');
      const blocked2s = await k.client.acquireTurn(actorId, 'zero-step-4');
      assert.equal(blocked2s.ok, false);
      if (!blocked2s.ok) {
        assert.equal(blocked2s.reason, 'actor_quarantined');
        assert.ok((blocked2s.retryAfterMs ?? 0) > 1_000 && (blocked2s.retryAfterMs ?? 0) <= 2_000);
      }

      await k.client.request({ op: 'actor.resume', actorId });
      const resumed = await k.client.acquireTurn(actorId, 'zero-step-4');
      assert.equal(resumed.ok, true, `actor.resume must clear the release guard: ${JSON.stringify(resumed)}`);
      if (resumed.ok) {
        const released = await k.client.releaseTurn(actorId, 'zero-step-4', resumed.leaseEpoch);
        assert.equal(released.released, true);
      }
    } finally {
      await k.cleanup();
    }
  });
});

describe('dynamic runtime selector policy opt-in gate', () => {
  it('requires explicit opt-in before executing any runtime policy module code', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-policy-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const modulePath = path.join(dir, 'policy.mjs');
    const marker = path.join(dir, 'loaded');
    fs.writeFileSync(
      modulePath,
      `
    import { writeFileSync } from 'node:fs';
    writeFileSync(new URL('./loaded', import.meta.url), 'yes');
    export default { name: 'custom', select() {} };
  `,
    );

    const env = { LEAF_RUNTIME_POLICY_MODULE: modulePath };
    const alerts: RuntimeRegistryAlert[] = [];
    const fallback = await loadRuntimeSelectorPolicy(env, { onAlert: (alert) => alerts.push(alert) });
    assert.equal(fallback.name, 'default');
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].code, 'policy_module_disabled');
    assert.match(alerts[0].message, /LEAF_ALLOW_DYNAMIC_RUNTIME_POLICY=1/);
    assert.ok(!alerts[0].message.includes(modulePath));
    for (const value of ['0', 'true']) {
      await assert.rejects(
        loadRuntimeSelectorPolicy(
          {
            LEAF_RUNTIME_POLICY_MODULE: pathToFileURL(modulePath).href,
            LEAF_ALLOW_DYNAMIC_RUNTIME_POLICY: value,
          },
          { throwOnError: true },
        ),
        { code: 'policy_module_disabled' },
      );
    }
    assert.equal(fs.existsSync(marker), false);

    const allowed = { ...env, LEAF_ALLOW_DYNAMIC_RUNTIME_POLICY: '1' };
    const override = await loadRuntimeSelectorPolicy(allowed, { policyOverride: { selector: 'sticky-hrw' } });
    assert.equal(override.name, 'sticky-hrw');
    assert.equal(fs.existsSync(marker), false);
    const custom = await loadRuntimeSelectorPolicy(allowed, { throwOnError: true });
    assert.equal(custom.name, 'custom');
    assert.equal(fs.readFileSync(marker, 'utf8'), 'yes');
  });
});

describe('canonical delegate engine alias normalization and pool cooldown preflight', () => {
  for (const [engine, provider, model] of [
    ['codex-exec', 'codex', 'gpt-5'],
    ['codex-exec-oneshot', 'codex', undefined],
    ['Claude-Stream-JSON', 'claude', 'vendor/Model-A'],
    ['claude-oneshot', 'claude', undefined],
    ['kimi-oneshot', 'kimi', 'kimi-k2'],
    ['codex', 'codex', 'gpt-5'],
    ['test-cli', 'test-cli', 'custom/model'],
    ['claude-proxy', 'claude-proxy', 'custom/model'],
  ] as const) {
    it(`routes delegate:${engine} through ${provider} without changing the model`, async (t) => {
      const config = await seedDelegateTurn(t, `delegate:${engine}${model ? '/' + model : ''}`);
      const requests: DelegateExecutionRequest[] = [];
      const result = await runTurnLoop({
        ...config,
        delegateExecutor: {
          async runDelegate(req) {
            requests.push(req);
            return { exitCode: 0, text: 'done' };
          },
        },
      });
      assert.equal(result.status, 'completed', result.reason);
      assert.equal(requests.length, 1);
      const req = requests[0]!;
      assert.equal(req.provider, provider);
      assert.equal(req.engine, `delegate:${provider}`);
      assert.equal(req.model, model);
      if (engine !== provider) assert.equal(resolveDelegateSpec(req.provider, config.env).provider, provider);
    });
  }

  it('checks the canonical delegate plan and respects the pool cooldown before launch', async (t) => {
    const config = await seedDelegateTurn(t, 'delegate:codex-exec/gpt-5');
    const runtimeRegistry = new RuntimeRegistry({
      profiles: [
        {
          id: 'slot',
          agentType: 'codex',
          enabled: true,
          seedHomeDir: config.env.HOME!,
          maxConcurrency: 1,
          weight: 1,
        },
      ],
    });
    runtimeRegistry.recordRateLimit429('slot', { retryAfterMs: 60_000 });
    const plans: string[] = [];
    let launches = 0;
    const result = await runFixtureTurn({
      ...config,
      runtimeRegistry,
      delegateExecutor: {
        async resolveDelegatePlan({ provider, model }) {
          plans.push(provider);
          return { provider, effectiveModel: model ?? null, usesCustomArgsTemplate: false };
        },
        async runDelegate() {
          launches++;
          return { exitCode: 0, text: 'done' };
        },
      },
    });
    assert.deepEqual(plans, ['codex']);
    assert.equal(launches, 0);
    assert.equal(result.reason, 'delegate_rate_limited_429:codex');
  });
});
