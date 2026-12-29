import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_GRACE_DISCONNECT_MS,
  LeaseStateMachine,
  type LeaseTransitionEvent,
} from '../src/index.ts';

describe('@leaf/node LeaseStateMachine', () => {
  it('handles short network drop (< 90s) -> grace_disconnected -> reconnect without failure', () => {
    let now = 1_000_000;
    const transitions: LeaseTransitionEvent[] = [];
    const sm = new LeaseStateMachine({
      graceDisconnectMs: DEFAULT_GRACE_DISCONNECT_MS,
      now: () => now,
      disableRealTimers: true,
    });
    sm.onTransition((ev) => transitions.push(ev));

    const assigned = sm.assignTurn('turn-1', 'node-a');
    assert.equal(assigned.ok, true);
    if (!assigned.ok) return;
    assert.equal(assigned.lease.leaseEpoch, 1);
    assert.equal(assigned.lease.state, 'connected');
    assert.equal(assigned.lease.outcome, undefined);

    now += 10_000;
    const dropped = sm.onNodeDisconnected('node-a');
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0]!.state, 'grace_disconnected');
    assert.equal(dropped[0]!.outcome, undefined);

    now += 45_000;
    assert.deepEqual(sm.advanceTime(now), []);
    const dupAttempt = sm.assignTurn('turn-1', 'node-b');
    assert.equal(dupAttempt.ok, false);
    if (!dupAttempt.ok) assert.equal(dupAttempt.reason, 'already_active');

    now += 5_000;
    const reconciled = sm.reconcileNodeHandshake('node-a', [{ turnId: 'turn-1', leaseEpoch: 1 }]);
    assert.deepEqual(reconciled.directives, [{ turnId: 'turn-1', leaseEpoch: 1, action: 'continue' }]);
    assert.deepEqual(reconciled.continuedTurnIds, ['turn-1']);
    assert.deepEqual(reconciled.staleTurnIds, []);
    assert.deepEqual(reconciled.missingTurnIds, []);

    const lease = sm.getLease('turn-1')!;
    assert.equal(lease.state, 'connected');
    assert.equal(lease.outcome, undefined);

    const completed = sm.completeTurn('turn-1', 'node-a', 1, 'ok');
    assert.equal(completed.accepted, true);
    assert.equal(sm.getLease('turn-1')?.state, 'completed');
    assert.equal(sm.getLease('turn-1')?.outcome, 'ok');
    assert.deepEqual(
      transitions.map((t) => `${t.from ?? 'none'}->${t.to}`),
      ['none->connected', 'connected->grace_disconnected', 'grace_disconnected->connected', 'connected->completed'],
    );
    sm.dispose();
  });

  it('transitions prolonged offline (>= 90s or lid-close) to waiting_node without marking failed', () => {
    let now = 2_000_000;
    const sm = new LeaseStateMachine({
      graceDisconnectMs: DEFAULT_GRACE_DISCONNECT_MS,
      now: () => now,
      disableRealTimers: true,
    });

    assert.equal(sm.assignTurn('turn-lid', 'node-laptop').ok, true);
    now += 1_000;
    sm.onNodeDisconnected('node-laptop');
    assert.equal(sm.getLease('turn-lid')?.state, 'grace_disconnected');

    now += DEFAULT_GRACE_DISCONNECT_MS;
    const promoted = sm.advanceTime(now);
    assert.equal(promoted.length, 1);
    assert.equal(promoted[0]!.state, 'waiting_node');
    assert.equal(promoted[0]!.outcome, undefined);

    const dup = sm.assignTurn('turn-lid', 'node-other');
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.reason, 'already_active');

    now += 20 * 60_000;
    const recon = sm.reconcileNodeHandshake('node-laptop', [{ turnId: 'turn-lid', leaseEpoch: 1 }]);
    assert.deepEqual(recon.directives, [{ turnId: 'turn-lid', leaseEpoch: 1, action: 'continue' }]);
    assert.equal(sm.getLease('turn-lid')?.state, 'connected');

    assert.equal(sm.assignTurn('turn-sleep', 'node-laptop').ok, true);
    const waiting = sm.onNodeProlongedOffline('node-laptop');
    assert.equal(waiting.find((r) => r.turnId === 'turn-sleep')?.state, 'waiting_node');
    assert.equal(sm.getLease('turn-sleep')?.outcome, undefined);
    sm.dispose();
  });

  it('cancels stale epochs on reconnect, enforces monotonic leaseEpoch, and checks expectedNodeId', () => {
    const sm = new LeaseStateMachine({ disableRealTimers: true });

    const first = sm.assignTurn('turn-mono', 'node-a');
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.lease.leaseEpoch, 1);

    // Wrong expectedNodeId is rejected
    const wrongNodeCancel = sm.cancelTurn('turn-mono', 'nack', 1, undefined, 'node-b');
    assert.equal(wrongNodeCancel.cancelled, false);
    if (!wrongNodeCancel.cancelled) assert.equal(wrongNodeCancel.reason, 'node_mismatch');

    const cancelled = sm.cancelTurn('turn-mono', 'operator_cancelled', 1, undefined, 'node-a');
    assert.equal(cancelled.cancelled, true);

    const second = sm.assignTurn('turn-mono', 'node-b');
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.lease.leaseEpoch, 2);

    const staleRecon = sm.reconcileNodeHandshake('node-a', [
      { turnId: 'turn-mono', leaseEpoch: 1 },
      { turnId: 'turn-unknown', leaseEpoch: 1 },
    ]);
    assert.equal(staleRecon.directives.length, 2);
    assert.equal(staleRecon.directives[0]!.action, 'cancel_stale');
    assert.equal(staleRecon.directives[1]!.action, 'cancel_stale');

    assert.equal(sm.completeTurn('turn-mono', 'node-a', 1, 'ok').accepted, false);
    const liveComplete = sm.completeTurn('turn-mono', 'node-b', 2, 'error');
    assert.equal(liveComplete.accepted, true);
    assert.equal(sm.getLease('turn-mono')?.outcome, 'error');

    const afterComplete = sm.assignTurn('turn-mono', 'node-b');
    assert.equal(afterComplete.ok, false);
    if (!afterComplete.ok) assert.equal(afterComplete.reason, 'already_completed');
    sm.dispose();
  });

  it('evicts oldest terminal leases cleanly when exceeding maxTerminalLeases without touching active leases', () => {
    const sm = new LeaseStateMachine({ disableRealTimers: true, maxTerminalLeases: 2 });
    sm.assignTurn('active-1', 'node-a');
    for (let i = 1; i <= 4; i += 1) {
      sm.assignTurn(`done-${i}`, 'node-a');
      sm.completeTurn(`done-${i}`, 'node-a', 1, 'ok');
    }
    assert.ok(sm.getLease('active-1') !== null);
    assert.equal(sm.getLease('done-1'), null);
    assert.equal(sm.getLease('done-2'), null);
    assert.ok(sm.getLease('done-3') !== null);
    assert.ok(sm.getLease('done-4') !== null);
    sm.dispose();
  });

  it('fires real grace timer to promote grace_disconnected -> waiting_node', async () => {
    const sm = new LeaseStateMachine({ graceDisconnectMs: 35 });
    try {
      assert.equal(sm.assignTurn('turn-timer', 'node-t').ok, true);
      const waitingPromise = new Promise<LeaseTransitionEvent>((resolve) => {
        sm.onTransition((ev) => {
          if (ev.turnId === 'turn-timer' && ev.to === 'waiting_node') resolve(ev);
        });
      });
      sm.onNodeDisconnected('node-t');
      assert.equal(sm.getLease('turn-timer')?.state, 'grace_disconnected');

      const ev = await waitingPromise;
      assert.equal(ev.from, 'grace_disconnected');
      assert.equal(ev.to, 'waiting_node');
      assert.equal(sm.getLease('turn-timer')?.outcome, undefined);
    } finally {
      sm.dispose();
    }
  });
});
