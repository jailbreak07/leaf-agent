import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CO_DUTY_FAILOVER_RETRY_AFTER_MS,
  COOLDOWN_LADDER_MS,
  DefaultFirstEnabledPolicy,
  RuntimeRegistry,
  ScheduleWindowRotationPolicy,
  StickyWeightedRendezvousPolicy,
  type RuntimeLease,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type RuntimeSelectionContext,
  type ShiftScheduleConfig,
} from '../src/index.ts';
import {
  DEFAULT_ADMISSION_LOCK_TIMEOUT_MS,
  RuntimeCapacity,
} from '../src/runtime-capacity.ts';
import { HALF_OPEN_PROBE_MAX_CONCURRENCY } from '../src/runtime-registry-policies.ts';
import { cstMs } from './helpers/async.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function makeProfiles(
  rootDir: string,
  specs: ReadonlyArray<{ id: string; cap: number; weight?: number; port: number }>,
): RuntimeProfile[] {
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
      weight: s.weight ?? 1,
    };
  });
}

function makeCtx(overrides: Partial<RuntimeSelectionContext> & { actorId: string; nowMs: number }): RuntimeSelectionContext {
  return {
    agentType: 'agy',
    actorKind: 'worker',
    priorRuntimeId: null,
    priorSessionId: null,
    priorLastTurnAtMs: null,
    priorCompacted: false,
    ...overrides,
  };
}

describe('Multi-account pool 429 batch dedup, half-open cap=1 probe, single standby renewal, bidirectional shift caps, root +1 & 1000ms admission lock', () => {
  it('1) deduplicates same-batch in-flight 429s (acquiredAt <= last429AtMs) across 8 concurrent turns (per-family, global, cross-process & vendor Retry-After extension)', async () => {
    const tmpDir = makeTmpDir('leaf-i5196-batch-429-');
    try {
      const profiles = makeProfiles(tmpDir, [
        { id: 'rt-a', cap: 8, weight: 100, port: 18201 },
        { id: 'rt-b', cap: 8, weight: 10, port: 18202 },
      ]);
      const schedule: ShiftScheduleConfig = {
        version: 1,
        timezone: 'Asia/Shanghai',
        maxJitterMinutes: 0,
        hostMaxConcurrency: 20,
        shifts: [
          { runtimeId: 'rt-a', activeStart: '00:00', drainStart: '22:00', shiftEnd: '23:00', maxConcurrency: 8, weight: 100 },
          { runtimeId: 'rt-b', activeStart: '00:00', drainStart: '22:00', shiftEnd: '23:00', maxConcurrency: 8, weight: 10 },
        ],
      };
      let now = cstMs('2026-12-12T10:00:00');
      const registry = new RuntimeRegistry({
        profiles,
        policy: new ScheduleWindowRotationPolicy(schedule),
        dataDir: tmpDir,
        now: () => now,
      });

      // Acquire 8 concurrent claude turns on rt-a BEFORE any 429 occurs
      const batchLeases: RuntimeLease[] = [];
      for (let i = 0; i < 8; i += 1) {
        now += 5;
        const acq = registry.acquire(
          makeCtx({ actorId: `w-batch-${i}`, priorRuntimeId: 'rt-a', modelFamily: 'claude', nowMs: now }),
        );
        assert.equal(acq.ok, true);
        if (acq.ok) {
          assert.equal(acq.lease.runtime.id, 'rt-a');
          batchLeases.push(acq.lease);
        }
      }
      assert.equal(batchLeases.length, 8);

      // Lease #0 hits 429 first -> step 1 on ladder (2m)
      now += 500;
      const first429At = now;
      const s0 = batchLeases[0]!.settle({ kind: 'rate_limit_429', nowMs: now });
      assert.equal(s0.kind, 'rate_limit_429');
      if (s0.kind === 'rate_limit_429') {
        assert.equal(s0.consecutive429s, 1);
        assert.equal(s0.cooldownMs, COOLDOWN_LADDER_MS[0]);
        assert.equal(s0.cooldownUntil, first429At + COOLDOWN_LADDER_MS[0]);
      }

      // Leases #1..#6 (all acquired <= first429At) fail over the next 1.5s without Retry-After:
      // MUST NOT climb ladder to 60m and MUST NOT slide cooldownUntil!
      for (let i = 1; i <= 6; i += 1) {
        now += 200;
        const si = batchLeases[i]!.settle({ kind: 'rate_limit_429', nowMs: now });
        assert.equal(si.kind, 'rate_limit_429');
        if (si.kind === 'rate_limit_429') {
          assert.equal(si.consecutive429s, 1, `in-flight lease #${i} must keep consecutive429s=1`);
          assert.equal(si.cooldownUntil, first429At + COOLDOWN_LADDER_MS[0], 'non-vendor same-batch 429 must not slide cooldownUntil');
        }
      }

      // Lease #7 (same batch) carries an explicit vendor Retry-After=4m: extends cooldownUntil while keeping consecutive429s=1
      now += 200;
      const vendorRetryMs = 4 * 60_000;
      const s7 = batchLeases[7]!.settle({ kind: 'rate_limit_429', retryAfterMs: vendorRetryMs, nowMs: now });
      assert.equal(s7.kind, 'rate_limit_429');
      if (s7.kind === 'rate_limit_429') {
        assert.equal(s7.consecutive429s, 1);
        assert.equal(s7.cooldownUntil, now + vendorRetryMs);
      }
      await registry.flushPersistedState();

      // Cross-process deduplication: Peer Runner B acquired a lease on rt-b BEFORE Runner A recorded 429
      const peerRegistry = new RuntimeRegistry({
        profiles,
        policy: new ScheduleWindowRotationPolicy(schedule),
        dataDir: tmpDir,
        now: () => now,
      });
      const acqA = registry.acquire(makeCtx({ actorId: 'peer-a', priorRuntimeId: 'rt-b', modelFamily: 'gemini', nowMs: now }));
      const acqB = peerRegistry.acquire(makeCtx({ actorId: 'peer-b', priorRuntimeId: 'rt-b', modelFamily: 'gemini', nowMs: now + 10 }));
      assert.equal(acqA.ok && acqB.ok, true);
      if (acqA.ok && acqB.ok) {
        now += 100;
        const rA = acqA.lease.settle({ kind: 'rate_limit_429', nowMs: now });
        await registry.flushPersistedState();
        now += 100;
        const rB = acqB.lease.settle({ kind: 'rate_limit_429', nowMs: now });
        await peerRegistry.flushPersistedState();
        if (rA.kind === 'rate_limit_429' && rB.kind === 'rate_limit_429') {
          assert.equal(rA.consecutive429s, 1);
          assert.equal(rB.consecutive429s, 1, 'peer process pre-fault lease must deduplicate against persisted last429AtMs');
        }
      }

      // Global (no modelFamily) same-batch deduplication across 5 concurrent leases
      now += 10 * 60_000;
      const globalLeases: RuntimeLease[] = [];
      for (let i = 0; i < 5; i += 1) {
        const g = registry.acquire(makeCtx({ actorId: `g-${i}`, priorRuntimeId: 'rt-b', nowMs: now }));
        assert.equal(g.ok, true);
        if (g.ok) globalLeases.push(g.lease);
      }
      now += 100;
      for (const gl of globalLeases) {
        now += 20;
        const gr = gl.settle({ kind: 'rate_limit_429', nowMs: now });
        if (gr.kind === 'rate_limit_429') {
          assert.equal(gr.consecutive429s, 1);
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('2) enforces half-open single-probe gate (cap=1 when consecutive429s > 0 && cooldownUntil === null) across policies, isolates model families, protects root overflow, and handles probe fail/recover + stragglers', () => {
    const tmpDir = makeTmpDir('leaf-i5196-halfopen-');
    try {
      const profiles = makeProfiles(tmpDir, [
        { id: 'acct-a', cap: 10, weight: 1000, port: 18203 },
        { id: 'acct-b', cap: 10, weight: 10, port: 18204 },
      ]);
      const schedule: ShiftScheduleConfig = {
        version: 1,
        timezone: 'Asia/Shanghai',
        maxJitterMinutes: 0,
        hostMaxConcurrency: 20,
        shifts: [
          { runtimeId: 'acct-a', activeStart: '00:00', drainStart: '22:00', shiftEnd: '23:00', maxConcurrency: 10, weight: 1000 },
          { runtimeId: 'acct-b', activeStart: '00:00', drainStart: '22:00', shiftEnd: '23:00', maxConcurrency: 10, weight: 10 },
        ],
      };
      let now = cstMs('2026-12-12T10:00:00');
      const registry = new RuntimeRegistry({
        profiles,
        policy: new ScheduleWindowRotationPolicy(schedule),
        dataDir: tmpDir,
        now: () => now,
      });
      assert.equal(HALF_OPEN_PROBE_MAX_CONCURRENCY, 1);

      // Acquire 2 claude leases on acct-a; lease 1 hits 429, lease 2 stays in-flight as a slow straggler
      const pre1 = registry.acquire(makeCtx({ actorId: 'pre-1', priorRuntimeId: 'acct-a', modelFamily: 'claude', nowMs: now }));
      const straggler = registry.acquire(makeCtx({ actorId: 'pre-straggler', priorRuntimeId: 'acct-a', modelFamily: 'claude', nowMs: now + 1 }));
      assert.equal(pre1.ok && straggler.ok, true);
      if (!pre1.ok || !straggler.ok) return;

      now += 100;
      const rl1 = pre1.lease.settle({ kind: 'rate_limit_429', nowMs: now });
      assert.equal(rl1.kind, 'rate_limit_429');
      // Release straggler neutrally first so inFlight=0 when cooldown expires (we also test late 429 straggler below)
      straggler.lease.release();

      // Advance just past 2m cooldown expiry: acct-a enters half-open for claude (consecutive429s=1, cooldownUntil=null)
      now += COOLDOWN_LADDER_MS[0] + 1_000;
      const claudeSnap = registry.getSnapshots('agy', now, 'claude').find((s) => s.profile.id === 'acct-a')!;
      assert.equal(claudeSnap.state, 'active');
      assert.equal(claudeSnap.cooldownUntil, null);
      assert.equal(claudeSnap.consecutive429s, 1);
      assert.equal(claudeSnap.available, 1, 'half-open claude family must advertise available=1 instead of 10');

      // Unrelated gemini family on acct-a MUST NOT be half-open clamped (full available=10)
      const geminiSnap = registry.getSnapshots('agy', now, 'gemini').find((s) => s.profile.id === 'acct-a')!;
      assert.equal(geminiSnap.consecutive429s, 0);
      assert.equal(geminiSnap.available, 10);

      // Sticky & high-weight (weight=1000) burst of 6 claude workers: ONLY 1 probe enters acct-a; remaining 5 route to acct-b!
      const burstLeases: RuntimeLease[] = [];
      for (let i = 0; i < 6; i += 1) {
        const res = registry.acquire(
          makeCtx({
            actorId: `claude-burst-${i}`,
            priorRuntimeId: 'acct-a', // all sticky to acct-a!
            modelFamily: 'claude',
            nowMs: now,
          }),
        );
        assert.equal(res.ok, true);
        if (res.ok) burstLeases.push(res.lease);
      }
      const onAcctA = burstLeases.filter((l) => l.runtime.id === 'acct-a');
      const onAcctB = burstLeases.filter((l) => l.runtime.id === 'acct-b');
      assert.equal(onAcctA.length, 1, 'strictly 1 half-open probe allowed on acct-a');
      assert.equal(onAcctB.length, 5, 'remaining sticky/HRW workers must divert to healthy co-duty acct-b');

      // Fill acct-b's remaining 5 normal slots (so acct-b is at 10/10 and acct-a is at 1/1 half-open):
      // Root (actorKind='root') sticky to acct-a MUST NOT stack onto unverified half-open acct-a; it must overflow onto verified acct-b (11/10)!
      const fillerB: RuntimeLease[] = [];
      for (let i = 0; i < 5; i += 1) {
        const res = registry.acquire(makeCtx({ actorId: `fill-b-${i}`, modelFamily: 'claude', nowMs: now }));
        assert.equal(res.ok, true);
        if (res.ok) {
          assert.equal(res.lease.runtime.id, 'acct-b');
          fillerB.push(res.lease);
        }
      }
      const rootDuringHalfOpen = registry.acquire(
        makeCtx({
          actorId: 'agent1',
          actorKind: 'root',
          priorRuntimeId: 'acct-a',
          modelFamily: 'claude',
          nowMs: now,
        }),
      );
      assert.equal(rootDuringHalfOpen.ok, true);
      if (rootDuringHalfOpen.ok) {
        assert.equal(rootDuringHalfOpen.lease.runtime.id, 'acct-b', 'root overflow must prefer verified healthy acct-b over half-open acct-a');
        rootDuringHalfOpen.lease.release();
      }
      for (const l of fillerB) l.release();
      for (const l of onAcctB) l.release();

      // Case A: Single half-open probe fails with 429 -> escalates consecutive429s from 1 -> 2 (5m cooldown), only 1 worker affected!
      now += 2_000;
      const probeFail = onAcctA[0]!.settle({ kind: 'rate_limit_429', nowMs: now });
      assert.equal(probeFail.kind, 'rate_limit_429');
      if (probeFail.kind === 'rate_limit_429') {
        assert.equal(probeFail.consecutive429s, 2);
        assert.equal(probeFail.cooldownMs, COOLDOWN_LADDER_MS[1]);
      }

      // Advance past 5m cooldown -> acquire single probe #2 -> late pre-fault straggler 429 arrives mid-probe -> probe #2 succeeds -> restores full 10 concurrency!
      const preFaultAcquiredAt = now - 1_000;
      now += COOLDOWN_LADDER_MS[1] + 1_000;
      const probe2 = registry.acquire(makeCtx({ actorId: 'probe-2', priorRuntimeId: 'acct-a', modelFamily: 'claude', nowMs: now }));
      assert.equal(probe2.ok, true);
      if (probe2.ok) {
        assert.equal(probe2.lease.runtime.id, 'acct-a');
        const blockedSecond = registry.acquire(
          makeCtx({ actorId: 'probe-2-second', priorRuntimeId: 'acct-a', modelFamily: 'claude', nowMs: now }),
        );
        assert.equal(blockedSecond.ok, true);
        if (blockedSecond.ok) {
          assert.equal(blockedSecond.lease.runtime.id, 'acct-b');
          blockedSecond.lease.release();
        }
        // Late pre-fault 429 (acquiredAtMs <= last429AtMs) arriving while probe2 is running MUST NOT bump consecutive429s or break probe2's compare-and-clear!
        const lateDeduplicated = registry.recordRateLimit429('acct-a', {
          acquiredAtMs: preFaultAcquiredAt,
          modelFamily: 'claude',
          nowMs: now + 200,
        });
        assert.equal(lateDeduplicated.consecutive429s, 2);

        now += 500;
        const okSettle = probe2.lease.settle({ kind: 'success', nowMs: now });
        assert.equal(okSettle.kind, 'success');
        if (okSettle.kind === 'success') assert.equal(okSettle.clearedCooldown, true);
      }

      const restoredSnap = registry.getSnapshots('agy', now, 'claude').find((s) => s.profile.id === 'acct-a')!;
      assert.equal(restoredSnap.consecutive429s, 0);
      assert.equal(restoredSnap.available, 10);

      // Verify StickyWeightedRendezvousPolicy & DefaultFirstEnabledPolicy also enforce half-open cap=1
      for (const pol of [new StickyWeightedRendezvousPolicy(), new DefaultFirstEnabledPolicy()]) {
        registry.setPolicy(pol);
        const l0 = registry.acquire(makeCtx({ actorId: `pol-${pol.name}-0`, modelFamily: 'claude', nowMs: now }));
        assert.equal(l0.ok, true);
        if (l0.ok) {
          now += 10;
          l0.lease.settle({ kind: 'rate_limit_429', nowMs: now });
        }
        now += COOLDOWN_LADDER_MS[0] + 100;
        const pA = registry.acquire(makeCtx({ actorId: `pol-${pol.name}-1`, priorRuntimeId: 'acct-a', modelFamily: 'claude', nowMs: now }));
        const pB = registry.acquire(makeCtx({ actorId: `pol-${pol.name}-2`, priorRuntimeId: 'acct-a', modelFamily: 'claude', nowMs: now }));
        assert.equal(pA.ok && pB.ok, true);
        if (pA.ok && pB.ok) {
          assert.equal(pA.lease.runtime.id, 'acct-a');
          assert.equal(pB.lease.runtime.id, 'acct-b', `${pol.name} must divert 2nd turn away from half-open acct-a`);
          pA.lease.settle({ kind: 'success', nowMs: now + 10 });
          pB.lease.release();
        }
        now += 20;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3) exempts sole healthy resting standby (rt-standby-solo) from 30m self-lock across multi-hour outages and never reports 0-load all_at_capacity', () => {
    const tmpDir = makeTmpDir('leaf-i5196-sole-standby-');
    try {
      const profiles = makeProfiles(tmpDir, [
        { id: 'on-1', cap: 8, port: 18205 },
        { id: 'on-2', cap: 8, port: 18206 },
        { id: 'on-3', cap: 8, port: 18207 },
        { id: 'rt-standby-solo', cap: 8, port: 18208 },
      ]);
      // At 10:00 CST: on-1, on-2, on-3 are ACTIVE; rt-standby-solo (20:00-06:00) is RESTING
      const schedule: ShiftScheduleConfig = {
        version: 1,
        timezone: 'Asia/Shanghai',
        maxJitterMinutes: 0,
        hostMaxConcurrency: 20,
        emergencyStandbyMaxConcurrency: 3,
        emergencyStandbyTtlMs: 30 * 60_000,
        shifts: [
          { runtimeId: 'on-1', activeStart: '06:00', drainStart: '18:00', shiftEnd: '19:00', maxConcurrency: 8 },
          { runtimeId: 'on-2', activeStart: '06:00', drainStart: '18:00', shiftEnd: '19:00', maxConcurrency: 8 },
          { runtimeId: 'on-3', activeStart: '06:00', drainStart: '18:00', shiftEnd: '19:00', maxConcurrency: 8 },
          { runtimeId: 'rt-standby-solo', activeStart: '20:00', drainStart: '05:00', shiftEnd: '06:00', maxConcurrency: 8 },
        ],
      };
      let now = cstMs('2026-12-12T10:00:00');
      const policy = new ScheduleWindowRotationPolicy(schedule);
      const registry = new RuntimeRegistry({ profiles, policy, dataDir: tmpDir, now: () => now });

      // All 3 on-duty accounts hit 2-hour cooldown / auth_required
      registry.recordAuthExpired('on-1', { quarantineMs: 2 * 3600_000, nowMs: now });
      registry.recordAuthExpired('on-2', { quarantineMs: 2 * 3600_000, nowMs: now });
      registry.recordRateLimit429('on-3', { retryAfterMs: 2 * 3600_000, nowMs: now });

      // Verify rt-standby-solo wakes at t=0 and seamlessly renews across t=30m, 31m, 60m, 61m, 90m (zero 30m blackout!)
      for (const offsetMin of [0, 15, 30, 31, 45, 60, 61, 90]) {
        now = cstMs('2026-12-12T10:00:00') + offsetMin * 60_000;
        const caps = registry.getAggregateCapabilities(now);
        assert.ok((caps[0]?.availableConcurrency ?? 0) >= 3, `sole standby must stay available at +${offsetMin}m`);

        const acq = registry.acquire(makeCtx({ actorId: `w-sb-${offsetMin}`, nowMs: now }));
        assert.equal(acq.ok, true, `sole standby must renew without 30m self-lock at +${offsetMin}m`);
        if (acq.ok) {
          assert.equal(acq.lease.runtime.id, 'rt-standby-solo');
          assert.equal(acq.lease.emergencyStandby, true);
          acq.lease.release();
        }
      }

      // If rt-standby-solo itself ALSO hits 429 cooldown (0 healthy accounts anywhere), acquire() must return all_cooldown (never 0-load all_at_capacity)
      registry.recordRateLimit429('rt-standby-solo', { retryAfterMs: 10 * 60_000, nowMs: now });
      const allDown = registry.acquire(makeCtx({ actorId: 'w-all-down', nowMs: now }));
      assert.equal(allDown.ok, false);
      if (!allDown.ok) {
        assert.equal(allDown.reason, 'all_cooldown');
        assert.equal(allDown.minCooldownRemainingMs, 10 * 60_000);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('4) passes live probeContext through lease.settle(rate_limit_429) and recordRateLimit429 so saturated co-duty slots report unavailableReason=all_at_capacity', () => {
    const tmpDir = makeTmpDir('leaf-i5196-429-probe-ctx-');
    try {
      const profiles = makeProfiles(tmpDir, [
        { id: 'acct-a', cap: 4, port: 18209 },
        { id: 'acct-b', cap: 4, port: 18210 },
      ]);
      const schedule: ShiftScheduleConfig = {
        version: 1,
        timezone: 'Asia/Shanghai',
        maxJitterMinutes: 0,
        hostMaxConcurrency: 20,
        shifts: [
          { runtimeId: 'acct-a', activeStart: '00:00', drainStart: '22:00', shiftEnd: '23:00', maxConcurrency: 4 },
          { runtimeId: 'acct-b', activeStart: '00:00', drainStart: '22:00', shiftEnd: '23:00', maxConcurrency: 4 },
        ],
      };
      const now = cstMs('2026-12-12T10:00:00');
      const registry = new RuntimeRegistry({
        profiles,
        policy: new ScheduleWindowRotationPolicy(schedule),
        dataDir: tmpDir,
        now: () => now,
      });

      // Saturate co-duty acct-b (4/4) and acquire 1 worker lease on acct-a
      const bLeases: RuntimeLease[] = [];
      for (let i = 0; i < 4; i += 1) {
        const res = registry.acquire(makeCtx({ actorId: `b-${i}`, priorRuntimeId: 'acct-b', nowMs: now }));
        assert.equal(res.ok, true);
        if (res.ok) bLeases.push(res.lease);
      }
      const aAcq = registry.acquire(makeCtx({ actorId: 'a-victim', priorRuntimeId: 'acct-a', nowMs: now }));
      assert.equal(aAcq.ok, true);
      if (!aAcq.ok) return;

      // Settling a-victim with 429 while acct-b is 4/4 saturated must populate unavailableReason: 'all_at_capacity'
      const settled = aAcq.lease.settle({ kind: 'rate_limit_429', nowMs: now + 50 });
      assert.equal(settled.kind, 'rate_limit_429');
      if (settled.kind === 'rate_limit_429') {
        assert.equal(settled.hasHealthyCoDuty, true);
        assert.equal(settled.retryAfterMs, CO_DUTY_FAILOVER_RETRY_AFTER_MS);
        assert.equal(settled.unavailableReason, 'all_at_capacity');
      }

      // Free 1 slot on acct-b (3/4): direct recordRateLimit429 now sees free co-duty capacity (unavailableReason undefined)
      bLeases.pop()!.release();
      const withFreeSlot = registry.recordRateLimit429('acct-a', {
        nowMs: now + 100,
        probeContext: { actorId: 'a-victim', actorKind: 'worker' },
      });
      assert.equal(withFreeSlot.hasHealthyCoDuty, true);
      assert.equal(withFreeSlot.unavailableReason, undefined);

      for (const l of bLeases) l.release();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('5) supports bidirectional shifts[i].maxConcurrency overrides (4 -> 10 -> 3 -> 4), ScheduleWindowRotationPolicy root +1 overflow at 20/20 saturation, and 1000ms admission.lock contention tolerance', async () => {
    const tmpDir = makeTmpDir('leaf-i5196-cap-and-lock-');
    try {
      assert.equal(DEFAULT_ADMISSION_LOCK_TIMEOUT_MS, 1_000);

      // Startup static profiles have low maxConcurrency=4 (simulating static env startup cap=4)
      const profiles = makeProfiles(tmpDir, [
        { id: 'slot-alpha', cap: 4, weight: 1, port: 18211 },
        { id: 'slot-beta', cap: 4, weight: 1, port: 18212 },
      ]);
      // Shift schedule raises BOTH accounts bidirectionally from 4 -> 10 (hostMaxConcurrency=20)
      const expandSchedule: ShiftScheduleConfig = {
        version: 1,
        timezone: 'Asia/Shanghai',
        maxJitterMinutes: 0,
        hostMaxConcurrency: 20,
        shifts: [
          { runtimeId: 'slot-alpha', activeStart: '00:00', drainStart: '22:00', shiftEnd: '23:00', maxConcurrency: 10, weight: 50 },
          { runtimeId: 'slot-beta', activeStart: '00:00', drainStart: '22:00', shiftEnd: '23:00', maxConcurrency: 10, weight: 50 },
        ],
      };
      const now = cstMs('2026-12-12T10:00:00');
      const alerts: RuntimeRegistryAlert[] = [];
      const registry = new RuntimeRegistry({
        profiles,
        policy: new ScheduleWindowRotationPolicy(expandSchedule),
        dataDir: tmpDir,
        now: () => now,
        onAlert: (a) => alerts.push(a),
      });

      // Telemetry, snapshots, aggregate capabilities & getSaturatedAgentTypes must all reflect 10+10=20
      const snaps = registry.getSnapshots('agy', now);
      assert.equal(snaps.find((s) => s.profile.id === 'slot-alpha')?.profile.maxConcurrency, 10);
      assert.equal(snaps.find((s) => s.profile.id === 'slot-alpha')?.available, 10);
      assert.equal(registry.getRedactedTelemetry(now).runtimes.find((r) => r.id === 'slot-alpha')?.maxConcurrency, 10);
      assert.equal(registry.getAggregateCapabilities(now)[0]?.maxConcurrency, 20);

      // Acquire full 20 concurrent worker leases (10 on slot-alpha + 10 on slot-beta) with ZERO policy_runtime_error alerts!
      const activeLeases: RuntimeLease[] = [];
      for (let i = 0; i < 20; i += 1) {
        if (i === 8) {
          assert.equal(
            registry.getSaturatedAgentTypes().has('agy'),
            false,
            'getSaturatedAgentTypes must not mark agy saturated at startup cap 4+4=8 when shift cap is 10+10=20',
          );
        }
        const acq = registry.acquire(makeCtx({ actorId: `worker-20-${i}`, nowMs: now }));
        assert.equal(acq.ok, true, `worker #${i} must acquire up to 20 concurrent slots`);
        if (acq.ok) activeLeases.push(acq.lease);
      }
      assert.equal(activeLeases.filter((l) => l.runtime.id === 'slot-alpha').length, 10);
      assert.equal(activeLeases.filter((l) => l.runtime.id === 'slot-beta').length, 10);
      assert.equal(alerts.filter((a) => a.code === 'policy_runtime_error').length, 0);

      // At 20/20 saturation: 21st worker is blocked, while Master (actorKind='root') succeeds via ROOT_RESERVED_OVERFLOW_SLOTS (+1)!
      const worker21 = registry.acquire(makeCtx({ actorId: 'worker-overflow-blocked', nowMs: now }));
      assert.equal(worker21.ok, false);
      if (!worker21.ok) assert.equal(worker21.reason, 'all_at_capacity');

      // Test root sticky + protectedFromEviction (activeBackgroundTasks=1) at 20/20 saturation
      const rootOverflow = registry.acquire(
        makeCtx({
          actorId: 'agent1',
          actorKind: 'root',
          priorRuntimeId: 'slot-alpha',
          activeBackgroundTasks: 1,
          nowMs: now,
        }),
      );
      assert.equal(rootOverflow.ok, true, 'root must be admitted via +1 reserved overflow slot even when 20/20 workers are saturated');
      if (rootOverflow.ok) {
        assert.equal(rootOverflow.lease.runtime.id, 'slot-alpha');
        assert.equal(rootOverflow.lease.reason, 'sticky_hit');
        // While host is at 21/21 (20 workers + 1 root), a second concurrent root request is bounded
        const root22 = registry.acquire(makeCtx({ actorId: 'agent1-dup', actorKind: 'root', nowMs: now }));
        assert.equal(root22.ok, false);
        rootOverflow.lease.release();
      }

      for (const l of activeLeases) l.release();

      // Downward hot-reload (10 -> 3, below startup 4) and revert to DefaultFirstEnabledPolicy (-> startup 4)
      registry.setPolicy(
        new ScheduleWindowRotationPolicy({
          ...expandSchedule,
          shifts: [
            { runtimeId: 'slot-alpha', activeStart: '00:00', drainStart: '22:00', shiftEnd: '23:00', maxConcurrency: 3 },
            { runtimeId: 'slot-beta', activeStart: '00:00', drainStart: '22:00', shiftEnd: '23:00', maxConcurrency: 3 },
          ],
        }),
      );
      assert.equal(registry.getSnapshots('agy', now).find((s) => s.profile.id === 'slot-alpha')?.profile.maxConcurrency, 3);

      registry.setPolicy(new DefaultFirstEnabledPolicy());
      assert.equal(registry.getSnapshots('agy', now).find((s) => s.profile.id === 'slot-alpha')?.profile.maxConcurrency, 4);

      // Cross-process 250ms admission.lock contention (> old 100ms timeout, < new 1000ms timeout):
      // Spawn a short helper Node child that holds runtime-capacity/admission.lock for 250ms and verify acquire() succeeds cleanly!
      const lockPath = path.join(tmpDir, 'locks', 'runtime-capacity', 'admission.lock');
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      const platformIndexUrl = new URL('../../platform/src/index.ts', import.meta.url).href;
      const childScript = `
        import { withFileLockSync } from ${JSON.stringify(platformIndexUrl)};
        const lockFile = process.argv[1];
        withFileLockSync(lockFile, () => {
          process.stdout.write('LOCKED\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
        }, { timeoutMs: 2000, pollMs: 5 });
      `;
      const holder = spawn(process.execPath, ['--conditions=@leaf/source', '--input-type=module', '-e', childScript, lockPath], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      await new Promise<void>((resolve, reject) => {
        holder.once('error', reject);
        holder.stdout.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('LOCKED')) resolve();
        });
      });

      const contendedAcq = registry.acquire(makeCtx({ actorId: 'contended-worker', nowMs: now }));
      assert.equal(contendedAcq.ok, true, 'acquire() must tolerate 250ms cross-process admission.lock hold without throwing runtime_capacity_error');
      if (contendedAcq.ok) contendedAcq.lease.release();
      assert.equal(alerts.filter((a) => a.code === 'runtime_capacity_error').length, 0);

      await new Promise<void>((resolve) => holder.once('close', () => resolve()));

      // Also verify RuntimeCapacity.reserveCli tolerates 250ms cross-process lock hold
      const cliCap = RuntimeCapacity.forCli(path.join(tmpDir, 'settings.json'));
      const cliLockPath = path.join(tmpDir, 'locks', 'cli', 'runtime-capacity', 'admission.lock');
      fs.mkdirSync(path.dirname(cliLockPath), { recursive: true });
      const cliHolder = spawn(process.execPath, ['--conditions=@leaf/source', '--input-type=module', '-e', childScript, cliLockPath], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      await new Promise<void>((resolve, reject) => {
        cliHolder.once('error', reject);
        cliHolder.stdout.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('LOCKED')) resolve();
        });
      });
      const releaseCli = cliCap.reserveCli('agy', 20);
      assert.equal(typeof releaseCli, 'function', 'reserveCli() must tolerate 250ms cross-process lock hold');
      releaseCli?.();
      await new Promise<void>((resolve) => cliHolder.once('close', () => resolve()));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
