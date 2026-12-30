import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { assertProtocolHygiene } from '../../node/src/index.ts';
import {
  RuntimeRegistry,
  ScheduleWindowRotationPolicy,
  computeDailyTriangularJitterMinutes,
  type RuntimeLease,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type ShiftScheduleConfig,
} from '../src/index.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function makeFourAccountProfiles(rootDir: string): RuntimeProfile[] {
  const defs = [
    { id: 'rt-01', port: 18401, cap: 4 },
    { id: 'rt-02', port: 18402, cap: 5 },
    { id: 'rt-03', port: 18403, cap: 5 },
    { id: 'rt-04', port: 18404, cap: 5 },
  ];
  return defs.map((d) => {
    const seed = path.join(rootDir, `seed-${d.id}`);
    fs.mkdirSync(seed, { recursive: true });
    return {
      id: d.id,
      agentType: 'agy',
      enabled: true,
      seedHomeDir: seed,
      upstreamProxyUrl: `http://127.0.0.1:${d.port}`,
      maxConcurrency: d.cap,
      weight: 1,
    };
  });
}

function makeProductionShapeSchedule(jitterSeed = 'sim-72h-seed-v1'): ShiftScheduleConfig {
  return {
    version: 1,
    timezone: 'Asia/Shanghai',
    jitterSeed,
    maxJitterMinutes: 14,
    hostMaxConcurrency: 10,
    shifts: [
      { runtimeId: 'rt-01', activeStart: '02:00', drainStart: '12:30', shiftEnd: '13:30', maxConcurrency: 4 },
      { runtimeId: 'rt-02', activeStart: '08:00', drainStart: '18:30', shiftEnd: '19:30', maxConcurrency: 5 },
      { runtimeId: 'rt-03', activeStart: '14:00', drainStart: '00:30', shiftEnd: '01:30', maxConcurrency: 5 },
      { runtimeId: 'rt-04', activeStart: '20:00', drainStart: '06:30', shiftEnd: '07:30', maxConcurrency: 5 },
    ],
  };
}

describe('ScheduleWindowRotationPolicy: 72h (4,320-tick) 4-account staggered shift simulation', () => {
  it('maintains 1<=activeAccepting<=2, hostInFlight<=10, >=11.5h continuous rest/24h, and >=90% zero-waste coordinator handovers across 4,320 ticks', () => {
    const tmpDir = makeTmpDir('leaf-shift-72h-');
    try {
      const profiles = makeFourAccountProfiles(tmpDir);
      const schedule = makeProductionShapeSchedule('sim-72h-seed-v1');
      const startMs = Date.parse('2026-12-12T00:00:00+08:00');
      const TOTAL_TICKS = 72 * 60; // 4,320 ticks (1 minute per tick)

      let virtualNow = startMs;
      const policy = new ScheduleWindowRotationPolicy(schedule);
      const registry = new RuntimeRegistry({ profiles, policy, now: () => virtualNow });

      // Track per-runtime usage bitset per minute to verify continuous rest >= 11.5h in every 24h day
      const usedPerMinute = new Map<string, Uint8Array>();
      for (const p of profiles) usedPerMinute.set(p.id, new Uint8Array(TOTAL_TICKS));

      interface SimActor {
        id: string;
        role: 'coordinator' | 'persistent_worker';
        priorRuntimeId: string | null;
        priorSessionId: string | null;
        priorLastTurnAtMs: number | null;
        priorCompacted: boolean;
        intervalMin: number;
        durationMin: number;
        phaseOffset: number;
        busyUntilTick: number;
        lease: RuntimeLease | null;
      }

      // Realistic mixed workload:
      // - 3 coordinators : active sessions (5-12m cadence while warm, plus idle coordinator with 35m gaps)
      //   honoring <harness-shift-handover-hint> and periodic context-threshold compacts
      // - 4 persistent workers: moderate cadence
      // - Burst ephemeral workers spawned on busy ticks
      const actors: SimActor[] = [
        { id: 'coord-root', role: 'coordinator', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, intervalMin: 10, durationMin: 2, phaseOffset: 0, busyUntilTick: -1, lease: null },
        { id: 'coord-proj-1', role: 'coordinator', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, intervalMin: 14, durationMin: 2, phaseOffset: 5, busyUntilTick: -1, lease: null },
        { id: 'coord-proj-2', role: 'coordinator', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, intervalMin: 35, durationMin: 2, phaseOffset: 11, busyUntilTick: -1, lease: null },
        { id: 'worker-p1', role: 'persistent_worker', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, intervalMin: 10, durationMin: 2, phaseOffset: 2, busyUntilTick: -1, lease: null },
        { id: 'worker-p2', role: 'persistent_worker', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, intervalMin: 15, durationMin: 3, phaseOffset: 7, busyUntilTick: -1, lease: null },
        { id: 'worker-p3', role: 'persistent_worker', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, intervalMin: 20, durationMin: 2, phaseOffset: 13, busyUntilTick: -1, lease: null },
        { id: 'worker-p4', role: 'persistent_worker', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, intervalMin: 25, durationMin: 3, phaseOffset: 17, busyUntilTick: -1, lease: null },
      ];

      const ephemeralLeases: Array<{ releaseAtTick: number; lease: RuntimeLease }> = [];
      let minActiveAccepting = Number.POSITIVE_INFINITY;
      let maxActiveAccepting = 0;
      let peakHostInFlight = 0;
      let coordShiftHandovers = 0;
      let coordAllSwitches = 0;
      let coordZeroWasteHandovers = 0;
      let compactHintTriggeredCount = 0;

      for (let tick = 0; tick < TOTAL_TICKS; tick += 1) {
        virtualNow = startMs + tick * 60_000;

        // Release completed turns
        for (const a of actors) {
          if (a.lease && tick >= a.busyUntilTick) {
            a.lease.release();
            a.lease = null;
          }
        }
        for (let i = ephemeralLeases.length - 1; i >= 0; i -= 1) {
          if (tick >= ephemeralLeases[i]!.releaseAtTick) {
            ephemeralLeases[i]!.lease.release();
            ephemeralLeases.splice(i, 1);
          }
        }

        // Verify 1 <= activeAccepting <= 2 on EVERY SINGLE tick
        let activeAccepting = 0;
        for (const p of profiles) {
          const ev = policy.evaluateShiftState(p.id, virtualNow);
          if (ev.phase === 'ACTIVE') activeAccepting += 1;
        }
        minActiveAccepting = Math.min(minActiveAccepting, activeAccepting);
        maxActiveAccepting = Math.max(maxActiveAccepting, activeAccepting);
        assert.ok(
          activeAccepting >= 1 && activeAccepting <= 2,
          `Tick ${tick} (${new Date(virtualNow).toISOString()}): expected 1 <= activeAccepting <= 2, got ${activeAccepting}`,
        );

        // Dispatch scheduled actor turns
        for (const a of actors) {
          if (a.lease) continue;
          if ((tick + a.phaseOffset) % a.intervalMin !== 0) continue;
          const res = registry.acquire({
            agentType: 'agy',
            actorId: a.id,
            actorRole: a.role,
            priorRuntimeId: a.priorRuntimeId,
            priorSessionId: a.priorSessionId,
            priorLastTurnAtMs: a.priorLastTurnAtMs,
            priorCompacted: a.priorCompacted,
            nowMs: virtualNow,
          });
          if (!res.ok) continue;
          const lease = res.lease;
          if (a.role === 'coordinator' && lease.switchedRuntime) {
            coordAllSwitches += 1;
            if (
              lease.reason === 'handover_compact' ||
              lease.reason === 'handover_idle_expired' ||
              lease.reason === 'handover_hard_deadline'
            ) {
              coordShiftHandovers += 1;
            }
            if (lease.reason === 'handover_compact' || lease.reason === 'handover_idle_expired') {
              coordZeroWasteHandovers += 1;
            }
          }
          a.lease = lease;
          a.busyUntilTick = tick + a.durationMin;
          a.priorRuntimeId = lease.runtime.id;
          a.priorLastTurnAtMs = virtualNow;

          // When coordinator receives <harness-shift-handover-hint>, it compacts cleanly at end of turn
          if (a.role === 'coordinator' && lease.suggestCompactHint) {
            compactHintTriggeredCount += 1;
            a.priorCompacted = true;
            a.priorSessionId = null;
          } else {
            a.priorCompacted = false;
            a.priorSessionId = `sess-${a.id}-${lease.runtime.id}-${tick}`;
          }
        }

        // Inject bursty ephemeral commands every 30 minutes (up to 4 at once) to stress hostInFlight <= 10
        if (tick % 30 === 3) {
          for (let b = 0; b < 4; b += 1) {
            const res = registry.acquire({
              agentType: 'agy',
              actorId: `cmd-burst-${tick}-${b}`,
              actorKind: 'command',
              priorRuntimeId: null,
              priorSessionId: null,
              priorLastTurnAtMs: null,
              priorCompacted: false,
              nowMs: virtualNow,
            });
            if (res.ok) {
              ephemeralLeases.push({ releaseAtTick: tick + 2, lease: res.lease });
            }
          }
        }

        // Record in-flight stats and mark used minutes per runtime
        const snaps = registry.getSnapshots('agy', virtualNow);
        const hostInFlight = snaps.reduce((acc, s) => acc + s.inFlight, 0);
        peakHostInFlight = Math.max(peakHostInFlight, hostInFlight);
        assert.ok(hostInFlight <= 10, `Tick ${tick}: hostInFlight ${hostInFlight} exceeded cap 10`);
        for (const s of snaps) {
          assert.ok(s.inFlight <= s.profile.maxConcurrency, `Tick ${tick}: ${s.profile.id} inFlight exceeded cap`);
          if (s.inFlight > 0) usedPerMinute.get(s.profile.id)![tick] = 1;
        }

        // Spot-check protocol hygiene every 60 ticks
        if (tick % 60 === 0) {
          assertProtocolHygiene(registry.getAggregateCapabilities(virtualNow), `caps-tick-${tick}`);
        }
      }

      // Release any trailing leases
      for (const a of actors) a.lease?.release();
      for (const e of ephemeralLeases) e.lease.release();

      assert.equal(minActiveAccepting, 1);
      assert.equal(maxActiveAccepting, 2);
      assert.ok(peakHostInFlight >= 4 && peakHostInFlight <= 10, `expected meaningful concurrency <= 10, got ${peakHostInFlight}`);
      assert.ok(coordShiftHandovers >= 9, `expected >= 9 coordinator shift handovers across 72h, got ${coordShiftHandovers}`);
      assert.ok(compactHintTriggeredCount > 0, 'expected coordinator compact handover hints to fire');

      const shiftZeroWasteRatio = coordZeroWasteHandovers / coordShiftHandovers;
      assert.ok(
        shiftZeroWasteRatio >= 0.9,
        `expected >= 90% zero-waste coordinator shift handovers, got ${(shiftZeroWasteRatio * 100).toFixed(1)}% (${coordZeroWasteHandovers}/${coordShiftHandovers})`,
      );
      const totalZeroWasteRatio = coordZeroWasteHandovers / coordAllSwitches;
      assert.ok(
        totalZeroWasteRatio >= 0.9,
        `expected >= 90% zero-waste across all coordinator switches, got ${(totalZeroWasteRatio * 100).toFixed(1)}% (${coordZeroWasteHandovers}/${coordAllSwitches})`,
      );

      // Verify EVERY runtime had >= 11.5h (690 consecutive minutes) continuous rest in EVERY 24h cycle across 72h.
      // Check all interior rest intervals (between shifts) AND the circular wrap-around (trailing + leading) rest!
      for (const p of profiles) {
        const usage = usedPerMinute.get(p.id)!;
        const fullRestRuns: number[] = [];
        let leadingRest = 0;
        let idx = 0;
        while (idx < TOTAL_TICKS && usage[idx] === 0) {
          leadingRest += 1;
          idx += 1;
        }
        let curRun = 0;
        for (; idx < TOTAL_TICKS; idx += 1) {
          if (usage[idx] === 0) {
            curRun += 1;
          } else {
            if (curRun >= 60) fullRestRuns.push(curRun);
            curRun = 0;
          }
        }
        const trailingRest = curRun;
        // Wrap-around rest (split by t=0 / t=72h midnight boundary)
        const wrappedBoundaryRest = leadingRest + trailingRest;
        if (wrappedBoundaryRest >= 60) fullRestRuns.push(wrappedBoundaryRest);

        assert.ok(
          fullRestRuns.length >= 3,
          `${p.id}: expected 3 daily rest cycles across 72h, got ${fullRestRuns.length} (${fullRestRuns.join(', ')})`,
        );
        for (let i = 0; i < fullRestRuns.length; i += 1) {
          assert.ok(
            fullRestRuns[i]! >= 690,
            `${p.id} rest cycle #${i + 1}: expected >= 690 min (11.5h) continuous rest, got ${fullRestRuns[i]} min`,
          );
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('guarantees deterministic restart invariance across fresh policy/registry instances and triangular jitter bounds [-14, +14]', () => {
    const tmpDir = makeTmpDir('leaf-shift-det-');
    try {
      const profiles = makeFourAccountProfiles(tmpDir);
      const schedule = makeProductionShapeSchedule('determinism-seed-42');

      // Verify jitter bounds across 30 days x 4 runtimes x 3 edges
      for (let d = 1; d <= 30; d += 1) {
        const dateStr = `2026-12-${String(d).padStart(2, '0')}`;
        for (const p of profiles) {
          for (const edge of ['activeStart', 'drainStart', 'shiftEnd'] as const) {
            const j1 = computeDailyTriangularJitterMinutes('determinism-seed-42', p.id, dateStr, edge, 14);
            const j2 = computeDailyTriangularJitterMinutes('determinism-seed-42', p.id, dateStr, edge, 14);
            assert.equal(j1, j2, 'jitter must be deterministic');
            assert.ok(j1 >= -14 && j1 <= 14, `jitter ${j1} out of [-14, +14]`);
          }
        }
      }

      // Two independently constructed instances must produce identical shift evaluations and HRW routing at arbitrary ticks
      const p1 = new ScheduleWindowRotationPolicy(schedule);
      const p2 = new ScheduleWindowRotationPolicy(schedule);
      const r1 = new RuntimeRegistry({ profiles, policy: p1 });
      const r2 = new RuntimeRegistry({ profiles, policy: p2 });

      const sampleTimes = [
        Date.parse('2026-12-12T02:15:00+08:00'),
        Date.parse('2026-12-12T10:30:00+08:00'),
        Date.parse('2026-12-13T15:45:00+08:00'),
        Date.parse('2026-12-14T22:10:00+08:00'),
      ];
      for (const ts of sampleTimes) {
        for (const prof of profiles) {
          assert.deepEqual(p1.evaluateShiftState(prof.id, ts), p2.evaluateShiftState(prof.id, ts));
        }
        for (const actorId of ['root', 'proj-alpha', 'proj-beta', 'w-1', 'w-2']) {
          const a1 = r1.acquire({
            agentType: 'agy', actorId, actorKind: 'root',
            priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: ts,
          });
          const a2 = r2.acquire({
            agentType: 'agy', actorId, actorKind: 'root',
            priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: ts,
          });
          assert.equal(a1.ok, a2.ok);
          if (a1.ok && a2.ok) {
            assert.equal(a1.lease.runtime.id, a2.lease.runtime.id);
            assert.equal(a1.lease.reason, a2.lease.reason);
            a1.lease.release();
            a2.lease.release();
          }
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles simultaneous all-on-duty 429 emergency standby wake (TTL 30m, 15m-deduped alert) and clean auto-release on recovery', () => {
    const tmpDir = makeTmpDir('leaf-shift-emg-');
    try {
      const profiles = makeFourAccountProfiles(tmpDir);
      const alerts: RuntimeRegistryAlert[] = [];
      let now = Date.parse('2026-12-12T04:00:00+08:00'); // rt-04 (20:00-06:30) and rt-01 (02:00-12:30) are ACTIVE; rt-02 ended 19:30 (8.5h rest) vs rt-03 ended 01:30 (2.5h rest)
      const policy = new ScheduleWindowRotationPolicy({
        ...makeProductionShapeSchedule('emg-seed'),
        maxJitterMinutes: 0,
      });
      const registry = new RuntimeRegistry({ profiles, policy, now: () => now, onAlert: (a) => alerts.push(a) });

      // Both on-duty runtimes hit 429 for 20 minutes (> 90s)
      registry.recordRateLimit429('rt-01', { retryAfterMs: 20 * 60_000, nowMs: now });
      registry.recordRateLimit429('rt-04', { retryAfterMs: 20 * 60_000, nowMs: now });

      // Wakes most-rested rt-02 (8.5h rest > rt-03's 2.5h rest)
      const em1 = registry.acquire({
        agentType: 'agy', actorId: 'coord-urgent', actorKind: 'root',
        priorRuntimeId: 'rt-01', priorSessionId: 's-1', priorLastTurnAtMs: now - 10_000, priorCompacted: false, nowMs: now,
      });
      assert.equal(em1.ok, true);
      if (em1.ok) {
        assert.equal(em1.lease.runtime.id, 'rt-02');
        assert.equal(em1.lease.emergencyStandby, true);
        assert.equal(em1.lease.switchedRuntime, true);
        em1.lease.release();
      }
      assert.equal(alerts.filter((a) => a.code === 'emergency_standby_activated').length, 1);

      // 10 minutes later: alert is still deduped (< 15m), standby stays active on rt-02
      now += 10 * 60_000;
      const em2 = registry.acquire({
        agentType: 'agy', actorId: 'coord-urgent-2', actorKind: 'root',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
      });
      assert.equal(em2.ok, true);
      if (em2.ok) {
        assert.equal(em2.lease.runtime.id, 'rt-02');
        assert.equal(em2.lease.emergencyStandby, true);
        em2.lease.release();
      }
      assert.equal(alerts.filter((a) => a.code === 'emergency_standby_activated').length, 1);

      // 11 minutes later (total 21m > 20m cooldown): on-duty rt-01 & rt-04 recovered -> emergency standby auto-releases!
      now += 11 * 60_000;
      const postRec = registry.acquire({
        agentType: 'agy', actorId: 'coord-post', actorKind: 'root',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
      });
      assert.equal(postRec.ok, true);
      if (postRec.ok) {
        assert.ok(postRec.lease.runtime.id === 'rt-01' || postRec.lease.runtime.id === 'rt-04');
        assert.equal(postRec.lease.emergencyStandby, false);
        postRec.lease.release();
      }
      assert.equal(policy.getEmergencyStandbyState(now), null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('balances fresh bursts across co-duty ACTIVE shifts by weighted least load without saturating busy sticky slots', () => {
    const tmpDir = makeTmpDir('leaf-shift-fresh-balance-');
    try {
      const profiles = makeFourAccountProfiles(tmpDir);
      // At 10:00 CST with zero jitter: rt-01 (cap 4) and rt-02 (cap 5) are both ACTIVE.
      const now = Date.parse('2026-12-12T10:00:00+08:00');
      const policy = new ScheduleWindowRotationPolicy({
        ...makeProductionShapeSchedule('fresh-balance-seed'),
        maxJitterMinutes: 0,
      });
      const registry = new RuntimeRegistry({ profiles, policy, now: () => now });

      // Two sticky actors already occupy rt-01 (2/4), while rt-02 is idle (0/5).
      const stickyLeases: RuntimeLease[] = [];
      for (const id of ['coord-1', 'worker-1']) {
        const res = registry.acquire({
          agentType: 'agy', actorId: id, actorKind: 'worker',
          priorRuntimeId: 'rt-01', priorSessionId: `s-${id}`, priorLastTurnAtMs: now - 60_000, priorCompacted: false, nowMs: now,
        });
        assert.equal(res.ok, true);
        if (res.ok) {
          assert.equal(res.lease.runtime.id, 'rt-01');
          stickyLeases.push(res.lease);
        }
      }

      // Burst of 4 fresh ephemeral commands must fill idle rt-02 first rather than saturating rt-01 (4/4).
      const burstLeases: RuntimeLease[] = [];
      for (let b = 0; b < 4; b += 1) {
        const res = registry.acquire({
          agentType: 'agy', actorId: `cmd-burst-overlap-${b}`, actorKind: 'command',
          priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
        });
        assert.equal(res.ok, true);
        if (res.ok) burstLeases.push(res.lease);
      }
      const snaps = registry.getSnapshots('agy', now);
      const rt01 = snaps.find((s) => s.profile.id === 'rt-01')!;
      const rt02 = snaps.find((s) => s.profile.id === 'rt-02')!;
      assert.ok(rt01.inFlight < rt01.profile.maxConcurrency, `expected rt-01 to retain headroom, got ${rt01.inFlight}/${rt01.profile.maxConcurrency}`);
      assert.equal(rt02.inFlight, 3);
      assert.equal(rt01.inFlight, 3);

      for (const l of burstLeases) l.release();
      for (const l of stickyLeases) l.release();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
