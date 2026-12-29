import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createTurnWatchdog, DEFAULT_TURN_TIMEOUT_POLICY } from '../src/turn-watchdog.ts';

const sleep = 4 * 60 * 60 * 1000;
const policy = { ...DEFAULT_TURN_TIMEOUT_POLICY, setupTimeoutMs: 3_000, idleNoOutputTimeoutMs: 4_000, hardTurnTimeoutMs: 5_000 };

for (const [reason, limit] of [['setup_no_output', 3_000], ['no_output', 4_000], ['hard_limit', 5_000]] as const) {
  it(`excludes four hours of standby from ${reason} and preserves the remaining budget`, t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
    let jump = 0;
    const fired: string[] = [];
    const wd = createTurnWatchdog(policy, reason => fired.push(reason), {
      standbyClock: { nowMs: () => Date.now() + jump, cpuMs: () => 1 },
    });
    if (reason === 'no_output') wd.onActivity();
    if (reason === 'hard_limit') wd.onToolStart('call');
    t.mock.timers.tick(1_000);
    jump += sleep;
    t.mock.timers.tick(1_000);
    wd.notifySystemWake(sleep); // duplicate host notification after the heartbeat
    t.mock.timers.tick(limit - 2_001);
    assert.deepEqual(fired, []);
    t.mock.timers.tick(1);
    assert.deepEqual(fired, ['turn_timeout:' + reason]);
    wd.dispose();
  });
}

it('re-arms a hard deadline delivered first on resume and accounts for a second explicit wake', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let now = 0;
  const fired: string[] = [];
  const wd = createTurnWatchdog({ ...policy, hardTurnTimeoutMs: 1_500 }, reason => fired.push(reason), {
    checkIntervalMs: 1_000, standbyClock: { nowMs: () => now, cpuMs: () => 0 },
  });
  now = sleep + 250;
  wd.notifySystemWake(sleep);
  t.mock.timers.tick(1_000);
  now += sleep + 500;
  t.mock.timers.tick(500);
  assert.deepEqual(fired, []);
  now += 250;
  t.mock.timers.tick(250);
  assert.deepEqual(fired, ['turn_timeout:hard_limit']);
  wd.dispose();
});

it('charges an event-loop stall with sustained CPU to the hard limit', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let now = 0;
  const wd = createTurnWatchdog(policy, () => {}, { standbyClock: { nowMs: () => now, cpuMs: () => now } });
  now = 20_000;
  t.mock.timers.tick(1_000);
  assert.equal(wd.getTimedOutReason(), 'turn_timeout:hard_limit');
  wd.dispose();
});
