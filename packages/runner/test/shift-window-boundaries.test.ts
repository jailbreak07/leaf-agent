import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RuntimeSnapshot } from '../src/runtime-registry.ts';
import { ScheduleWindowRotationPolicy } from '../src/shift-rotation-policy.ts';

function snapshot(id: string, inFlight = 0): RuntimeSnapshot {
  return {
    profile: { id, agentType: 'codex', enabled: true, seedHomeDir: id, weight: 1, maxConcurrency: 1 },
    state: 'active', inFlight, available: 1 - inFlight, cooldownUntil: null, consecutive429s: 0,
    lastUsedAt: null, last429At: null, haltedAt: null, haltReason: null, haltErrorCode: null,
  };
}

test('a new shift accepts work during the previous shift’s grace period', () => {
  const policy = new ScheduleWindowRotationPolicy({
    timezone: 'UTC', maxJitterMinutes: 0,
    shifts: [
      { runtimeId: 'a', activeStart: '08:00', drainStart: '07:00', shiftEnd: '07:50' },
      { runtimeId: 'b', activeStart: '07:00', drainStart: '12:00', shiftEnd: '13:00' },
    ],
  });
  const select = (nowMs: number, busy = 0) => policy.select([snapshot('a', busy), snapshot('b', 1)], {
    actorKind: 'worker', actorId: 'x', agentType: 'codex', nowMs,
    priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false,
  });
  const start = Date.parse('2026-12-19T08:00Z');
  assert.equal(policy.evaluateShiftState('a', start - 1).phase, 'DRAIN_OVERFLOW');
  assert.equal(select(start - 1).reason, 'all_at_capacity');
  for (const nowMs of [start, start + 19 * 60_000, start + 20 * 60_000]) {
    const state = policy.evaluateShiftState('a', nowMs);
    assert.equal(state.phase, 'ACTIVE');
    assert.equal(state.window?.localDate, '2026-12-19');
    const pick = select(nowMs);
    assert.ok(pick.ok);
    assert.equal(pick.runtime.id, 'a');
    assert.equal(pick.reason, 'fresh_assign');
    assert.equal(select(nowMs, 1).reason, 'all_at_capacity');
  }
});

test('coordinator grace and rest use elapsed time across the New York spring gap', () => {
  const policy = new ScheduleWindowRotationPolicy({
    timezone: 'America/New_York', maxJitterMinutes: 0,
    shifts: [
      { runtimeId: 'a', activeStart: '00:00', drainStart: '01:30', shiftEnd: '01:50' },
      { runtimeId: 'b', activeStart: '00:00', drainStart: '07:00', shiftEnd: '08:00' },
    ],
  });
  const end = Date.parse('2026-03-08T06:50Z');
  for (const minutes of [9, 10, 29, 30, 70]) {
    const nowMs = end + minutes * 60_000;
    const state = policy.evaluateShiftState('a', nowMs);
    const pick = policy.select([snapshot('a'), snapshot('b')], {
      actorKind: 'root', actorId: 'x', agentType: 'codex', nowMs, priorRuntimeId: 'a',
      priorSessionId: 's', priorLastTurnAtMs: nowMs - 1000, priorCompacted: false,
    });
    assert.ok(pick.ok);
    if (minutes < 30) {
      assert.equal(state.phase, 'DRAIN_OVERFLOW');
      assert.equal(state.window?.shiftEndMs, end);
      assert.equal(pick.runtime.id, 'a');
      assert.equal(pick.reason, 'sticky_drain_grace');
    } else {
      assert.equal(state.phase, 'RESTING');
      assert.equal(state.restedMs, minutes * 60_000);
      assert.equal(pick.runtime.id, 'b');
      assert.equal(pick.reason, 'handover_hard_deadline');
    }
  }
});

test('New York shift edges stay fixed when the clock skips or repeats an hour', () => {
  for (const [date, drainStart, drainUtc, endUtc] of [
    ['2026-03-08', '02:15', '07:15', '08:00'],
    ['2026-11-01', '01:15', '05:15', '09:00'],
  ] as const) {
    const policy = new ScheduleWindowRotationPolicy({
      timezone: 'America/New_York', maxJitterMinutes: 0,
      shifts: [{ runtimeId: 'a', activeStart: '00:00', drainStart, shiftEnd: '04:00' }],
    });
    for (const time of ['05:10', '07:30']) {
      const { window } = policy.evaluateShiftState('a', Date.parse(`${date}T${time}Z`));
      assert.equal(window?.drainStartMs, Date.parse(`${date}T${drainUtc}Z`));
      assert.equal(window?.shiftEndMs, Date.parse(`${date}T${endUtc}Z`));
    }
  }
});
