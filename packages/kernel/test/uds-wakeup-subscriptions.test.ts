import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type KernelNotify } from '../src/index.ts';
import { getWakeupSubscriberCounts } from '../src/protocol/rpc-dispatcher.ts';
import { sleep, startTestKernel, waitFor } from './helpers.ts';

interface WakeupNotify {
  event: 'wakeup';
  actorId: string;
  reason?: string;
  inboxSeq?: number;
}

function collectWakeups(notifies: KernelNotify[], actorId?: string): WakeupNotify[] {
  return notifies.filter(
    (n): n is KernelNotify & WakeupNotify =>
      n.event === 'wakeup' && (actorId === undefined || n.actorId === actorId),
  );
}

describe('Kernel UDS routine ready wakeups & counterexample invariants', () => {
  it('pushes routine ready wakeups ONLY to runner.hello connections, keeps turn.acquire/live.subscribe recovery-only, coalesces recovery precedence, and unregisters on runner.drain', async () => {
    const k = await startTestKernel({
      prefix: 'leaf-i5267-tiers-',
      serverOptions: { groupCommitMs: 1, logStream: { write: () => {} } },
    });

    try {
      const runnerConn = await k.connectClient();
      const acquireOnlyConn = await k.connectClient();
      const liveOnlyConn = await k.connectClient();

      const runnerNotifies: KernelNotify[] = [];
      const acquireOnlyNotifies: KernelNotify[] = [];
      const liveOnlyNotifies: KernelNotify[] = [];
      runnerConn.onNotify((n) => runnerNotifies.push(n));
      acquireOnlyConn.onNotify((n) => acquireOnlyNotifies.push(n));
      liveOnlyConn.onNotify((n) => liveOnlyNotifies.push(n));

      for (const actor of [
        { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test' },
        { id: 'standalone-w', kind: 'worker', name: 'Standalone', status: 'idle', model: 'mock/test' },
      ]) {
        await k.client.request({ op: 'actor.upsert', actor });
      }

      // Register 3 distinct subscriber tiers
      await runnerConn.request({ op: 'runner.hello', runnerId: 'runner-1', maxConcurrency: 4 });
      await liveOnlyConn.request({ op: 'live.subscribe' });
      const acqStandalone = await acquireOnlyConn.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'standalone-w',
        turnId: 't-standalone-1',
      });
      assert.equal(acqStandalone.ok, true);
      await acquireOnlyConn.request({
        op: 'turn.release',
        actorId: 'standalone-w',
        turnId: 't-standalone-1',
        leaseEpoch: acqStandalone.leaseEpoch,
      });

      runnerNotifies.length = 0;
      acquireOnlyNotifies.length = 0;
      liveOnlyNotifies.length = 0;

      // 1. Routine `--read now` inbox wakeup: delivered to runner.hello ONLY, never to acquireOnly / liveOnly
      const post1 = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'chat',
          readUrgency: 'now',
          payload: { text: 'hello master' },
        },
      });
      await waitFor(() => collectWakeups(runnerNotifies, 'agent1').length === 1, 1_500, 'runner wakeup on now post');
      await sleep(50);

      const r1Wakeups = collectWakeups(runnerNotifies, 'agent1');
      assert.equal(r1Wakeups.length, 1);
      assert.equal(r1Wakeups[0]!.reason, 'inbox');
      assert.equal(r1Wakeups[0]!.inboxSeq, post1.inboxSeq);
      assert.equal(
        collectWakeups(acquireOnlyNotifies).length,
        0,
        'standalone turn.acquire client MUST NOT receive routine inbox wakeups',
      );
      assert.equal(
        collectWakeups(liveOnlyNotifies).length,
        0,
        'live.subscribe client MUST NOT receive routine inbox wakeups',
      );

      // 2. Recovery wakeup (actor.hold -> actor.resume with undrained inbox):
      //    execActorResume emits scheduler 'inbox' AND rpc-dispatcher enqueues 'actor_resumed' in the same commit;
      //    coalescing MUST preserve 'actor_resumed' (recovery precedence) and deliver to ALL 3 tiers.
      await k.client.request({ op: 'actor.hold', actorId: 'agent1', reason: 'manual_pause' });
      runnerNotifies.length = 0;
      acquireOnlyNotifies.length = 0;
      liveOnlyNotifies.length = 0;

      await k.client.request({ op: 'actor.resume', actorId: 'agent1' });
      await waitFor(
        () =>
          collectWakeups(runnerNotifies, 'agent1').length >= 1 &&
          collectWakeups(acquireOnlyNotifies, 'agent1').length >= 1 &&
          collectWakeups(liveOnlyNotifies, 'agent1').length >= 1,
        1_500,
        'all tiers receive recovery wakeup',
      );
      await sleep(40);

      assert.deepEqual(
        collectWakeups(runnerNotifies, 'agent1').map((w) => w.reason),
        ['actor_resumed'],
        'same-commit inbox + actor_resumed must coalesce into a single actor_resumed notify',
      );
      assert.deepEqual(
        collectWakeups(acquireOnlyNotifies, 'agent1').map((w) => w.reason),
        ['actor_resumed'],
      );
      assert.deepEqual(
        collectWakeups(liveOnlyNotifies, 'agent1').map((w) => w.reason),
        ['actor_resumed'],
      );

      // 3. runner.drain unregisters runnerConn from routine UDS wakeups
      await runnerConn.request({ op: 'runner.drain' });
      runnerNotifies.length = 0;
      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'standalone-w',
          senderId: 'agent1',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'after drain' },
        },
      });
      await sleep(60);
      assert.equal(
        collectWakeups(runnerNotifies).length,
        0,
        'draining runner connection must stop receiving routine wakeups',
      );
    } finally {
      await k.cleanup();
    }
  });

  it('strictly preserves --read next, unmatured --read soon, future deliverAt, conditional wait, and held/draining silence while waking immediately on wave-flushed soon, matured soon, due timer, and turn_released_pending_inbox', async () => {
    const k = await startTestKernel({
      prefix: 'leaf-i5267-counterexamples-',
      serverOptions: { groupCommitMs: 1, logStream: { write: () => {} } },
    });

    try {
      const runnerConn = await k.connectClient();
      const runnerNotifies: KernelNotify[] = [];
      runnerConn.onNotify((n) => runnerNotifies.push(n));
      await runnerConn.request({ op: 'runner.hello', runnerId: 'runner-cx', maxConcurrency: 4 });

      for (const actor of [
        { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test' },
        { id: 'w-done', kind: 'worker', name: 'WDone', parentId: 'agent1', projectId: 'agent1', status: 'exited', model: 'mock/test' },
        { id: 'w-busy', kind: 'worker', name: 'WBusy', parentId: 'agent1', projectId: 'agent1', status: 'idle', model: 'mock/test' },
        { id: 'w-turn', kind: 'worker', name: 'WTurn', parentId: 'agent1', projectId: 'agent1', status: 'idle', model: 'mock/test' },
      ]) {
        await k.client.request({ op: 'actor.upsert', actor });
      }

      // Hold a real active turn on sibling worker w-busy so the wave is genuinely in flight
      const acqBusy = await k.client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'w-busy',
        turnId: 't-w-busy-1',
      });
      assert.equal(acqBusy.ok, true);
      runnerNotifies.length = 0;

      // Counterexample A: `--read next` NEVER emits a UDS wakeup for an idle actor
      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'w-done',
          kind: 'message',
          readUrgency: 'next',
          payload: { text: 'passive deposit' },
        },
      });
      await sleep(70);
      assert.equal(collectWakeups(runnerNotifies, 'agent1').length, 0, '--read next must emit 0 UDS wakeups');

      // Counterexample B: unmatured `--read soon` (30m default window, sibling worker w-busy still active) NEVER emits early UDS wakeup
      const soonWavePost = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'w-done',
          kind: 'message',
          readUrgency: 'soon',
          payload: { text: 'batched worker report 1/2' },
        },
      });
      await sleep(70);
      assert.equal(
        collectWakeups(runnerNotifies, 'agent1').length,
        0,
        'unmatured --read soon with active sibling worker must emit 0 UDS wakeups',
      );

      // Counterexample C: once the last active worker in the wave exits and releases its turn,
      // onWorkerTurnReleased flushes `$._soonFlushedAt` and immediately pushes UDS 'inbox' wakeup!
      await k.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-busy',
          turnId: 't-w-busy-1',
          leaseEpoch: acqBusy.leaseEpoch,
          actorStatus: 'exited',
          idempotencyKey: 'idem-w-busy-1',
          turnAttemptSettlement: { status: 'completed' },
        },
      });
      await k.client.request({
        op: 'turn.release',
        actorId: 'w-busy',
        turnId: 't-w-busy-1',
        leaseEpoch: acqBusy.leaseEpoch,
      });
      await waitFor(
        () => collectWakeups(runnerNotifies, 'agent1').length === 1,
        1_500,
        'wave-flushed --read soon emits UDS wakeup immediately',
      );
      assert.equal(collectWakeups(runnerNotifies, 'agent1')[0]!.reason, 'inbox');
      assert.equal(collectWakeups(runnerNotifies, 'agent1')[0]!.inboxSeq, soonWavePost.inboxSeq);

      // Drain agent1 inbox to reset for matured `soon` timer & future `deliverAt` tests
      await k.client.request({ op: 'inbox.drain', ownerActorId: 'agent1', seqs: [soonWavePost.inboxSeq] });
      k.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'agent1' AND drained_at IS NULL`).run(Date.now());
      runnerNotifies.length = 0;

      // Counterexample D: `--read soon` timer maturation (silence during window -> immediate UDS 'timer' wakeup upon maturity)
      k.server.timers.setSoonWakeupDelayMs(130);
      const soonTimerPost = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'w-done',
          kind: 'message',
          readUrgency: 'soon',
          payload: { text: 'timed soon batch' },
        },
      });
      await sleep(55);
      assert.equal(
        collectWakeups(runnerNotifies, 'agent1').length,
        0,
        'unmatured --read soon must remain silent before soonWakeupDelayMs',
      );
      await waitFor(
        () => collectWakeups(runnerNotifies, 'agent1').some((w) => w.reason === 'timer'),
        1_500,
        'matured --read soon pushes timer wakeup',
      );
      await k.client.request({ op: 'inbox.drain', ownerActorId: 'agent1', seqs: [soonTimerPost.inboxSeq] });
      k.server.timers.setSoonWakeupDelayMs(30 * 60_000);
      runnerNotifies.length = 0;

      // Counterexample E: Future `deliverAt > now` (`--when` timer) stays silent until due, then pushes UDS 'timer' wakeup
      const dueAt = Date.now() + 130;
      const futurePost = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'agent1',
          kind: 'alarm',
          readUrgency: 'now',
          deliverAt: dueAt,
          payload: { text: 'future timer' },
        },
      });
      await sleep(55);
      assert.equal(
        collectWakeups(runnerNotifies, 'agent1').length,
        0,
        'future deliverAt > now must emit 0 UDS wakeups before due',
      );
      await waitFor(
        () =>
          collectWakeups(runnerNotifies, 'agent1').some(
            (w) => w.reason === 'timer' && w.inboxSeq === futurePost.inboxSeq,
          ),
        1_500,
        'due timer pushes UDS wakeup immediately',
      );
      await k.client.request({ op: 'inbox.drain', ownerActorId: 'agent1', seqs: [futurePost.inboxSeq] });
      runnerNotifies.length = 0;

      // Counterexample F: Conditional schedule (`if w-cond:idle`) stays silent while unsatisfied, wakes when satisfied
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-cond', kind: 'worker', name: 'WCond', parentId: 'agent1', projectId: 'agent1', status: 'running', model: 'mock/test' },
      });
      k.server.timers.setConditionPollMs(25);
      const condPost = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'agent1',
          kind: 'alarm',
          readUrgency: 'now',
          payload: { text: 'when w-cond idle', when: 'if w-cond:idle timeout 10s' },
        },
      });
      await sleep(75);
      assert.equal(
        collectWakeups(runnerNotifies, 'agent1').length,
        0,
        'unsatisfied conditional schedule must emit 0 UDS wakeups',
      );
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-cond', kind: 'worker', name: 'WCond', parentId: 'agent1', projectId: 'agent1', status: 'idle', model: 'mock/test' },
      });
      await waitFor(
        () => collectWakeups(runnerNotifies, 'agent1').length >= 1,
        1_500,
        'satisfied conditional schedule pushes UDS wakeup',
      );
      await k.client.request({ op: 'inbox.drain', ownerActorId: 'agent1', seqs: [condPost.inboxSeq] });
      runnerNotifies.length = 0;

      // Counterexample G: `turn_released_pending_inbox`
      // G1: Active turn receives ONLY `--read next` and unmatured `--read soon` -> release emits 0 UDS wakeups!
      const acq1 = await k.client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'w-turn',
        turnId: 't-w-1',
      });
      assert.equal(acq1.ok, true);
      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-turn',
          senderId: 'agent1',
          kind: 'note',
          readUrgency: 'next',
          payload: { text: 'next during turn' },
        },
      });
      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-turn',
          senderId: 'agent1',
          kind: 'note',
          readUrgency: 'soon',
          payload: { text: 'unmatured soon during turn' },
        },
      });
      await k.client.request({
        op: 'turn.release',
        actorId: 'w-turn',
        turnId: 't-w-1',
        leaseEpoch: acq1.leaseEpoch,
      });
      await sleep(70);
      assert.equal(
        collectWakeups(runnerNotifies, 'w-turn').length,
        0,
        'turn.release with only next + unmatured soon inbox must emit 0 UDS wakeups',
      );

      // G2: Active turn receives `--read now` -> 0 wakeup while active, then immediate `turn_released_pending_inbox` on release!
      const acq2 = await k.client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'w-turn',
        turnId: 't-w-2',
      });
      assert.equal(acq2.ok, true);
      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-turn',
          senderId: 'agent1',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'urgent follow-up during turn' },
        },
      });
      await sleep(50);
      assert.equal(
        collectWakeups(runnerNotifies, 'w-turn').length,
        0,
        'active turn must not receive premature inbox wakeup before turn.release',
      );
      await k.client.request({
        op: 'turn.release',
        actorId: 'w-turn',
        turnId: 't-w-2',
        leaseEpoch: acq2.leaseEpoch,
      });
      await waitFor(
        () =>
          collectWakeups(runnerNotifies, 'w-turn').some(
            (w) => w.reason === 'turn_released_pending_inbox',
          ),
        1_500,
        'turn.release with undrained now inbox pushes turn_released_pending_inbox wakeup',
      );

      // Counterexample H: held actor and draining scheduler emit 0 routine UDS wakeups
      runnerNotifies.length = 0;
      await k.client.request({ op: 'actor.hold', actorId: 'w-turn', reason: 'paused' });
      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-turn',
          senderId: 'agent1',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'while held' },
        },
      });
      await sleep(50);
      assert.equal(collectWakeups(runnerNotifies, 'w-turn').length, 0, 'held actor must emit 0 routine UDS wakeups');

      await k.client.request({ op: 'scheduler.setDraining', draining: true, ttlMs: 10_000 });
      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'chat',
          readUrgency: 'now',
          payload: { text: 'while draining' },
        },
      });
      await sleep(50);
      assert.equal(collectWakeups(runnerNotifies, 'agent1').length, 0, 'draining scheduler must emit 0 routine UDS wakeups');
    } finally {
      await k.cleanup();
    }
  });

  it('coalesces 50 concurrent same-actor --read now messages across multiple runner connections without notify floods', async () => {
    const k = await startTestKernel({
      prefix: 'leaf-i5267-coalesce-',
      serverOptions: { groupCommitMs: 4, logStream: { write: () => {} } },
    });

    try {
      const r1 = await k.connectClient();
      const r2 = await k.connectClient();
      const r1Notifies: KernelNotify[] = [];
      const r2Notifies: KernelNotify[] = [];
      r1.onNotify((n) => r1Notifies.push(n));
      r2.onNotify((n) => r2Notifies.push(n));

      await r1.request({ op: 'runner.hello', runnerId: 'runner-1', maxConcurrency: 4 });
      await r2.request({ op: 'runner.hello', runnerId: 'runner-2', maxConcurrency: 4 });
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test' },
      });

      const burstSize = 50;
      await Promise.all(
        Array.from({ length: burstSize }, (_, idx) =>
          k.client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'agent1',
              senderId: 'w-burst',
              kind: 'message',
              readUrgency: 'now',
              payload: { text: `burst-${idx}` },
            },
          }),
        ),
      );
      await waitFor(() => collectWakeups(r1Notifies, 'agent1').length >= 1, 1_500, 'r1 received coalesced wakeup');
      await waitFor(() => collectWakeups(r2Notifies, 'agent1').length >= 1, 1_500, 'r2 received coalesced wakeup');
      await sleep(50);

      const r1Count = collectWakeups(r1Notifies, 'agent1').length;
      const r2Count = collectWakeups(r2Notifies, 'agent1').length;
      assert.equal(r1Count, r2Count, 'both runner connections receive identical coalesced batches');
      assert.ok(
        r1Count >= 1 && r1Count <= 10,
        `expected 50 concurrent posts to coalesce into <=10 UDS wakeup frames per runner, got ${r1Count}`,
      );
    } finally {
      await k.cleanup();
    }
  });
});

describe('Kernel UDS connection close immediately unregisters wakeup subscriber connId', () => {
  it('leaves zero stale connIds after 300 sudden UDS client disconnects without runner.drain or subsequent wakeups', async () => {
    const k = await startTestKernel({
      prefix: 'leaf-uds-cleanup-',
      serverOptions: { groupCommitMs: 1, disableTimers: true, logStream: { write: () => {} } },
    });

    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test' },
      });
      k.db.inTransaction(() => {
        const ins = k.db.raw.prepare(
          `INSERT INTO actors(id, kind, name, parent_id, status, model, updated_at)
           VALUES (?, 'worker', ?, 'agent1', 'idle', 'mock/test', ?)`,
        );
        const now = Date.now();
        for (let idx = 0; idx < 300; idx += 1) {
          if (idx % 3 === 2) ins.run(`worker-${idx}`, `Worker ${idx}`, now);
        }
      });

      const clients = [];
      const total = 300;
      const batchSize = 30;
      for (let start = 0; start < total; start += batchSize) {
        const batch = await Promise.all(
          Array.from({ length: batchSize }, async (_, offset) => {
            const idx = start + offset;
            const c = await k.connectClient();
            if (idx % 3 === 0) {
              await c.request({ op: 'runner.hello', runnerId: `runner-${idx}`, maxConcurrency: 1 });
            } else if (idx % 3 === 1) {
              await c.request({ op: 'live.subscribe' });
            } else {
              const acq = await c.request<{ ok: boolean; leaseEpoch?: number }>({
                op: 'turn.acquire',
                actorId: `worker-${idx}`,
                turnId: `turn-${idx}`,
              });
              assert.equal(acq.ok, true);
              await c.request({
                op: 'turn.release',
                actorId: `worker-${idx}`,
                turnId: `turn-${idx}`,
                leaseEpoch: acq.leaseEpoch,
              });
            }
            return c;
          }),
        );
        clients.push(...batch);
      }

      const beforeClose = getWakeupSubscriberCounts(k.server.scheduler);
      assert.equal(beforeClose.runner, 100);
      assert.equal(beforeClose.recoveryOnly, 200);

      // Abruptly close all 300 UDS clients WITHOUT runner.drain and WITHOUT emitting any wakeup
      for (const c of clients) {
        c.close();
      }

      await waitFor(
        () => {
          const counts = getWakeupSubscriberCounts(k.server.scheduler);
          return counts.runner === 0 && counts.recoveryOnly === 0;
        },
        3_000,
        'all 300 disconnected UDS subscribers must be immediately unregistered',
      );

      assert.deepEqual(getWakeupSubscriberCounts(k.server.scheduler), {
        runner: 0,
        recoveryOnly: 0,
      });
    } finally {
      await k.cleanup();
    }
  });
});
