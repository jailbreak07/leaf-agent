import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { assertProtocolHygiene } from '../../node/src/index.ts';
import {
  BoundaryClient,
  CO_DUTY_FAILOVER_RETRY_AFTER_MS,
  COOLDOWN_LADDER_MS,
  DefaultFirstEnabledPolicy,
  LiveEventPublisher,
  MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
  MIN_RUNTIME_VENDOR_RETRY_AFTER_MS,
  ReadOnlyLocalStore,
  RuntimeRegistry,
  ScheduleWindowRotationPolicy,
  StickyWeightedRendezvousPolicy,
  computeDailyTriangularJitterMinutes,
  findPriorAgySession,
  findPriorDelegateSession,
  isSensitiveHostDaemonEnvKey,
  loadRuntimeSelectorPolicy,
  parseAllLocalRuntimes,
  parseShiftScheduleConfig,
  profilesFromParsedLocalRuntimes,
  resolveLocalRuntimeEnv,
  runAgyCliTurn,
  runDelegateTurn,
  uniform01Sha256,
  type AgyCliExecRequest,
  type DelegateExecutionRequest,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type RuntimeSelectorPolicy,
  type ShiftScheduleConfig,
} from '../src/index.ts';
import { makeTmpDir } from './helpers/tmp.ts';
import { cstMs } from './helpers/async.ts';

function makeFourProfiles(rootDir: string): RuntimeProfile[] {
  const specs = [
    { id: 'rt-a', port: 18101, cap: 4 },
    { id: 'rt-b', port: 18102, cap: 5 },
    { id: 'rt-c', port: 18103, cap: 5 },
    { id: 'rt-d', port: 18104, cap: 5 },
  ];
  return specs.map((s) => {
    const seed = path.join(rootDir, `seed-${s.id}`);
    fs.mkdirSync(path.join(seed, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.gemini', 'settings.json'), JSON.stringify({ runtime: s.id }));
    return {
      id: s.id,
      agentType: 'agy',
      enabled: true,
      seedHomeDir: seed,
      upstreamProxyUrl: `http://127.0.0.1:${s.port}`,
      maxConcurrency: s.cap,
      weight: 1,
    };
  });
}

function makeSymmetricSchedule(maxJitterMinutes = 0): ShiftScheduleConfig {
  return {
    version: 1,
    timezone: 'Asia/Shanghai',
    jitterSeed: 'test-seed-v1',
    maxJitterMinutes,
    hostMaxConcurrency: 10,
    shifts: [
      { runtimeId: 'rt-a', activeStart: '02:00', drainStart: '12:30', shiftEnd: '13:30', maxConcurrency: 4 },
      { runtimeId: 'rt-b', activeStart: '08:00', drainStart: '18:30', shiftEnd: '19:30', maxConcurrency: 5 },
      { runtimeId: 'rt-c', activeStart: '14:00', drainStart: '00:30', shiftEnd: '01:30', maxConcurrency: 5 },
      { runtimeId: 'rt-d', activeStart: '20:00', drainStart: '06:30', shiftEnd: '07:30', maxConcurrency: 5 },
    ],
  };
}

function snapshotDirHashes(dir: string): Map<string, { sha256: string; mtimeMs: number }> {
  const out = new Map<string, { sha256: string; mtimeMs: number }>();
  const walk = (cur: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      const rel = path.relative(dir, full);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const st = fs.statSync(full);
        const sha256 = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        out.set(rel, { sha256, mtimeMs: st.mtimeMs });
      }
    }
  };
  walk(dir);
  return out;
}

describe('RuntimeRegistry: OSS multi-runtime isolation, sticky handover, 429/403 & fail-safe guards', () => {
  it('enforces protocol hygiene (assertProtocolHygiene) and exact RuntimeCapability shape across all states', () => {
    const tmpDir = makeTmpDir('leaf-rt-hygiene-');
    try {
      const profiles = makeFourProfiles(tmpDir);
      let now = cstMs('2026-12-12T10:00:00');
      const policy = new ScheduleWindowRotationPolicy(makeSymmetricSchedule(0));
      const registry = new RuntimeRegistry({ profiles, policy, dataDir: tmpDir, now: () => now });

      const capsHealthy = registry.getAggregateCapabilities(now);
      assertProtocolHygiene(capsHealthy, 'capabilities');
      assert.equal(capsHealthy.length, 1);
      assert.deepEqual(Object.keys(capsHealthy[0]!).sort(), ['agentType', 'availableConcurrency', 'health', 'maxConcurrency']);
      assert.equal(capsHealthy[0]!.agentType, 'agy');
      assert.equal(capsHealthy[0]!.maxConcurrency, 9); // rt-a (4) + rt-b (5) active at 10:00 CST
      assert.equal(capsHealthy[0]!.availableConcurrency, 9);
      assert.equal(capsHealthy[0]!.health, 'healthy');

      // Acquire a lease -> availableConcurrency decrements cleanly
      const acq = registry.acquire({
        agentType: 'agy', actorId: 'proj-1', actorKind: 'root',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
      });
      assert.equal(acq.ok, true);
      const capsInFlight = registry.getAggregateCapabilities(now);
      assertProtocolHygiene(capsInFlight, 'capabilities-inflight');
      assert.equal(capsInFlight[0]!.availableConcurrency, 8);
      if (acq.ok) acq.lease.release();

      // Cooldown one active runtime -> degraded, still protocol-clean
      registry.recordRateLimit429('rt-a', { nowMs: now });
      const capsDegraded = registry.getAggregateCapabilities(now);
      assertProtocolHygiene(capsDegraded, 'capabilities-degraded');
      assert.equal(capsDegraded[0]!.health, 'degraded');
      assert.equal(capsDegraded[0]!.maxConcurrency, 5);

      // Redacted telemetry never exposes proxy URLs or seedHomeDir paths
      const telemetryJson = JSON.stringify(registry.getRedactedTelemetry(now));
      assert.doesNotMatch(telemetryJson, /1810[1-4]/);
      assert.doesNotMatch(telemetryJson, /seed-rt-/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves 100% single-runtime backwards compatibility and skips collision check for single-runtime', () => {
    const env: NodeJS.ProcessEnv = {
      LEAF_DELEGATE_AGY_SEED_HOME: '/seed/single',
      LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL: 'http://127.0.0.1:18555',
    };
    const single = resolveLocalRuntimeEnv('agy', env);
    const all = parseAllLocalRuntimes('agy', env);
    assert.equal(all.length, 1);
    assert.equal(all[0]!.id, single!.id);
    assert.equal(all[0]!.seedHomeDir, single!.seedHomeDir);
    assert.equal(all[0]!.upstreamProxyUrl, single!.upstreamProxyUrl);

    // Single runtime without proxy is allowed (skips multi-runtime collision check)
    const singleNoProxy = parseAllLocalRuntimes('agy', { LEAF_DELEGATE_AGY_SEED_HOME: '/seed/only' });
    assert.equal(singleNoProxy.length, 1);
    const registry = new RuntimeRegistry({
      profiles: profilesFromParsedLocalRuntimes(singleNoProxy),
      policy: new DefaultFirstEnabledPolicy(),
    });
    const acq = registry.acquire({
      agentType: 'agy', actorId: 'a1', priorRuntimeId: null, priorSessionId: null,
      priorLastTurnAtMs: null, priorCompacted: false, nowMs: Date.now(),
    });
    assert.equal(acq.ok, true);
    if (acq.ok) {
      assert.equal(acq.lease.runtime.id, 'agy:default');
      assert.equal(acq.lease.reason, 'default_first_enabled');
      acq.lease.release();
    }
  });

  it('enforces hard anti-ban startup collision rejection (duplicate seedHomeDir, symlink alias, duplicate/missing proxy) without leaking credentials', () => {
    const tmpDir = makeTmpDir('leaf-rt-collision-');
    try {
      const seed1 = path.join(tmpDir, 'seed-1');
      const seed2 = path.join(tmpDir, 'seed-2');
      const seed1Link = path.join(tmpDir, 'seed-1-link');
      fs.mkdirSync(seed1, { recursive: true });
      fs.mkdirSync(seed2, { recursive: true });
      fs.symlinkSync(seed1, seed1Link);

      // 1) Duplicate normalized seedHomeDir via symlink alias -> fail-closed
      assert.throws(
        () =>
          parseAllLocalRuntimes('agy', {
            LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
              { id: 'rt-1', seedHomeDir: seed1, upstreamProxyUrl: 'http://127.0.0.1:18201' },
              { id: 'rt-2', seedHomeDir: seed1Link, upstreamProxyUrl: 'http://127.0.0.1:18202' },
            ]),
          }),
        /share the same normalized seedHomeDir/,
      );

      // 2) Duplicate normalized upstreamProxyUrl (default port / case normalization) -> fail-closed, no password leak
      let proxyErr = '';
      try {
        parseAllLocalRuntimes('agy', {
          LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
            { id: 'rt-1', seedHomeDir: seed1, upstreamProxyUrl: 'http://user:SUPER_SECRET_PW@PROXY.LOCAL:80/' },
            { id: 'rt-2', seedHomeDir: seed2, upstreamProxyUrl: 'http://user:OTHER_SECRET@proxy.local' },
          ]),
        });
      } catch (err) {
        proxyErr = err instanceof Error ? err.message : String(err);
      }
      assert.match(proxyErr, /share the same normalized upstreamProxyUrl/);
      assert.doesNotMatch(proxyErr, /SUPER_SECRET_PW|OTHER_SECRET/);

      // 3) Two enabled AGY runtimes both omitting upstreamProxyUrl (shared direct egress) -> fail-closed
      assert.throws(
        () =>
          parseAllLocalRuntimes('agy', {
            LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
              { id: 'rt-1', seedHomeDir: seed1 },
              { id: 'rt-2', seedHomeDir: seed2 },
            ]),
          }),
        /shared direct egress/,
      );

      // 4) Disabled duplicate slot does NOT block valid enabled runtimes
      const validWithDisabled = parseAllLocalRuntimes('agy', {
        LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
          { id: 'rt-1', seedHomeDir: seed1, upstreamProxyUrl: 'http://127.0.0.1:18201' },
          { id: 'rt-2', seedHomeDir: seed2, upstreamProxyUrl: 'http://127.0.0.1:18202' },
          { id: 'rt-off', enabled: false, seedHomeDir: seed1, upstreamProxyUrl: 'http://127.0.0.1:18201' },
        ]),
      });
      assert.equal(validWithDisabled.length, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('implements all 4 branches of sticky prompt-cache handover + final-15m coordinator compact hint', () => {
    const tmpDir = makeTmpDir('leaf-rt-sticky-');
    try {
      const profiles = makeFourProfiles(tmpDir);
      // At 12:45 CST: rt-a is DRAINING (12:30-13:30), rt-b is ACTIVE (08:00-18:30), rt-c/rt-d RESTING
      const tDrain = cstMs('2026-12-12T12:45:00');
      const policy = new ScheduleWindowRotationPolicy(makeSymmetricSchedule(0));
      const registry = new RuntimeRegistry({ profiles, policy, now: () => tDrain });

      // Branch 1: Fresh actor MUST go to ACTIVE (rt-b), NEVER to DRAINING (rt-a)
      const b1 = registry.acquire({
        agentType: 'agy', actorId: 'new-worker-1', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: tDrain,
      });
      assert.equal(b1.ok, true);
      if (b1.ok) {
        assert.equal(b1.lease.runtime.id, 'rt-b');
        assert.equal(b1.lease.reason, 'fresh_assign');
        b1.lease.release();
      }

      // Branch 2: Prior on ACTIVE (rt-b) stays sticky
      const b2 = registry.acquire({
        agentType: 'agy', actorId: 'proj-on-b', actorKind: 'root',
        priorRuntimeId: 'rt-b', priorSessionId: 's-b', priorLastTurnAtMs: tDrain - 60_000, priorCompacted: false, nowMs: tDrain,
      });
      assert.equal(b2.ok, true);
      if (b2.ok) {
        assert.equal(b2.lease.runtime.id, 'rt-b');
        assert.equal(b2.lease.reason, 'sticky_hit');
        assert.equal(b2.lease.switchedRuntime, false);
        b2.lease.release();
      }

      // Branch 4(i): Prior on DRAINING (rt-a) after compact boundary -> immediate 0-waste migration to rt-b
      const b4i = registry.acquire({
        agentType: 'agy', actorId: 'proj-compacted', actorKind: 'root',
        priorRuntimeId: 'rt-a', priorSessionId: null, priorLastTurnAtMs: tDrain - 60_000, priorCompacted: true, nowMs: tDrain,
      });
      assert.equal(b4i.ok, true);
      if (b4i.ok) {
        assert.equal(b4i.lease.runtime.id, 'rt-b');
        assert.equal(b4i.lease.reason, 'handover_compact');
        assert.equal(b4i.lease.switchedRuntime, true);
        b4i.lease.release();
      }

      // Branch 4(ii): Prior on DRAINING (rt-a) with idle gap >= idleCacheTtlMs (coord: 30m, worker: 15m, ephemeral: 0m)
      const b4iiCoord = registry.acquire({
        agentType: 'agy', actorId: 'proj-idle', actorKind: 'root',
        priorRuntimeId: 'rt-a', priorSessionId: 's-a', priorLastTurnAtMs: tDrain - 31 * 60_000, priorCompacted: false, nowMs: tDrain,
      });
      assert.equal(b4iiCoord.ok, true);
      if (b4iiCoord.ok) {
        assert.equal(b4iiCoord.lease.runtime.id, 'rt-b');
        assert.equal(b4iiCoord.lease.reason, 'handover_idle_expired');
        b4iiCoord.lease.release();
      }

      const b4iiEph = registry.acquire({
        agentType: 'agy', actorId: 'dream-1', actorKind: 'worker',
        priorRuntimeId: 'rt-a', priorSessionId: 's-eph', priorLastTurnAtMs: tDrain - 1_000, priorCompacted: false, nowMs: tDrain,
      });
      assert.equal(b4iiEph.ok, true);
      if (b4iiEph.ok) {
        assert.equal(b4iiEph.lease.runtime.id, 'rt-b');
        assert.equal(b4iiEph.lease.reason, 'handover_idle_expired');
        b4iiEph.lease.release();
      }

      // Branch 4(iv): Warm coordinator on DRAINING (rt-a) at 12:45 CST (1h15m before hard deadline 14:00) -> sticky, no compact hint yet
      const b4ivEarly = registry.acquire({
        agentType: 'agy', actorId: 'proj-warm', actorKind: 'root',
        priorRuntimeId: 'rt-a', priorSessionId: 's-warm', priorLastTurnAtMs: tDrain - 5 * 60_000, priorCompacted: false, nowMs: tDrain,
      });
      assert.equal(b4ivEarly.ok, true);
      if (b4ivEarly.ok) {
        assert.equal(b4ivEarly.lease.runtime.id, 'rt-a');
        assert.equal(b4ivEarly.lease.reason, 'sticky_drain_grace');
        assert.equal(b4ivEarly.lease.suggestCompactHint, false);
        b4ivEarly.lease.release();
      }

      // Branch 4(iv) final 15m before coordinator hard deadline (13:30 + 30m = 14:00 -> at 13:50 CST) -> sticky + suggestCompactHint=true
      const tFinal15 = cstMs('2026-12-12T13:50:00');
      const b4ivHint = registry.acquire({
        agentType: 'agy', actorId: 'proj-warm', actorKind: 'root',
        priorRuntimeId: 'rt-a', priorSessionId: 's-warm', priorLastTurnAtMs: tFinal15 - 2 * 60_000, priorCompacted: false, nowMs: tFinal15,
      });
      assert.equal(b4ivHint.ok, true);
      if (b4ivHint.ok) {
        assert.equal(b4ivHint.lease.runtime.id, 'rt-a');
        assert.equal(b4ivHint.lease.reason, 'sticky_drain_grace');
        assert.equal(b4ivHint.lease.suggestCompactHint, true);
        b4ivHint.lease.release();
      }

      // Branch 4(iii): Persistent worker at 13:31 CST (past shiftEnd 13:30) -> force handover_hard_deadline;
      // Coordinator at 14:01 CST (past shiftEnd + 30m = 14:00) -> force handover_hard_deadline
      const tWorkerPast = cstMs('2026-12-12T13:31:00');
      const b4iiiWorker = registry.acquire({
        agentType: 'agy', actorId: 'w-persist', actorKind: 'worker',
        priorRuntimeId: 'rt-a', priorSessionId: 's-wp', priorLastTurnAtMs: tWorkerPast - 60_000, priorCompacted: false, nowMs: tWorkerPast,
      });
      assert.equal(b4iiiWorker.ok, true);
      if (b4iiiWorker.ok) {
        assert.equal(b4iiiWorker.lease.runtime.id, 'rt-b');
        assert.equal(b4iiiWorker.lease.reason, 'handover_hard_deadline');
        b4iiiWorker.lease.release();
      }

      const tCoordPast = cstMs('2026-12-12T14:01:00');
      const b4iiiCoord = registry.acquire({
        agentType: 'agy', actorId: 'proj-warm', actorKind: 'root',
        priorRuntimeId: 'rt-a', priorSessionId: 's-warm', priorLastTurnAtMs: tCoordPast - 60_000, priorCompacted: false, nowMs: tCoordPast,
      });
      assert.equal(b4iiiCoord.ok, true);
      if (b4iiiCoord.ok) {
        assert.notEqual(b4iiiCoord.lease.runtime.id, 'rt-a');
        assert.equal(b4iiiCoord.lease.reason, 'handover_hard_deadline');
        b4iiiCoord.lease.release();
      }

      // Branch 3: Prior in 429 cooldown -> immediate reactive failover
      const tBothActive = cstMs('2026-12-12T10:00:00');
      registry.recordRateLimit429('rt-a', { nowMs: tBothActive });
      const b3 = registry.acquire({
        agentType: 'agy', actorId: 'proj-on-a', actorKind: 'root',
        priorRuntimeId: 'rt-a', priorSessionId: 's-a', priorLastTurnAtMs: tBothActive - 30_000, priorCompacted: false, nowMs: tBothActive,
      });
      assert.equal(b3.ok, true);
      if (b3.ok) {
        assert.equal(b3.lease.runtime.id, 'rt-b');
        assert.equal(b3.lease.reason, 'failover_cooldown');
        assert.equal(b3.lease.switchedRuntime, true);
        b3.lease.release();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('balances bursty fresh actors via Weighted Bounded-Load HRW with zero migration when {A} -> {A, B}', () => {
    const tmpDir = makeTmpDir('leaf-rt-hrw-');
    try {
      const profiles = makeFourProfiles(tmpDir).slice(0, 2);
      profiles[0] = { ...profiles[0]!, maxConcurrency: 5, weight: 1 };
      profiles[1] = { ...profiles[1]!, maxConcurrency: 5, weight: 1 };

      const registry = new RuntimeRegistry({
        profiles,
        policy: new StickyWeightedRendezvousPolicy(),
      });

      // Acquire 8 concurrent fresh actors -> bounded-load HRW distributes across both runtimes
      const leases = [];
      const counts = new Map<string, number>();
      for (let i = 0; i < 8; i += 1) {
        const res = registry.acquire({
          agentType: 'agy', actorId: `burst-worker-${i}`, actorKind: 'worker',
          priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: 1_000_000,
        });
        assert.equal(res.ok, true);
        if (res.ok) {
          leases.push(res.lease);
          counts.set(res.lease.runtime.id, (counts.get(res.lease.runtime.id) ?? 0) + 1);
        }
      }
      assert.ok((counts.get('rt-a') ?? 0) >= 3, `expected balanced split on rt-a, got ${counts.get('rt-a')}`);
      assert.ok((counts.get('rt-b') ?? 0) >= 3, `expected balanced split on rt-b, got ${counts.get('rt-b')}`);
      for (const l of leases) l.release();

      // {A} -> {A, B} expansion causes ZERO migration for warm sticky actors already on A
      const shiftPolicy = new ScheduleWindowRotationPolicy(makeSymmetricSchedule(0));
      const shiftReg = new RuntimeRegistry({ profiles: makeFourProfiles(tmpDir), policy: shiftPolicy });
      const tOnlyA = cstMs('2026-12-12T07:00:00'); // only rt-a ACTIVE (rt-d draining)
      const tBothAB = cstMs('2026-12-12T08:30:00'); // rt-a + rt-b ACTIVE
      for (let i = 0; i < 4; i += 1) {
        const first = shiftReg.acquire({
          agentType: 'agy', actorId: `steady-${i}`, actorKind: 'root',
          priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: tOnlyA,
        });
        assert.equal(first.ok, true);
        if (first.ok) {
          assert.equal(first.lease.runtime.id, 'rt-a');
          first.lease.release();
        }
        const second = shiftReg.acquire({
          agentType: 'agy', actorId: `steady-${i}`, actorKind: 'root',
          priorRuntimeId: 'rt-a', priorSessionId: `s-${i}`, priorLastTurnAtMs: tBothAB - 60_000, priorCompacted: false, nowMs: tBothAB,
        });
        assert.equal(second.ok, true);
        if (second.ok) {
          assert.equal(second.lease.runtime.id, 'rt-a');
          assert.equal(second.lease.reason, 'sticky_hit');
          assert.equal(second.lease.switchedRuntime, false);
          second.lease.release();
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles 429 cooldown ladder/clamping, co-duty 1s failover, and <=90s wait vs >90s emergency standby', () => {
    const tmpDir = makeTmpDir('leaf-rt-429-');
    try {
      const profiles = makeFourProfiles(tmpDir);
      const alerts: RuntimeRegistryAlert[] = [];
      let now = cstMs('2026-12-12T10:00:00'); // rt-a & rt-b ACTIVE; rt-c & rt-d RESTING
      const policy = new ScheduleWindowRotationPolicy(makeSymmetricSchedule(0));
      const registry = new RuntimeRegistry({ profiles, policy, now: () => now, onAlert: (a) => alerts.push(a) });

      // 1) Vendor retryAfter clamped to [30s, 4h] + healthy co-duty yields retryAfterMs = 1000
      const rlLow = registry.recordRateLimit429('rt-a', { retryAfterMs: 5_000, nowMs: now });
      assert.equal(rlLow.cooldownMs, MIN_RUNTIME_VENDOR_RETRY_AFTER_MS);
      assert.equal(rlLow.hasHealthyCoDuty, true);
      assert.equal(rlLow.retryAfterMs, CO_DUTY_FAILOVER_RETRY_AFTER_MS);

      const rlHigh = registry.recordRateLimit429('rt-a', { retryAfterMs: 10 * 3600_000, nowMs: now });
      assert.equal(rlHigh.cooldownMs, MAX_RUNTIME_VENDOR_RETRY_AFTER_MS);

      // Reset rt-a and verify exponential ladder [2m, 5m, 15m, 30m, 60m]
      now += 1;
      registry.recordSuccess('rt-a', now, now);
      for (let i = 0; i < COOLDOWN_LADDER_MS.length; i += 1) {
        const step = registry.recordRateLimit429('rt-a', { nowMs: now });
        assert.equal(step.cooldownMs, COOLDOWN_LADDER_MS[i]);
      }

      // 2) Both on-duty runtimes in cooldown <= 90s -> MUST wait, MUST NOT wake sleeping accounts
      now += 1;
      registry.recordSuccess('rt-a', now, now);
      registry.recordRateLimit429('rt-a', { retryAfterMs: 60_000, nowMs: now });
      const rlBothShort = registry.recordRateLimit429('rt-b', { retryAfterMs: 45_000, nowMs: now });
      assert.equal(rlBothShort.hasHealthyCoDuty, false);
      assert.equal(rlBothShort.emergencyStandbyEligible, false);
      assert.equal(rlBothShort.retryAfterMs, 45_000);
      const waitAcq = registry.acquire({
        agentType: 'agy', actorId: 'w-wait', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
      });
      assert.equal(waitAcq.ok, false);
      if (!waitAcq.ok) {
        assert.equal(waitAcq.reason, 'all_cooldown');
        assert.equal(waitAcq.minCooldownRemainingMs, 45_000);
      }
      assert.equal(policy.getEmergencyStandbyState(now), null);

      // 3) Both on-duty runtimes in cooldown > 90s -> wake single MOST-RESTED off-duty runtime (at 10:00 CST: rt-c ended 01:30 = 8.5h rest vs rt-d ended 07:30 = 2.5h rest -> MUST pick rt-c!)
      registry.recordRateLimit429('rt-a', { retryAfterMs: 300_000, nowMs: now });
      const rlBothLong = registry.recordRateLimit429('rt-b', { retryAfterMs: 300_000, nowMs: now });
      assert.equal(rlBothLong.emergencyStandbyEligible, true);
      assert.equal(rlBothLong.retryAfterMs, CO_DUTY_FAILOVER_RETRY_AFTER_MS);

      const sbLeases = [];
      for (let i = 0; i < 4; i += 1) {
        const res = registry.acquire({
          agentType: 'agy', actorId: `em-${i}`, actorKind: 'worker',
          priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
        });
        if (i < 3) {
          assert.equal(res.ok, true);
          if (res.ok) {
            assert.equal(res.lease.runtime.id, 'rt-c', 'must wake single most-rested runtime rt-c');
            assert.equal(res.lease.emergencyStandby, true);
            sbLeases.push(res.lease);
          }
        } else {
          // Capped at emergencyStandbyMaxConcurrency = 3
          assert.equal(res.ok, false);
          if (!res.ok) assert.equal(res.reason, 'all_at_capacity');
        }
      }
      for (const l of sbLeases) l.release();
      // 15m-deduped alert: only 1 alert emitted across repeated emergency standby acquisitions
      assert.equal(alerts.filter((a) => a.code === 'emergency_standby_activated').length, 1);

      // On-duty recovery -> auto-releases emergency standby immediately
      now += 305_000;
      const recovered = registry.acquire({
        agentType: 'agy', actorId: 'after-recovery', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
      });
      assert.equal(recovered.ok, true);
      if (recovered.ok) {
        assert.ok(recovered.lease.runtime.id === 'rt-a' || recovered.lease.runtime.id === 'rt-b');
        assert.equal(recovered.lease.emergencyStandby, false);
        recovered.lease.release();
      }
      assert.equal(policy.getEmergencyStandbyState(now), null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces runtimeSwitch => resumeSessionId === null, per-runtime 403 isolation, <sys kind="shift_rotation">, and read-only seedHomeDir immutability end-to-end', async () => {
    const tmpDir = makeTmpDir('leaf-rt-e2e-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const profiles = makeFourProfiles(tmpDir).slice(0, 2);
    const seedBeforeA = snapshotDirHashes(profiles[0]!.seedHomeDir);
    const seedBeforeB = snapshotDirHashes(profiles[1]!.seedHomeDir);

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-switch', kind: 'root', name: 'ProjSwitch', status: 'idle', model: 'gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3612', num: 3612, title: 'Runtime registry delegate test', status: 'doing', projectId: 'proj-switch' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-switch', kind: 'worker', name: 'WSwitch', parentId: 'proj-switch', status: 'idle', model: 'delegate:agy', workDir: tmpDir, issueId: 'I3612' },
      });

      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
      });

      // Turn 1 (native): runs on rt-a, establishes agySessionId = 'sess-rt-a-1'
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-switch', senderId: 'user', kind: 'user', payload: { text: 'turn 1 on rt-a' } },
      });
      const nativeCalls: AgyCliExecRequest[] = [];
      const acqNat1 = await client.acquireTurn('proj-switch', 't-nat-1');
      assert.equal(acqNat1.ok, true, JSON.stringify(acqNat1));
      const r1 = await runAgyCliTurn({
        actor: store.actors.get('proj-switch')!,
        peekedInbox: store.inbox.peek('proj-switch'),
        store, client, tracesDir, sessionId: 's-nat-1', turnId: 't-nat-1',
        leaseEpoch: acqNat1.leaseEpoch,
        reserveCents: 10, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'proj-switch', 't-nat-1'),
        runtimeRegistry: registry,
        executor: async (req) => {
          nativeCalls.push(req);
          req.onEvent({ type: 'session', sessionId: 'sess-rt-a-1' });
          req.onEvent({ type: 'result', text: 'done on rt-a', sessionId: 'sess-rt-a-1' });
          return { exitCode: 0, stderr: '', durationMs: 5 };
        },
        env: {},
      });
      await client.releaseTurn('proj-switch', 't-nat-1', acqNat1.leaseEpoch);
      assert.equal(r1.status, 'completed');
      assert.equal(nativeCalls[0]!.env.HTTPS_PROXY, 'http://127.0.0.1:18101');
      assert.ok(nativeCalls[0]!.env.HOME?.includes(path.join('agy-homes', 'rt-a', 'proj-switch')));

      // Turn 2 (native): rt-a hits 429 -> returns retryAfterMs=1000 & preserves inbox; Turn 3 switches to rt-b with --resume strictly cleared!
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-switch', senderId: 'user', kind: 'user', payload: { text: 'turn 2 triggers 429 then switches' } },
      });
      const acqNat2 = await client.acquireTurn('proj-switch', 't-nat-2');
      assert.equal(acqNat2.ok, true, JSON.stringify(acqNat2));
      const r2 = await runAgyCliTurn({
        actor: store.actors.get('proj-switch')!,
        peekedInbox: store.inbox.peek('proj-switch'),
        store, client, tracesDir, sessionId: 's-nat-2', turnId: 't-nat-2',
        leaseEpoch: acqNat2.leaseEpoch,
        reserveCents: 10, committedSeq: r1.committedSeq, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'proj-switch', 't-nat-2'),
        runtimeRegistry: registry,
        executor: async (req) => {
          nativeCalls.push(req);
          return { exitCode: 1, stderr: 'HTTP 429 RESOURCE_EXHAUSTED', durationMs: 5 };
        },
        env: {},
      });
      await client.releaseTurn('proj-switch', 't-nat-2', acqNat2.leaseEpoch);
      assert.equal(r2.status, 'failed');
      assert.equal(r2.retryAfterMs, CO_DUTY_FAILOVER_RETRY_AFTER_MS);
      assert.equal(r2.drainedInboxSeqs.length, 0, 'inbox must stay preserved on 429');

      // Turn 3 (native): switches to rt-b! Assert --resume is ABSENT & <session-continuity-recovery> is present!
      // Clear actor backoff while keeping rt-a in cooldown.
      await kClient.request({ op: 'actor.resume', actorId: 'proj-switch' });
      const acqNat3 = await client.acquireTurn('proj-switch', 't-nat-3');
      assert.equal(acqNat3.ok, true, JSON.stringify(acqNat3));
      const r3 = await runAgyCliTurn({
        actor: store.actors.get('proj-switch')!,
        peekedInbox: store.inbox.peek('proj-switch'),
        store, client, tracesDir, sessionId: 's-nat-3', turnId: 't-nat-3',
        leaseEpoch: acqNat3.leaseEpoch,
        reserveCents: 10, committedSeq: r2.committedSeq, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'proj-switch', 't-nat-3'),
        runtimeRegistry: registry,
        executor: async (req) => {
          nativeCalls.push(req);
          req.onEvent({ type: 'session', sessionId: 'sess-rt-b-1' });
          req.onEvent({ type: 'result', text: 'switched cleanly to rt-b', sessionId: 'sess-rt-b-1' });
          return { exitCode: 0, stderr: '', durationMs: 5 };
        },
        env: {},
      });
      await client.releaseTurn('proj-switch', 't-nat-3', acqNat3.leaseEpoch);
      assert.equal(r3.status, 'completed');
      assert.equal(nativeCalls[2]!.env.HTTPS_PROXY, 'http://127.0.0.1:18102');
      assert.ok(nativeCalls[2]!.env.HOME?.includes(path.join('agy-homes', 'rt-b', 'proj-switch')));
      assert.equal(nativeCalls[2]!.args.includes('--resume'), false, 'runtimeSwitch MUST clear --resume sessionId to null');
      assert.match(nativeCalls[2]!.stdin ?? '', /<session-continuity-recovery>/);

      // Verify seedHomeDir read-only immutability (SHA-256 + mtime 100% unchanged)
      assert.deepEqual(snapshotDirHashes(profiles[0]!.seedHomeDir), seedBeforeA);
      assert.deepEqual(snapshotDirHashes(profiles[1]!.seedHomeDir), seedBeforeB);

      // Per-runtime 403 isolation: rt-a hits 403 while rt-b is healthy -> sentinel written, engine NOT halted!
      const restoreNow = Date.now();
      registry.recordSuccess('rt-a', restoreNow, restoreNow + 1, undefined, 'gemini'); // restore rt-a from gemini cooldown
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-switch', senderId: 'proj-switch', kind: 'delegate', refId: 'I3612', payload: { goal: 'delegate run 1' } },
      });
      const delReqs: DelegateExecutionRequest[] = [];
      const acqDel1 = await client.acquireTurn('w-switch', 't-del-1');
      assert.equal(acqDel1.ok, true, JSON.stringify(acqDel1));
      const d1 = await runDelegateTurn({
        actor: store.actors.get('w-switch')!,
        peekedInbox: store.inbox.peek('w-switch'),
        store, client, tracesDir, sessionId: 's-del-1', turnId: 't-del-1',
        leaseEpoch: acqDel1.leaseEpoch,
        reserveCents: 10, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        runtimeRegistry: registry,
        delegateExecutor: {
          async runDelegate(req) {
            delReqs.push(req);
            return {
              exitCode: 1,
              text: '',
              stderr: 'HTTP 403 account_fatal: account revoked',
              accountFatal: { reason: 'HTTP 403 account revoked', errorCode: 'ACCOUNT_REVOKED', httpStatus: 403 },
            };
          },
        },
        env: {},
      });
      await client.releaseTurn('w-switch', 't-del-1', acqDel1.leaseEpoch);
      assert.equal(d1.status, 'failed');
      assert.equal(delReqs[0]!.runtimeId, 'rt-a');
      assert.ok(fs.existsSync(path.join(tmpDir, 'locks', 'runtime-halted-rt-a.json')));
      const engineStatusAfterFirst403 = await kClient.request<{ state: string }>({ op: 'engine.status', engine: 'delegate:agy' });
      assert.notEqual(engineStatusAfterFirst403.state, 'halted_fatal', 'must NOT halt engine while rt-b remains operational');

      // Second delegate attempt runs cleanly on remaining healthy rt-b!
      await kClient.request({ op: 'actor.resume', actorId: 'w-switch' });
      const acqDel2 = await client.acquireTurn('w-switch', 't-del-2');
      assert.equal(acqDel2.ok, true, JSON.stringify(acqDel2));
      const d2 = await runDelegateTurn({
        actor: store.actors.get('w-switch')!,
        peekedInbox: store.inbox.peek('w-switch'),
        store, client, tracesDir, sessionId: 's-del-2', turnId: 't-del-2',
        leaseEpoch: acqDel2.leaseEpoch,
        reserveCents: 10, committedSeq: d1.committedSeq, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        runtimeRegistry: registry,
        delegateExecutor: {
          async runDelegate(req) {
            delReqs.push(req);
            return { exitCode: 0, text: 'succeeded on rt-b', externalSessionId: 'del-b-1' };
          },
        },
        env: {},
      });
      await client.releaseTurn('w-switch', 't-del-2', acqDel2.leaseEpoch);
      assert.equal(d2.status, 'completed');
      assert.equal(delReqs[1]!.runtimeId, 'rt-b');

      // Last remaining runtime (rt-b) hits 403 -> NOW client.haltEngine() MUST trip!
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-switch', senderId: 'proj-switch', kind: 'delegate', refId: 'I3612', payload: { goal: 'delegate run 3 last 403' } },
      });
      const acqDel3 = await client.acquireTurn('w-switch', 't-del-3');
      assert.equal(acqDel3.ok, true, JSON.stringify(acqDel3));
      const d3 = await runDelegateTurn({
        actor: store.actors.get('w-switch')!,
        peekedInbox: store.inbox.peek('w-switch'),
        store, client, tracesDir, sessionId: 's-del-3', turnId: 't-del-3',
        leaseEpoch: acqDel3.leaseEpoch,
        reserveCents: 10, committedSeq: d2.committedSeq, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        runtimeRegistry: registry,
        delegateExecutor: {
          async runDelegate(req) {
            delReqs.push(req);
            return {
              exitCode: 1,
              text: '',
              stderr: 'HTTP 403 account_fatal: account suspended',
              accountFatal: { reason: 'HTTP 403 account suspended', errorCode: 'ACCOUNT_SUSPENDED', httpStatus: 403 },
            };
          },
        },
        env: {},
      });
      await client.releaseTurn('w-switch', 't-del-3', acqDel3.leaseEpoch);
      assert.equal(d3.status, 'failed');
      assert.ok(fs.existsSync(path.join(tmpDir, 'locks', 'runtime-halted-rt-b.json')));
      const engineStatusAfterLast403 = await kClient.request<{ state: string }>({ op: 'engine.status', engine: 'delegate:agy' });
      assert.equal(engineStatusAfterLast403.state, 'halted_fatal', 'must halt engine when 0 non-halted runtimes remain');

      // Verify <sys kind="shift_rotation"> injection when suggestCompactHint === true
      const hintPolicy: RuntimeSelectorPolicy = {
        name: 'hint-test',
        select(snaps) {
          return { ok: true, runtime: snaps[0]!.profile, reason: 'sticky_drain_grace', switchedRuntime: false, suggestCompactHint: true };
        },
      };
      const hintDir = path.join(tmpDir, 'hint-seeds');
      fs.mkdirSync(hintDir, { recursive: true });
      const hintRegistry = new RuntimeRegistry({ profiles: makeFourProfiles(hintDir).slice(0, 1), policy: hintPolicy });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-switch', senderId: 'user', kind: 'user', payload: { text: 'hint check' } },
      });
      let capturedStdin = '';
      const acqHint = await client.acquireTurn('proj-switch', 't-nat-hint');
      assert.equal(acqHint.ok, true, JSON.stringify(acqHint));
      const rHint = await runAgyCliTurn({
        actor: store.actors.get('proj-switch')!,
        peekedInbox: store.inbox.peek('proj-switch'),
        store, client, tracesDir, sessionId: 's-nat-hint', turnId: 't-nat-hint',
        leaseEpoch: acqHint.leaseEpoch,
        reserveCents: 10, committedSeq: r3.committedSeq, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'proj-switch', 't-nat-hint'),
        runtimeRegistry: hintRegistry,
        executor: async (req) => {
          capturedStdin = req.stdin ?? '';
          req.onEvent({ type: 'result', text: 'hint received' });
          return { exitCode: 0, stderr: '', durationMs: 5 };
        },
        env: {},
      });
      await client.releaseTurn('proj-switch', 't-nat-hint', acqHint.leaseEpoch);
      assert.equal(rHint.status, 'completed');
      assert.match(capturedStdin, /<sys kind=\\"shift_rotation\\" ts=\\"\d{2}-\d{2} \d{2}:\d{2}Z\\">/);
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recovers fail-safe on corrupt runtime-state.json (keeping immutable 403 sentinels intact) and on broken policy/config', async () => {
    const tmpDir = makeTmpDir('leaf-rt-failsafe-');
    try {
      const profiles = makeFourProfiles(tmpDir).slice(0, 2);
      const alerts: RuntimeRegistryAlert[] = [];

      // Pre-create corrupt runtime-state.json AND an immutable 403 halt sentinel for rt-a
      fs.writeFileSync(path.join(tmpDir, 'runtime-state.json'), '{not-valid-json!!!');
      fs.mkdirSync(path.join(tmpDir, 'locks'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'locks', 'runtime-halted-rt-a.json'),
        JSON.stringify({ runtimeId: 'rt-a', agentType: 'agy', haltedAt: 1700000000000, reason: 'HTTP 403 revoked', errorCode: 'ACCOUNT_FATAL_403' }),
      );

      // Throwing custom policy must fail-safe fall back to DefaultFirstEnabledPolicy on healthy rt-b
      const brokenPolicy: RuntimeSelectorPolicy = {
        name: 'broken-policy',
        select() {
          throw new Error('simulated policy crash');
        },
      };

      const registry = new RuntimeRegistry({
        profiles,
        policy: brokenPolicy,
        dataDir: tmpDir,
        now: () => 1700000010000,
        onAlert: (a) => alerts.push(a),
      });

      // Corrupt file was renamed to runtime-state.json.corrupt.<ts>
      const files = fs.readdirSync(tmpDir);
      assert.ok(files.some((f) => f.startsWith('runtime-state.json.corrupt.')), 'corrupt state file must be quarantined');
      assert.ok(alerts.some((a) => a.code === 'runtime_state_corrupt' && a.level === 'critical'));

      // Immutable 403 sentinel for rt-a stayed enforced; throwing policy fell back to rt-b!
      const snaps = registry.getSnapshots('agy', 1700000010000);
      assert.equal(snaps.find((s) => s.profile.id === 'rt-a')?.state, 'halted_fatal');
      assert.equal(snaps.find((s) => s.profile.id === 'rt-b')?.state, 'active');

      const acq = registry.acquire({
        agentType: 'agy', actorId: 'survivor', actorKind: 'root',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: 1700000010000,
      });
      assert.equal(acq.ok, true);
      if (acq.ok) {
        assert.equal(acq.lease.runtime.id, 'rt-b');
        assert.equal(acq.lease.reason, 'fallback_default');
        acq.lease.release();
      }
      assert.ok(alerts.some((a) => a.code === 'policy_runtime_error' && a.level === 'critical'));

      // loadRuntimeSelectorPolicy fail-safe fallback on missing/bad schedule-window config
      const loaderAlerts: RuntimeRegistryAlert[] = [];
      const fallbackPolicy = await loadRuntimeSelectorPolicy(
        { LEAF_RUNTIME_POLICY: 'schedule-window', LEAF_RUNTIME_SHIFT_SCHEDULE_JSON: '{bad-json' },
        { onAlert: (a) => loaderAlerts.push(a) },
      );
      assert.equal(fallbackPolicy.name, 'default');
      assert.ok(loaderAlerts.some((a) => a.code === 'shift_schedule_load_error' && a.level === 'critical'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers admission & failover hardening: busy on all_at_capacity, 429 at hostInFlight=10, concurrent recordSuccess race, cross-process sentinel/state merge, standby TTL rotation & <=90s non-freeze, unscheduled typo alert', async () => {
    const tmpDir = makeTmpDir('leaf-rt-p0p1-');
    try {
      const profiles = makeFourProfiles(tmpDir);
      let now = cstMs('2026-12-12T10:00:00'); // rt-a (cap 4) & rt-b (cap 5) ACTIVE; rt-c & rt-d RESTING
      const alerts: RuntimeRegistryAlert[] = [];
      const policy = new ScheduleWindowRotationPolicy({
        ...makeSymmetricSchedule(0),
        shifts: [
          { runtimeId: 'rt-a', activeStart: '02:00', drainStart: '12:30', shiftEnd: '13:30', maxConcurrency: 5 },
          { runtimeId: 'rt-b', activeStart: '08:00', drainStart: '18:30', shiftEnd: '19:30', maxConcurrency: 5 },
          { runtimeId: 'rt-c', activeStart: '14:00', drainStart: '00:30', shiftEnd: '01:30', maxConcurrency: 5 },
          { runtimeId: 'rt-d', activeStart: '20:00', drainStart: '06:30', shiftEnd: '07:30', maxConcurrency: 5 },
        ],
      });
      const fullCapProfiles = profiles.map((p) => ({ ...p, maxConcurrency: 5 }));
      const registry = new RuntimeRegistry({ profiles: fullCapProfiles, policy, dataDir: tmpDir, now: () => now, onAlert: (a) => alerts.push(a) });

      // 1) Acquire 10 concurrent leases (hostInFlight=10); verify acquire() does NOT write runtime-state.json
      const leases = [];
      for (let i = 0; i < 10; i += 1) {
        const acq = registry.acquire({
          agentType: 'agy', actorId: `full-${i}`, actorKind: 'worker',
          priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
        });
        assert.equal(acq.ok, true);
        if (acq.ok) leases.push(acq.lease);
      }
      assert.equal(fs.existsSync(path.join(tmpDir, 'runtime-state.json')), false, 'acquire() must not persist runtime-state.json');

      // 2) recordRateLimit429 while hostInFlight=10 MUST still return retryAfterMs=1000 (capacity-neutral co-duty probe)
      const rlAtFullCap = registry.recordRateLimit429('rt-a', { nowMs: now });
      assert.equal(rlAtFullCap.hasHealthyCoDuty, true);
      assert.equal(rlAtFullCap.retryAfterMs, CO_DUTY_FAILOVER_RETRY_AFTER_MS);
      await registry.flushPersistedState();

      // 3) Concurrent recordSuccess race: lease acquired BEFORE the 429 MUST NOT wipe the newer 429!
      const olderLease = leases.find((l) => l.runtime.id === 'rt-a')!;
      const later429At = now + 5_000;
      registry.recordRateLimit429('rt-a', { retryAfterMs: 120_000, nowMs: later429At });
      registry.recordSuccess('rt-a', later429At + 1_000, olderLease.acquiredAt);
      const snapAfterStaleSuccess = registry.getSnapshots('agy', later429At + 1_000).find((s) => s.profile.id === 'rt-a')!;
      assert.equal(snapAfterStaleSuccess.state, 'cooldown', 'older lease completion must not wipe newer 429');
      assert.ok(snapAfterStaleSuccess.consecutive429s >= 2);
      // Newer lease acquired at/after 429 DOES clear it
      registry.recordSuccess('rt-a', later429At + 2_000, later429At + 1_000);
      assert.equal(registry.getSnapshots('agy', later429At + 2_000).find((s) => s.profile.id === 'rt-a')!.state, 'active');
      for (const l of leases) l.release();
      await registry.flushPersistedState();

      // 4) Cross-process runtime-state.json merge & clamping (>4h clamped to <= now + 4h)
      const statePath = path.join(tmpDir, 'runtime-state.json');
      const remoteNewer429At = now + 10_000;
      const remoteCooldownUntil = now + 10 * 3600_000; // absurd 10h future -> must clamp to <=4h
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          updatedAt: remoteNewer429At,
          runtimes: {
            'rt-a': { cooldownUntil: remoteCooldownUntil, consecutive429s: 4, lastUsedAt: remoteNewer429At, last429At: remoteNewer429At },
          },
        }),
      );
      // Another local write on rt-b MUST preserve disk's newer 429 on rt-a (clamped to <= now+4h)
      registry.recordRateLimit429('rt-b', { retryAfterMs: 60_000, nowMs: now + 11_000 });
      await registry.flushPersistedState();
      const merged = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { runtimes: Record<string, { cooldownUntil: number; consecutive429s: number; last429At: number }> };
      assert.equal(merged.runtimes['rt-a']!.consecutive429s, 4);
      assert.equal(merged.runtimes['rt-a']!.last429At, remoteNewer429At);
      assert.ok(merged.runtimes['rt-a']!.cooldownUntil <= now + MAX_RUNTIME_VENDOR_RETRY_AFTER_MS + 60_000);

      // 5) Cross-process 403 sentinel written externally takes effect IMMEDIATELY without restart!
      fs.mkdirSync(path.join(tmpDir, 'locks'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'locks', 'runtime-halted-rt-b.json'),
        JSON.stringify({ runtimeId: 'rt-b', agentType: 'agy', haltedAt: now + 12_000, reason: 'external operator halt', errorCode: 'ACCOUNT_FATAL_403' }),
      );
      const snapAfterExtSentinel = registry.getSnapshots('agy', now + 12_000).find((s) => s.profile.id === 'rt-b')!;
      assert.equal(snapAfterExtSentinel.state, 'halted_fatal');

      // 6) Emergency standby: already-awake standby NOT frozen at <=90s remaining, AND rotates rt-c -> rt-d after 30m TTL!
      let emNow = cstMs('2026-12-12T10:00:00');
      const emPolicy = new ScheduleWindowRotationPolicy(makeSymmetricSchedule(0));
      const emReg = new RuntimeRegistry({ profiles: fullCapProfiles, policy: emPolicy, now: () => emNow });
      // Outage of 45m on both on-duty runtimes rt-a & rt-b
      emReg.recordRateLimit429('rt-a', { retryAfterMs: 45 * 60_000, nowMs: emNow });
      emReg.recordRateLimit429('rt-b', { retryAfterMs: 45 * 60_000, nowMs: emNow });
      const sb1 = emReg.acquire({
        agentType: 'agy', actorId: 'a1', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: emNow,
      });
      assert.equal(sb1.ok, true);
      if (sb1.ok) {
        assert.equal(sb1.lease.runtime.id, 'rt-c');
        sb1.lease.release();
      }
      // Advance 31m (>30m TTL): MUST rotate from rt-c to rt-d (never self-renew rt-c infinitely)!
      emNow += 31 * 60_000;
      const sb2 = emReg.acquire({
        agentType: 'agy', actorId: 'a2', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: emNow,
      });
      assert.equal(sb2.ok, true);
      if (sb2.ok) {
        assert.equal(sb2.lease.runtime.id, 'rt-d', 'must rotate to next most-rested runtime rt-d after 30m TTL');
        assert.equal(sb2.lease.emergencyStandby, true);
        sb2.lease.release();
      }
      // Advance to 44m (only 60s <= 90s remaining on on-duty cooldown): ALREADY-AWAKE rt-d MUST NOT freeze!
      emNow = cstMs('2026-12-12T10:44:00');
      const sbTail = emReg.acquire({
        agentType: 'agy', actorId: 'a3', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: emNow,
      });
      assert.equal(sbTail.ok, true, 'already-awake emergency standby must not freeze during <=90s cooldown tail');
      if (sbTail.ok) {
        assert.equal(sbTail.lease.runtime.id, 'rt-d');
        sbTail.lease.release();
      }

      // 7) Unscheduled runtimeId typo emits critical alert once while remaining fail-safe ACTIVE
      const typoAlerts: RuntimeRegistryAlert[] = [];
      const typoReg = new RuntimeRegistry({
        profiles: [
          ...fullCapProfiles.slice(0, 1),
          { ...fullCapProfiles[1]!, id: 'rt-typo-unscheduled' },
        ],
        policy: new ScheduleWindowRotationPolicy(makeSymmetricSchedule(0)),
        now: () => cstMs('2026-12-12T10:00:00'),
        onAlert: (a) => typoAlerts.push(a),
      });
      for (let i = 0; i < 3; i += 1) {
        const res = typoReg.acquire({
          agentType: 'agy', actorId: `u-${i}`, actorKind: 'worker',
          priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false,
          nowMs: cstMs('2026-12-12T10:00:00'),
        });
        assert.equal(res.ok, true);
        if (res.ok) res.lease.release();
      }
      const unmatched = typoAlerts.filter((a) => a.code === 'shift_schedule_unmatched_runtime');
      assert.equal(unmatched.length, 1);
      assert.equal(unmatched[0]!.level, 'critical');
      assert.equal(unmatched[0]!.runtimeId, 'rt-typo-unscheduled');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('hardens validateRuntimeIsolation (proxy aliases, nested seeds, single missing proxy, sanitized IDs, redaction), sensitive env stripping, math & schedule bounds', () => {
    const tmpDir = makeTmpDir('leaf-rt-iso-hard-');
    try {
      const seed1 = path.join(tmpDir, 'seed-1');
      const seed2 = path.join(tmpDir, 'seed-2');
      const seedNested = path.join(seed1, 'nested');
      fs.mkdirSync(seedNested, { recursive: true });
      fs.mkdirSync(seed2, { recursive: true });

      // 1) Proxy aliases: socks5h == socks5, localhost == 127.0.0.1 == [::1], trailing dot
      assert.throws(
        () =>
          parseAllLocalRuntimes('agy', {
            LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
              { id: 'rt-1', seedHomeDir: seed1, upstreamProxyUrl: 'socks5h://localhost.:1080' },
              { id: 'rt-2', seedHomeDir: seed2, upstreamProxyUrl: 'socks5://[::1]' },
            ]),
          }),
        /share the same normalized upstreamProxyUrl/,
      );

      // 2) Nested seedHomeDir (ancestor/descendant) -> fail-closed
      assert.throws(
        () =>
          parseAllLocalRuntimes('agy', {
            LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
              { id: 'rt-1', seedHomeDir: seed1, upstreamProxyUrl: 'http://127.0.0.1:18301' },
              { id: 'rt-2', seedHomeDir: seedNested, upstreamProxyUrl: 'http://127.0.0.1:18302' },
            ]),
          }),
        /nested normalized seedHomeDir/,
      );

      // 3) Single missing proxy in multi-runtime AGY -> fail-closed (even when other runtime has proxy)
      assert.throws(
        () =>
          parseAllLocalRuntimes('agy', {
            LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
              { id: 'rt-1', seedHomeDir: seed1, upstreamProxyUrl: 'http://127.0.0.1:18301' },
              { id: 'rt-2', seedHomeDir: seed2 },
            ]),
          }),
        /requires a non-empty upstreamProxyUrl/,
      );

      // 4) Sanitized runtime ID collision (rt/1 vs rt:1 -> both rt_1)
      assert.throws(
        () =>
          parseAllLocalRuntimes('agy', {
            LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
              { id: 'rt/1', seedHomeDir: seed1, upstreamProxyUrl: 'http://127.0.0.1:18301' },
              { id: 'rt:1', seedHomeDir: seed2, upstreamProxyUrl: 'http://127.0.0.1:18302' },
            ]),
          }),
        /Sanitized runtime id collision/,
      );

      // 5) validateUpstreamProxyUrl redacts userinfo in malformed URL error messages
      let badUrlErr = '';
      try {
        resolveLocalRuntimeEnv('agy', { LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL: 'http://alice:TOP_SECRET_999@bad host:8080' });
      } catch (err) {
        badUrlErr = err instanceof Error ? err.message : String(err);
      }
      assert.match(badUrlErr, /<redacted>@/);
      assert.doesNotMatch(badUrlErr, /TOP_SECRET_999/);

      // 6) isSensitiveHostDaemonEnvKey strips runtime config & proxy/seed keys
      for (const k of [
        'LEAF_DELEGATE_AGY_ACCOUNTS_JSON',
        'LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL',
        'LEAF_DELEGATE_AGY_SEED_HOME',
        'LEAF_SLOT_POOLS_FILE',
        'LEAF_RUNTIME_SHIFT_SCHEDULE_FILE',
        'LEAF_RUNTIME_SHIFT_SCHEDULE_JSON',
        'LEAF_RUNTIME_POLICY_MODULE',
      ]) {
        assert.equal(isSensitiveHostDaemonEnvKey(k), true, `${k} must be stripped from child env`);
      }

      // 7) Math & schedule bounds
      const u = uniform01Sha256('edge-check-key');
      assert.ok(u > 0 && u < 1);
      assert.equal(Object.is(computeDailyTriangularJitterMinutes('s', 'r', '2026-12-12', 'activeStart', 0), -0), false);
      assert.throws(
        () =>
          parseShiftScheduleConfig({
            shifts: [{ runtimeId: 'rt-bad', activeStart: '08:00', drainStart: '20:00', shiftEnd: '09:00' }],
          }),
        /Invalid shift window/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces fail-closed --resume clear on legacy un-attributed sessions, busy on all_at_capacity, and handover_compact reachability', async () => {
    const tmpDir = makeTmpDir('leaf-rt-resume-compact-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const profiles = makeFourProfiles(tmpDir).slice(0, 2);
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-legacy', kind: 'root', name: 'ProjLegacy', status: 'idle', model: 'gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-compact', kind: 'root', name: 'ProjCompact', status: 'idle', model: 'gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-compact', kind: 'worker', name: 'WCompact', parentId: 'proj-compact', status: 'idle', model: 'delegate:agy', workDir: tmpDir },
      });

      // 1) Seed legacy un-attributed session (priorRuntimeId === null, priorSessionId === 'legacy-sid-1')
      const acqSeedLegacy = await client.acquireTurn('proj-legacy', 't-seed-legacy');
      await client.commitBoundary({
        actorId: 'proj-legacy',
        turnId: 't-seed-legacy',
        leaseEpoch: acqSeedLegacy.ok ? acqSeedLegacy.leaseEpoch : undefined,
        idempotencyKey: 'seed-legacy-1',
        actorStatus: 'idle',
        messages: [
          {
            id: 'msg:legacy:a1',
            role: 'assistant',
            kind: 'assistant',
            summary: 'legacy reply',
            meta: { runtimeMode: 'agy-cli', agySessionId: 'legacy-sid-1' },
          },
        ],
      });
      await client.releaseTurn('proj-legacy', 't-seed-legacy', acqSeedLegacy.ok ? acqSeedLegacy.leaseEpoch : undefined);

      // When running with RuntimeRegistry (selectedRuntimeId = 'rt-a', priorRuntimeId = null): MUST clear --resume and inject recovery!
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-legacy', senderId: 'user', kind: 'user', payload: { text: 'after upgrade' } },
      });
      const regSingleCap = new RuntimeRegistry({
        profiles: profiles.map((p) => ({ ...p, maxConcurrency: 1 })),
        policy: new DefaultFirstEnabledPolicy(),
      });
      let capturedReq: AgyCliExecRequest | null = null;
      const acqLegacyNext = await client.acquireTurn('proj-legacy', 't-legacy-next');
      const rLeg = await runAgyCliTurn({
        actor: store.actors.get('proj-legacy')!,
        peekedInbox: store.inbox.peek('proj-legacy'),
        store, client, tracesDir, sessionId: 's-leg-2', turnId: 't-legacy-next',
        leaseEpoch: acqLegacyNext.ok ? acqLegacyNext.leaseEpoch : undefined,
        reserveCents: 10, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'proj-legacy', 't-legacy-next'),
        runtimeRegistry: regSingleCap,
        executor: async (req) => {
          capturedReq = req;
          req.onEvent({ type: 'result', text: 'clean recovery', sessionId: 'sess-rt-a-new' });
          return { exitCode: 0, stderr: '', durationMs: 5 };
        },
        env: {},
      });
      await client.releaseTurn('proj-legacy', 't-legacy-next', acqLegacyNext.ok ? acqLegacyNext.leaseEpoch : undefined);
      assert.equal(rLeg.status, 'completed');
      assert.equal(capturedReq!.args.includes('--resume'), false, 'null -> rt-a MUST clear --resume');
      assert.match(capturedReq!.stdin ?? '', /<session-continuity-recovery>/);

      // 2) all_at_capacity returns status: 'busy', reason: 'runtime_at_capacity' (NOT failed!) for workers,
      //    while root interactive actors retain a reserved overflow slot and are never starved by saturated workers.
      const holdA = regSingleCap.acquire({
        agentType: 'agy', actorId: 'hold-a', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: Date.now(),
      });
      const holdB = regSingleCap.acquire({
        agentType: 'agy', actorId: 'hold-b', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: Date.now(),
      });
      assert.equal(holdA.ok && holdB.ok, true);
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-compact', senderId: 'user', kind: 'user', payload: { text: 'at capacity worker turn' } },
      });
      const acqBusy1 = await client.acquireTurn('w-compact', 't-busy-1');
      const rBusy = await runAgyCliTurn({
        actor: store.actors.get('w-compact')!,
        peekedInbox: store.inbox.peek('w-compact'),
        store, client, tracesDir, sessionId: 's-busy-1', turnId: 't-busy-1',
        leaseEpoch: acqBusy1.ok ? acqBusy1.leaseEpoch : undefined,
        reserveCents: 10, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-compact', 't-busy-1'),
        runtimeRegistry: regSingleCap,
        executor: async () => { throw new Error('must not execute when at capacity'); },
        env: {},
      });
      await client.releaseTurn('w-compact', 't-busy-1', acqBusy1.ok ? acqBusy1.leaseEpoch : undefined);
      if (holdA.ok) holdA.lease.release();
      if (holdB.ok) holdB.lease.release();
      assert.equal(rBusy.status, 'busy');
      assert.equal(rBusy.reason, 'runtime_at_capacity');

      // 3) handover_compact reachability: compact message + compactedInTurn assistant preserves runtimeId='rt-a' with sessionId=null
      const acqC1 = await client.acquireTurn('proj-compact', 't-c-1');
      await client.commitBoundary({
        actorId: 'proj-compact',
        turnId: 't-c-1',
        leaseEpoch: acqC1.ok ? acqC1.leaseEpoch : undefined,
        idempotencyKey: 'c-1',
        actorStatus: 'idle',
        messages: [
          { id: 'msg:c:a1', role: 'assistant', kind: 'assistant', summary: 'pre-compact', meta: { runtimeId: 'rt-a', agySessionId: 'sid-a1' } },
          { id: 'cmp:1', role: 'system', kind: 'compact', summary: 'handoff summary', meta: { content: 'handoff summary' } },
          { id: 'msg:c:a2', role: 'assistant', kind: 'assistant', summary: 'post-compact', meta: { runtimeId: 'rt-a', compactedInTurn: true, compactBoundaryId: 'cmp:1' } },
        ],
      });
      await client.releaseTurn('proj-compact', 't-c-1', acqC1.ok ? acqC1.leaseEpoch : undefined);
      const priorCompact = findPriorAgySession(store, 'proj-compact');
      assert.equal(priorCompact?.sessionId, null);
      assert.equal(priorCompact?.runtimeId, 'rt-a');
      assert.equal(priorCompact?.compactBoundary, 'cmp:1');

      // Feed into ScheduleWindowRotationPolicy at 12:45 CST (rt-a DRAINING, rt-b ACTIVE) -> Branch 4(i) handover_compact!
      const shiftReg = new RuntimeRegistry({
        profiles: makeFourProfiles(path.join(tmpDir, 'shift-seeds')),
        policy: new ScheduleWindowRotationPolicy(makeSymmetricSchedule(0)),
      });
      const handover = shiftReg.acquire({
        agentType: 'agy',
        actorId: 'proj-compact',
        actorKind: 'root',
        priorRuntimeId: priorCompact!.runtimeId,
        priorSessionId: priorCompact!.sessionId,
        priorLastTurnAtMs: priorCompact!.lastTurnAt,
        priorCompacted: priorCompact!.sessionId === null,
        nowMs: cstMs('2026-12-12T12:45:00'),
      });
      assert.equal(handover.ok, true);
      if (handover.ok) {
        assert.equal(handover.lease.reason, 'handover_compact');
        assert.equal(handover.lease.runtime.id, 'rt-b');
        handover.lease.release();
      }

      // 4) Failed turn with runtimeId='rt-b' and no sid stops findPriorDelegateSession from falling through to older rt-a sid
      const acqDc1 = await client.acquireTurn('w-compact', 't-dc-1');
      await client.commitBoundary({
        actorId: 'w-compact',
        turnId: 't-dc-1',
        leaseEpoch: acqDc1.ok ? acqDc1.leaseEpoch : undefined,
        idempotencyKey: 'dc-1',
        actorStatus: 'idle',
        messages: [
          { id: 'msg:dc:1', role: 'assistant', kind: 'delegate', summary: 'old ok', meta: { runtimeId: 'rt-a', externalSessionId: 'del-a1' } },
          { id: 'msg:dc:2', role: 'assistant', kind: 'delegate', summary: 'new failed', meta: { runtimeId: 'rt-b', failed: true } },
        ],
      });
      await client.releaseTurn('w-compact', 't-dc-1', acqDc1.ok ? acqDc1.leaseEpoch : undefined);
      const priorDel = findPriorDelegateSession(store, 'w-compact');
      assert.equal(priorDel?.sessionId, null);
      assert.equal(priorDel?.runtimeId, 'rt-b');
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('defaults unconfigured slot selection to StickyWeightedRendezvousPolicy, spreads fresh workers across multi-slot pools, preserves sticky resumable affinity, and honors explicit default override', async () => {
    const tmpDir = makeTmpDir('leaf-rt-sticky-default-');
    try {
      // 1) Unconfigured loader & blank env default to sticky-hrw; explicit 'default' override still selects DefaultFirstEnabledPolicy
      const unconfigured = await loadRuntimeSelectorPolicy({});
      assert.equal(unconfigured.name, 'sticky-hrw');
      assert.ok(unconfigured instanceof StickyWeightedRendezvousPolicy);

      const blankEnv = await loadRuntimeSelectorPolicy({ LEAF_RUNTIME_POLICY: '   ' });
      assert.equal(blankEnv.name, 'sticky-hrw');

      const explicitDefaultEnv = await loadRuntimeSelectorPolicy({ LEAF_RUNTIME_POLICY: 'default' });
      assert.equal(explicitDefaultEnv.name, 'default');
      assert.ok(explicitDefaultEnv instanceof DefaultFirstEnabledPolicy);

      const explicitDefaultOverride = await loadRuntimeSelectorPolicy(
        { LEAF_RUNTIME_POLICY: 'sticky-hrw' },
        { policyOverride: { selector: 'default' } },
      );
      assert.equal(explicitDefaultOverride.name, 'default');

      // 2) Single-slot determinism under unconfigured default policy
      const singleProfiles = makeFourProfiles(path.join(tmpDir, 'single')).slice(0, 1);
      const singleRegistry = new RuntimeRegistry({ profiles: singleProfiles, now: () => 1_700_000_000_000 });
      assert.equal(singleRegistry.policyName, 'sticky-hrw');
      const s1 = singleRegistry.acquire({
        agentType: 'agy', actorId: 'w-single-1', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false,
        nowMs: 1_700_000_000_000,
      });
      assert.equal(s1.ok, true);
      if (s1.ok) {
        assert.equal(s1.lease.runtime.id, 'rt-a');
        assert.equal(s1.lease.reason, 'fresh_assign');
        s1.lease.release();
      }

      // 3) Multi-slot unconfigured default spreads fresh workers evenly across all 4 slots (both concurrent & sequential)
      const profiles = makeFourProfiles(path.join(tmpDir, 'multi'));
      let nowMs = 1_700_000_000_000;
      const registry = new RuntimeRegistry({ profiles, now: () => nowMs });
      assert.equal(registry.policyName, 'sticky-hrw');

      // Concurrent fresh workers land on distinct slots instead of saturating slot 0
      const heldLeases = [];
      const concurrentSlots: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const acq = registry.acquire({
          agentType: 'agy', actorId: `w-conc-${i}`, actorKind: 'worker',
          priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false,
          nowMs,
        });
        assert.equal(acq.ok, true);
        if (acq.ok) {
          assert.equal(acq.lease.reason, 'fresh_assign');
          concurrentSlots.push(acq.lease.runtime.id);
          heldLeases.push(acq.lease);
        }
      }
      assert.deepEqual(concurrentSlots, ['rt-a', 'rt-b', 'rt-c', 'rt-d']);
      for (const lease of heldLeases) lease.settle({ kind: 'success', nowMs });

      // Sequential fresh workers also rotate evenly across all 4 slots
      const seqCounts = new Map<string, number>();
      for (let i = 0; i < 8; i += 1) {
        nowMs += 10;
        const acq = registry.acquire({
          agentType: 'agy', actorId: `w-seq-${i}`, actorKind: 'worker',
          priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false,
          nowMs,
        });
        assert.equal(acq.ok, true);
        if (acq.ok) {
          assert.equal(acq.lease.reason, 'fresh_assign');
          seqCounts.set(acq.lease.runtime.id, (seqCounts.get(acq.lease.runtime.id) ?? 0) + 1);
          acq.lease.settle({ kind: 'success', nowMs });
        }
      }
      assert.deepEqual([...seqCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])), [
        ['rt-a', 2],
        ['rt-b', 2],
        ['rt-c', 2],
        ['rt-d', 2],
      ]);

      // 4) Warm resumable sessions stay sticky to their home slot even while other slots are idle/less-recently-used
      nowMs += 10;
      const stickyHome = registry.acquire({
        agentType: 'agy', actorId: 'w-warm', actorKind: 'worker',
        priorRuntimeId: 'rt-c', priorSessionId: 'sess-warm-c', priorLastTurnAtMs: nowMs - 5, priorCompacted: false,
        nowMs,
      });
      assert.equal(stickyHome.ok, true);
      if (stickyHome.ok) {
        assert.equal(stickyHome.lease.runtime.id, 'rt-c');
        assert.equal(stickyHome.lease.reason, 'sticky_hit');
        assert.equal(stickyHome.lease.switchedRuntime, false);
        stickyHome.lease.settle({ kind: 'success', nowMs });
      }

      // Repeat immediately on same warm session: stays pinned to rt-c despite rt-c now having newest lastUsedAt
      nowMs += 10;
      const stickyRepeat = registry.acquire({
        agentType: 'agy', actorId: 'w-warm', actorKind: 'worker',
        priorRuntimeId: 'rt-c', priorSessionId: 'sess-warm-c', priorLastTurnAtMs: nowMs - 10, priorCompacted: false,
        nowMs,
      });
      assert.equal(stickyRepeat.ok, true);
      if (stickyRepeat.ok) {
        assert.equal(stickyRepeat.lease.runtime.id, 'rt-c');
        assert.equal(stickyRepeat.lease.reason, 'sticky_hit');
        assert.equal(stickyRepeat.lease.switchedRuntime, false);
        // Trigger 429 cooldown on rt-c -> next turn for w-warm fails over cleanly off rt-c
        stickyRepeat.lease.settle({ kind: 'rate_limit_429', retryAfterMs: 60_000, nowMs });
      }

      nowMs += 10;
      const failover = registry.acquire({
        agentType: 'agy', actorId: 'w-warm', actorKind: 'worker',
        priorRuntimeId: 'rt-c', priorSessionId: 'sess-warm-c', priorLastTurnAtMs: nowMs - 10, priorCompacted: false,
        nowMs,
      });
      assert.equal(failover.ok, true);
      if (failover.ok) {
        assert.notEqual(failover.lease.runtime.id, 'rt-c');
        assert.equal(failover.lease.reason, 'failover_cooldown');
        assert.equal(failover.lease.switchedRuntime, true);
        failover.lease.release();
      }

      // 5) Explicit DefaultFirstEnabledPolicy override preserves sequential slot-0 ordering
      const legacyReg = new RuntimeRegistry({
        profiles,
        policy: explicitDefaultEnv,
        now: () => nowMs,
      });
      const legacySlots: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const acq = legacyReg.acquire({
          agentType: 'agy', actorId: `w-legacy-${i}`, actorKind: 'worker',
          priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false,
          nowMs,
        });
        assert.equal(acq.ok, true);
        if (acq.ok) {
          assert.equal(acq.lease.reason, 'default_first_enabled');
          legacySlots.push(acq.lease.runtime.id);
          acq.lease.release();
        }
      }
      assert.deepEqual(legacySlots, ['rt-a', 'rt-a', 'rt-a']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
