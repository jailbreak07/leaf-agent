import assert from 'node:assert/strict';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { it, type TestContext } from 'node:test';
import { ReadOnlyLocalStore } from '../../store/src/index.ts';
import { KernelServer, type KernelServerOptions } from '../src/index.ts';
import { execInboxDrain, execInboxPost } from '../src/protocol/handlers/context-inbox.ts';
import { planSoonBatch } from '../src/scheduler/soon-batches.ts';
import { recordTurnAttemptBoundaryProgressInTx } from '../src/scheduler/turn-attempts.ts';
import { extractHandlerCtx, openTempKernelDb, seedRootActor, startTestKernel } from './helpers.ts';

const minute = 60_000;
const base = 1_800_000_000_000;

// Keep timer ticks, elapsed time including suspend, and the wall clock
// independent. Use the actual write queue, SQLite and read-only runner.
function wave(t: TestContext, count: number, options: Partial<KernelServerOptions> = {}) {
  let elapsed = 0;
  let suspended = 0;
  let correction = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(Date, 'now', () => base + elapsed + suspended + correction);
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(os, 'uptime', () => (elapsed + suspended) / 1000);
  const { db, dbPath, dir, cleanup } = openTempKernelDb();
  const raw = db.raw;
  seedRootActor(db);
  const server = new KernelServer(db, { socketPath: dir + '/kernel.sock', idleSweepIntervalMs: 0, env: {}, ...options });
  const { timers, scheduler, queue } = server;
  const ctx = extractHandlerCtx(server);
  const reader = new ReadOnlyLocalStore({ dbPath, tracesDir: dir });
  const wakes: number[] = [];
  scheduler.onWakeup(e => { if (e.actorId === 'agent1') wakes.push(e.ts - base); });
  t.after(async () => {
    reader.close();
    await server.close();
    cleanup();
  });

  function tick(ms: number) {
    elapsed += ms;
    t.mock.timers.tick(ms);
    queue.flushNow();
  }
  const start = (id: number, duration = 0, lease = 1, parent = 'agent1') => {
    const actor = 'w' + id;
    raw.prepare(`INSERT INTO actors(id, name, kind, parent_id, status, updated_at)
      VALUES (?, ?, 'worker', ?, 'running', ?)
      ON CONFLICT(id) DO UPDATE SET status = 'running'`).run(actor, actor, parent, Date.now());
    raw.prepare(`INSERT INTO turn_attempts(actor_id, attempt_id, turn_id, lease_epoch, started_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(actor, 'a' + lease, actor, lease, Date.now() - duration, Date.now());
  };
  for (let id = 1; id <= count; id++) start(id);
  function write<T>(fn: Parameters<typeof queue.enqueue<T>>[0]) {
    const result = queue.enqueue(fn);
    queue.flushNow();
    return result;
  }
  const post = (senderId = 'w1', dedupKey?: string, readUrgency: 'soon' | 'now' | 'next' = 'soon', deliverAt?: number, cc = false) =>
    write((_db, tx) => execInboxPost(ctx, {
      targetActorId: 'agent1', senderId, kind: 'message', readUrgency, dedupKey, deliverAt,
      payload: { text: 'report', ...(cc ? { cc: true } : {}) },
    }, Date.now(), tx).inboxSeq);
  const take = (...seqs: number[]) => write((_db, tx) =>
    execInboxDrain(ctx, seqs, Date.now(), { ownerActorId: 'agent1', tx }));
  const settle = async (id: number, status: 'completed' | 'failed' | 'interrupted' = 'completed', leaseEpoch = 1) => {
    const actorId = 'w' + id;
    await write((_db, tx) => {
      recordTurnAttemptBoundaryProgressInTx(raw, {
        actorId, turnId: actorId, leaseEpoch, now: Date.now(), settlement: { status },
      });
      raw.prepare("UPDATE actors SET status = 'idle' WHERE id = ?").run(actorId);
      timers.onActorExited(actorId, 'idle', Date.now(), tx);
    });
    queue.flushNow();
  };
  const sample = (actor = 'agent1') => {
    const row = raw.prepare('SELECT * FROM soon_load WHERE actor_id = ?').get(actor)!;
    return [JSON.parse(String(row.durations)), JSON.parse(String(row.concurrency))] as [number[], number[]];
  };
  const marked = () => raw.prepare(`SELECT seq FROM inbox
    WHERE json_extract(payload, '$._soonFlushedAt') IS NOT NULL ORDER BY seq`).all().map(row => row.seq);
  const alarm = () => timers['soonTimers'].get('agent1');
  const batch = () => raw.prepare("SELECT * FROM soon_batches WHERE actor_id = 'agent1'").get();
  return {
    raw, server, timers, scheduler, reader, wakes, start, settle, sample, write, post, take, marked, alarm, batch,
    tick, correct: (ms: number) => { correction += ms; }, sleep: (ms: number) => { suspended += ms; },
    check: () => write((_db, tx) => timers.reconcileSoonInTx('agent1', Date.now(), tx)),
  };
}

it('finishes five fast reports at 3.4 minutes and the straggler at 35 minutes', async t => {
  const w = wave(t, 6);
  w.tick(3 * minute);
  for (let i = 1; i <= 5; i++) {
    if (i > 1) w.tick(minute / 10);
    await w.post('w' + i);
    assert.equal(w.batch()!.threshold, 8);
    assert.equal(w.batch()!.due_at, base + 18 * minute);
    assert.deepEqual(w.wakes, []);
    await w.settle(i);
  }
  assert.deepEqual(w.wakes, [3.4 * minute]);
  assert.deepEqual(w.marked(), [1, 2, 3, 4, 5]);
  assert.deepEqual(w.sample()[1], [6, 5, 4, 3, 2]);
  await w.take(1, 2, 3, 4, 5);
  w.tick(35 * minute - 3.4 * minute);
  await w.post('w6');
  await w.settle(6);
  assert.deepEqual(w.sample()[1], []);
  assert.deepEqual(w.wakes, [3.4 * minute, 35 * minute]);
  assert.equal(w.alarm(), undefined);
});

it('shrinks the first three extreme durations and bounds mature plans', () => {
  assert.deepEqual(planSoonBatch([], [], 20), { threshold: 8, delay: 15 * minute });
  const fast = planSoonBatch(Array(3).fill(0.01 * minute), [], 3);
  const slow = planSoonBatch(Array(3).fill(180 * minute), [], 20);
  assert.equal(fast.threshold, 7);
  assert.equal((fast.delay / minute).toFixed(2), '11.20');
  assert.equal(slow.threshold, 10);
  assert.equal((slow.delay / minute).toFixed(2), '17.93');
  assert.deepEqual(planSoonBatch(Array(32).fill(1), [], 1), { threshold: 2, delay: 2 * minute });
  assert.deepEqual(planSoonBatch(Array(32).fill(100 * minute), [30], 1), { threshold: 16, delay: 25 * minute });
});

it('does not early-drain passive copies or count repeated reports by one sender twice', async t => {
  const w = wave(t, 1);
  w.raw.prepare('INSERT INTO soon_load(actor_id, durations, concurrency) VALUES (?, ?, ?)').run(
    'agent1', JSON.stringify(Array(32).fill(1)), '[5]',
  );
  await w.post('w1', undefined, 'soon', undefined, true);
  await w.post('w1');
  await w.post('w1');
  assert.deepEqual(w.marked(), []);
  assert.ok(w.batch());
});

it('never lets sparse arrivals extend a live deadline or wait for the old cutoff', async t => {
  const w = wave(t, 9);
  for (let i = 0; i < 4; i++) {
    if (i) w.tick(4 * minute);
    await w.post();
    assert.equal(w.alarm()?.fireAt, base + 15 * minute);
  }
  assert.deepEqual([...w.reader.iterateCandidateActors(Date.now(), new Set(), 30 * minute)], []);
  assert.equal(w.reader.getEmptyCandidatesNextDueAt(), base + 15 * minute);
  w.tick(3 * minute);
  assert.deepEqual(w.marked(), [1, 2, 3, 4]);
  assert.deepEqual([...w.reader.iterateCandidateActors(Date.now(), new Set(), 30 * minute)], ['agent1']);
  assert.equal(w.scheduler.hasPendingInbox('agent1'), true);
  w.tick(minute);
  await w.post();
  assert.equal(w.alarm()?.fireAt, base + 31 * minute);
  w.tick(15 * minute);
  assert.deepEqual(w.wakes, [15 * minute, 31 * minute]);
});

it('ignores a late callback for an old epoch even if already queued for writing', async t => {
  const w = wave(t, 9);
  await w.post();
  const old = w.alarm()!;
  w.tick(7 * minute);
  for (let i = 1; i < 8; i++) await w.post();
  assert.equal(w.alarm(), undefined);
  w.tick(7 * minute);
  await w.post();
  const next = w.alarm()!;
  assert.notEqual(old.epoch, next.epoch);
  w.tick(minute);
  await w.write((_db, tx) => w.timers.reconcileSoonInTx('agent1', Date.now(), tx, old));
  assert.equal(w.alarm(), next);
  assert.equal(w.marked().length, 8);
  w.tick(14 * minute);
  assert.deepEqual(w.wakes, [7 * minute, 29 * minute]);
});

it('keeps the original deadline after a partial take or dedup and cancels on a complete take', async t => {
  const w = wave(t, 3);
  const first = await w.post();
  w.tick(minute);
  await w.post('w1', 'revision');
  const third = await w.post();
  const urgent = await w.post('harness', undefined, 'now');
  const before = w.batch()!;
  await w.take(urgent, first);
  assert.notEqual(w.batch()!.epoch, before.epoch);
  w.tick(minute);
  const revised = await w.post('w1', 'revision');
  assert.equal(w.batch()!.head_seq, third);
  assert.equal(w.alarm()?.fireAt, before.due_at);
  await w.take(third, revised);
  assert.equal(w.alarm(), undefined);
  assert.equal(w.batch(), undefined);
  w.tick(15 * minute);
  assert.deepEqual(w.marked(), []);
  assert.deepEqual(w.wakes, [minute]);
});

it('flushes after failure without counting it or a repeated settlement as success', async t => {
  const w = wave(t, 3);
  await w.post();
  w.tick(minute);
  await w.settle(1);
  await w.settle(1);
  await w.settle(2, 'interrupted');
  assert.deepEqual(w.sample(), [[minute], [3, 2]]);
  assert.deepEqual(w.wakes, []);
  await w.settle(3, 'failed');
  assert.deepEqual(w.sample(), [[minute], []]);
  assert.deepEqual(w.wakes, [minute]);
});

it('rolls both windows independently by recipient and interpolates P75 when the workload changes', async t => {
  const w = wave(t, 19);
  seedRootActor(w.server.db, 'other');
  w.start(21, minute, 1, 'other');
  await w.settle(21);
  for (let i = 1; i <= 57; i++) {
    w.start(20, (i <= 32 ? 25 : 2) * minute, i);
    await w.settle(20, 'completed', i);
    if (i < 55) continue;
    const [h, c] = w.sample();
    assert.equal(h.length, 32);
    assert.deepEqual(c, Array(32).fill(20));
    assert.equal(planSoonBatch(h, c, 19).delay / minute, [25, 7.75, 2][i - 55]);
  }
  assert.deepEqual(w.sample('other'), [[minute], []]);
  for (let i = 0; i < 14; i++) await w.post();
  assert.equal(w.batch()!.threshold, 15);
  assert.deepEqual(w.wakes, []);
  await w.post();
  assert.equal(w.marked().length, 15);
});

for (const opts of [{ env: { LEAF_SOON_WAKEUP_MS: '5000' } }, { soonWakeupDelayMs: 5000 }, { soonWakeupMs: 5000 }, {}]) {
  it('respects the fixed window from ' + (Object.keys(opts)[0] ?? 'the runtime setter'), async t => {
    const w = wave(t, 2, opts);
    await w.post();
    if (!Object.keys(opts).length) {
      assert.ok(w.batch());
      w.timers.setSoonWakeupDelayMs(5000);
      w.server.queue.flushNow();
    }
    assert.equal(w.batch(), undefined);
    assert.equal(w.scheduler.getSoonWakeupMs(), 5000);
    w.tick(4999);
    assert.equal(w.scheduler.hasPendingInbox('agent1'), false);
    w.tick(1);
    assert.deepEqual(w.wakes, [5000]);
    assert.equal(w.scheduler.hasPendingInbox('agent1'), true);
  });
}

it('checks only elapsed time on wall-clock jumps and sees the flushed row even after rollback', async t => {
  const w = wave(t, 4);
  await w.post();
  w.tick(4 * minute);
  w.correct(60 * minute);
  await w.check();
  assert.equal(w.scheduler.hasPendingInbox('agent1'), false);
  assert.deepEqual(w.reader.findCandidateActors(Date.now()), []);
  w.correct(-120 * minute);
  w.tick(11 * minute);
  assert.equal(w.scheduler.hasPendingInbox('agent1'), true);
  assert.deepEqual(w.reader.findCandidateActors(Date.now()), ['agent1']);
  assert.deepEqual(w.marked(), [1]);
  assert.equal((await w.take(1)).drained, 1);
});

it('includes suspend in elapsed time on the next event, and commits once', async t => {
  const w = wave(t, 2);
  await w.post();
  w.tick(4 * minute);
  w.sleep(60 * minute);
  w.timers.checkSoonAfterClockChange(performance.now());
  w.server.queue.flushNow();
  assert.deepEqual(w.wakes, [64 * minute]);
  await w.check();
  await w.check();
  w.tick(11 * minute);
  assert.deepEqual(w.wakes, [64 * minute]);
});

it('retains the fixed mixed limit and excludes future and next rows', async t => {
  const w = wave(t, 20);
  w.raw.prepare('INSERT INTO soon_load(actor_id, durations) VALUES (?, ?)').run('agent1', JSON.stringify(Array(32).fill(9 * minute)));
  await w.post('w1', undefined, 'soon', base + minute);
  await w.post('w2', undefined, 'next');
  for (let i = 0; i < 7; i++) await w.post();
  assert.equal(w.batch()!.threshold, 15);
  assert.deepEqual(w.marked(), []);
  await w.post('harness');
  assert.deepEqual(w.marked(), [3, 4, 5, 6, 7, 8, 9, 10]);
  w.tick(minute);
  assert.equal(w.batch()!.head_seq, 1);
  assert.equal(w.alarm()?.fireAt, base + 10 * minute);
});

it('rolls back the final row and the flush without replacing the old alarm', async t => {
  const w = wave(t, 9);
  for (let i = 0; i < 7; i++) await w.post();
  const original = w.alarm();
  await assert.rejects(w.write((_db, tx) => {
    execInboxPost(extractHandlerCtx(w.server), {
      targetActorId: 'agent1', senderId: 'w1', kind: 'message', readUrgency: 'soon', payload: { text: 'last' },
    }, Date.now(), tx);
    assert.equal(w.marked().length, 8);
    throw new Error('abort transaction');
  }), /abort transaction/);
  assert.equal(w.alarm(), original);
  assert.equal(w.batch()?.epoch, original?.epoch);
  assert.deepEqual(w.marked(), []);
  assert.deepEqual(w.wakes, []);
  await w.post();
  assert.equal(w.marked().length, 8);
  assert.equal(w.wakes.length, 1);
});

it('retries a failed post-commit notification without marking the batch twice', async t => {
  const w = wave(t, 2, { errorLogStream: { write() {} } });
  await w.post();
  const notify = t.mock.method(w.scheduler, 'notifyExternalWakeup', () => { throw new Error('offline'); });
  w.tick(15 * minute);
  notify.mock.restore();
  assert.deepEqual(w.marked(), [1]);
  assert.deepEqual(w.wakes, []);
  w.tick(1000);
  assert.deepEqual(w.wakes, [15 * minute + 1000]);
  assert.equal(w.alarm(), undefined);
  assert.equal(w.raw.prepare("SELECT json_extract(payload, '$._soonFlushedAt') AS at FROM inbox").get()?.at, base + 15 * minute);
});

it('preserves a committed deadline across restarts and flushes if the clock went back before firstAt', async t => {
  const tmp = openTempKernelDb();
  tmp.db.close();
  t.after(tmp.cleanup);
  const restart = () => startTestKernel({ dir: tmp.dir });
  const first = await restart();
  try {
    seedRootActor(first.db);
    await first.client.request({ op: 'actor.upsert', actor: {
      id: 'sender', kind: 'worker', name: 'Sender', status: 'idle', parentId: 'agent1',
    } });
    // A queued worker input keeps the zero-worker shortcut closed on restart.
    await first.client.request({ op: 'inbox.post', message: {
      targetActorId: 'sender', senderId: 'agent1', kind: 'message', readUrgency: 'now', payload: { text: 'pending' },
    } });
    await first.client.request({ op: 'inbox.post', message: {
      targetActorId: 'agent1', senderId: 'sender', kind: 'message', readUrgency: 'soon', payload: { text: 'done' },
    } });
  } finally {
    await first.cleanup();
  }
  const second = await restart();
  let due: number;
  try {
    const row = second.db.raw.prepare("SELECT * FROM soon_batches WHERE actor_id='agent1'").get()!;
    const alarm = second.server.timers['soonTimers'].get('agent1')!;
    assert.equal(alarm.epoch, row.epoch);
    assert.equal(alarm.fireAt, Number(row.first_at) + 15 * minute);
    assert.equal(second.server.scheduler.hasPendingInbox('agent1'), false);
    due = Date.now() + 5 * minute;
    second.db.raw.prepare('UPDATE soon_batches SET due_at = ?').run(due);
  } finally {
    await second.cleanup();
  }
  const third = await restart();
  try {
    assert.equal(third.server.timers['soonTimers'].get('agent1')?.fireAt, due);
    third.db.raw.prepare('UPDATE soon_batches SET first_at = ?, due_at = ?').run(due, due + 15 * minute);
  } finally {
    await third.cleanup();
  }
  const last = await restart();
  try {
    assert.equal(last.server.timers['soonTimers'].size, 0);
    assert.equal(last.server.scheduler.hasPendingInbox('agent1'), true);
    assert.equal(last.db.raw.prepare('SELECT * FROM soon_batches').get(), undefined);
  } finally {
    await last.cleanup();
  }
});

it('rechecks on the real failed release RPC with no new mail and leaves ordinary soon alone', async t => {
  const { client, db, server, cleanup } = await startTestKernel();
  t.after(cleanup);
  seedRootActor(db);
  await client.request({ op: 'actor.upsert', actor: {
    id: 'child', kind: 'worker', name: 'Child', status: 'idle', parentId: 'agent1',
  } });
  const identity = { actorId: 'child', turnId: 'test-turn' };
  const lease = await client.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', ...identity });
  assert.ok(lease.ok);
  for (const senderId of ['harness', 'child']) {
    await client.request({ op: 'inbox.post', message: {
      targetActorId: 'agent1', senderId, kind: 'message', readUrgency: 'soon', payload: { text: 'update' },
    } });
  }
  const marked = () => db.raw.prepare(`SELECT sender_id FROM inbox
    WHERE json_extract(payload, '$._soonFlushedAt') IS NOT NULL`).all().map(r => r.sender_id);
  assert.deepEqual(marked(), []);
  await client.request({ op: 'turn.release', ...identity, leaseEpoch: lease.leaseEpoch, outcome: 'failed' });
  server.queue.flushNow();
  assert.deepEqual(marked(), ['child']);
  assert.equal(db.raw.prepare('SELECT durations FROM soon_load').get()?.durations, '[]');
  const queued = db.raw.prepare("SELECT created_at FROM inbox WHERE sender_id='harness'").get()!;
  assert.equal(server.timers['soonTimers'].get('agent1')?.fireAt, Number(queued.created_at) + 30 * minute);
});

it('counts a departed first sender once and forgets a busy peak after 32 releases', async t => {
  const w = wave(t, 4);
  w.raw.prepare('INSERT INTO soon_load(actor_id, durations, concurrency) VALUES (?, ?, ?)').run(
    'agent1', JSON.stringify(Array(32).fill(8 * minute)), '[20]',
  );
  for (let lease = 1; lease <= 32; lease++) {
    w.start(5, minute, lease);
    await w.settle(5, 'interrupted', lease);
    if (lease === 31) assert.equal(w.sample()[1][0], 20);
  }
  assert.deepEqual(w.sample()[1], Array(32).fill(5));
  w.raw.exec("UPDATE soon_load SET concurrency = '[]'");
  await w.post('w5');
  assert.equal(w.batch()?.threshold, 4);
  assert.equal(w.alarm()?.fireAt, base + 5 * minute);
});
