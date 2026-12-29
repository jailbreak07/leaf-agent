import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  openReadOnlyDb,
  type WakeupEvent,
} from '../src/index.ts';
import { makeTmpDir } from './helpers.ts';

describe('Event-driven TurnScheduler & KernelServer invariants', () => {
  it('enforces single-actor turn mutex, inbox wakeups, and disconnect auto-cleanup', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 2 });
    const c1 = new KernelClient(sockPath);
    const c2 = new KernelClient(sockPath);

    const wakeups: WakeupEvent[] = [];
    server.scheduler.onWakeup((ev) => wakeups.push(ev));

    await server.start();
    await c1.connect();
    await c2.connect();

    try {
      await c1.request({
        op: 'actor.upsert',
        actor: { id: 'a1', kind: 'worker', name: 'w1', budgetCents: 100 },
      });

      // Inbox post wakes idle actor
      await c1.request({
        op: 'inbox.post',
        message: { targetActorId: 'a1', senderId: 'user', kind: 'message', payload: { text: 'hi' } },
      });
      assert.equal(wakeups.length, 1);
      assert.equal(wakeups[0].actorId, 'a1');
      assert.equal(wakeups[0].reason, 'inbox');

      // Client 1 acquires turn & reserves budget
      const acq1 = await c1.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'a1',
        turnId: 't1',
      });
      assert.equal(acq1.ok, true);

      // Client 2 cannot acquire turn while t1 is active
      const acq2 = await c2.request<{ ok: boolean; reason: string; activeTurnId: string }>({
        op: 'turn.acquire',
        actorId: 'a1',
        turnId: 't2',
      });
      assert.equal(acq2.ok, false);
      assert.equal(acq2.reason, 'actor_busy');
      assert.equal(acq2.activeTurnId, 't1');

      // Client 1 reserves 80 cents
      const res = await c1.request<{ ok: boolean; remainingCents: number }>({
        op: 'budget.reserve',
        actorId: 'a1',
        reservationId: 'r-crash',
        amountCents: 80,
      });
      assert.equal(res.ok, true);
      assert.equal(res.remainingCents, 20);

      // Simulate Client 1 abrupt disconnect (like SIGKILL)
      await c1.close();
      await new Promise((r) => setTimeout(r, 25));

      // Dangling reservation released & active turn released & disconnect_recovery wakeup fired
      assert.equal(server.ledger.activeReservationCount, 0);
      assert.equal(server.ledger.getActor('a1')?.remainingCents, 100);
      assert.equal(server.scheduler.getActiveTurn('a1'), undefined);
      assert.ok(wakeups.some((w) => w.actorId === 'a1' && w.reason === 'disconnect_recovery'));

      // Client 2 can now acquire turn cleanly
      const acq2After = await c2.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'a1',
        turnId: 't2',
      });
      assert.equal(acq2After.ok, true);

      // Interrupt push reaches Client 2
      const interrupts: unknown[] = [];
      c2.onNotify((n) => {
        if (n.event === 'interrupt') interrupts.push(n.payload);
      });
      const intRes = await c2.request<{ interrupted: boolean }>({
        op: 'actor.interrupt',
        actorId: 'a1',
        reason: 'user_cancel',
      });
      assert.equal(intRes.interrupted, true);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(interrupts.length, 1);
    } finally {
      await c1.close();
      await c2.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-wakes blockedBy downstream issue when last blocker closes and notifies parent when last child closes', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 2 });
    const client = new KernelClient(sockPath);

    const wakeups: WakeupEvent[] = [];
    server.scheduler.onWakeup((ev) => wakeups.push(ev));

    await server.start();
    await client.connect();
    const ro = openReadOnlyDb(dbPath);

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'proj1', kind: 'root', name: 'Root 1' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w1', kind: 'worker', name: 'Worker 1', projectId: 'proj1' },
      });

      // Parent issue P1 assigned to user -> should notify project_id ('proj1')
      await client.request({
        op: 'issue.create',
        issue: { id: 'P1', num: 1, title: 'Parent', projectId: 'proj1', exposeToOwner: true },
      });
      // Two child issues C1, C2
      await client.request({
        op: 'issue.create',
        issue: { id: 'C1', num: 2, title: 'Child 1', projectId: 'proj1', parentId: 'P1' },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'C2', num: 3, title: 'Child 2', projectId: 'proj1', parentId: 'P1' },
      });
      // Downstream issue D1 blocked by C1 and C2, assigned to w1
      await client.request({
        op: 'issue.create',
        issue: { id: 'D1', num: 4, title: 'Downstream', projectId: 'proj1', assigneeId: 'w1' },
      });
      await client.request({ op: 'issue.dep.add', issueId: 'D1', blockedById: 'C1' });
      await client.request({ op: 'issue.dep.add', issueId: 'D1', blockedById: 'C2' });

      // Close C1 (as not_planned): D1 still blocked by C2, P1 still has open child C2 -> 0 wakeups
      await client.request({
        op: 'issue.update',
        issue: { id: 'C1', status: 'cancelled', meta: { closeReason: 'not_planned' } },
      });
      assert.equal(wakeups.length, 0);

      // Close C2: BOTH D1 unblocked (wakes w1, naming C1 as not_planned) AND P1 children closed (notifies proj1)
      await client.request({
        op: 'issue.update',
        issue: { id: 'C2', status: 'done', meta: { closeReason: 'completed', result: 'ok' } },
      });

      const unblockedWakeup = wakeups.find((w) => w.reason === 'issue.unblocked' && w.refId === 'D1');
      assert.ok(unblockedWakeup, 'Expected issue.unblocked wakeup for D1');
      assert.equal(unblockedWakeup.actorId, 'w1');

      const parentWakeup = wakeups.find(
        (w) => w.reason === 'issue.children_closed' && w.refId === 'P1',
      );
      assert.ok(parentWakeup, 'Expected issue.children_closed wakeup for P1');
      assert.equal(parentWakeup.actorId, 'proj1');

      const w1Inbox = ro
        .prepare(`SELECT kind, ref_id, payload FROM inbox WHERE target_actor_id = 'w1'`)
        .all() as Array<{ kind: string; ref_id: string; payload: string }>;
      assert.equal(w1Inbox.length, 1);
      assert.equal(w1Inbox[0].kind, 'issue.unblocked');
      assert.deepEqual(JSON.parse(w1Inbox[0].payload).notPlannedBlockers, ['C1']);

      const projInbox = ro
        .prepare(`SELECT kind, ref_id, payload FROM inbox WHERE target_actor_id = 'proj1'`)
        .all() as Array<{ kind: string; ref_id: string; payload: string }>;
      assert.equal(projInbox.length, 1);
      assert.equal(projInbox[0].kind, 'issue.children_closed');
      assert.equal(JSON.parse(projInbox[0].payload).children.length, 2);
    } finally {
      ro.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces boundary.commit idempotencyKey and expectedSyncSeq STALE guard', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 2 });
    const client = new KernelClient(sockPath);

    await server.start();
    await client.connect();

    try {
      const up = await client.request<{ id: string; seq: number }>({
        op: 'actor.upsert',
        actor: { id: 'a1', kind: 'worker', name: 'w1', budgetCents: 100 },
      });

      const commit1 = await client.request<{ seq: number; spentCents: number; idempotent?: boolean }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'a1',
          idempotencyKey: 'batch:s1:1',
          expectedSyncSeq: up.seq,
          actualCostCents: 30,
          messages: [{ id: 'm1', role: 'assistant', kind: 'reply', summary: 'hello' }],
        },
      });
      assert.equal(commit1.spentCents, 30);
      assert.equal(commit1.idempotent, undefined);

      // Exact replay with same idempotencyKey returns cached result and does NOT double-debit!
      const commit1Replay = await client.request<{ seq: number; spentCents: number; idempotent?: boolean }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'a1',
          idempotencyKey: 'batch:s1:1',
          expectedSyncSeq: up.seq,
          actualCostCents: 30,
          messages: [{ id: 'm1', role: 'assistant', kind: 'reply', summary: 'hello' }],
        },
      });
      assert.equal(commit1Replay.seq, commit1.seq);
      assert.equal(commit1Replay.spentCents, 30);
      assert.equal(commit1Replay.idempotent, true);

      // Stale expectedSyncSeq is rejected with STALE
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'a1',
              idempotencyKey: 'batch:s1:2',
              expectedSyncSeq: up.seq, // stale: commit1 advanced actor sync seq
              actualCostCents: 10,
            },
          }),
        (err: Error & { code?: string }) => err.code === 'STALE',
      );
      assert.equal(server.ledger.getActor('a1')?.spentCents, 30);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('Stop persists cancellation before ack and fences stale queued claims without blocking new input', async (t) => {
  const dir = makeTmpDir();
  const db = openKernelDb(path.join(dir, 'state.db'));
  const socketPath = path.join(dir, 'kernel.sock');
  const server = new KernelServer(db, { socketPath, groupCommitMs: 2 });
  const client = new KernelClient(socketPath);
  t.after(async () => {
    await client.close();
    await server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await server.start();
  await client.connect();
  await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master' } });
  const post = (text: string) => client.request<{ inboxSeq: number }>({
    op: 'inbox.post', message: { targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text } },
  });
  const old = await post('cancel');
  const reason = 'panic_stop:panel';
  const stop = await client.request({ op: 'actor.interrupt', actorId: 'root', reason, cancelPending: 'all' });
  assert.deepEqual(stop, { interrupted: false, cancelled: 1, reason: 'cancelled' });
  const event = db.raw.prepare("SELECT payload FROM sync_actions WHERE entity_type = 'inbox' ORDER BY seq DESC LIMIT 1").get();
  assert.deepEqual(JSON.parse(String(event?.payload)), { drained: 1, seqs: [old.inboxSeq], cancelled: true, reason });
  const fresh = await post('new');
  const claim = await client.request<{ claimedInboxSeqs: number[] }>({
    op: 'turn.acquire', actorId: 'root', turnId: 'next', inboxSeqs: [old.inboxSeq, fresh.inboxSeq],
  });
  assert.deepEqual(claim.claimedInboxSeqs, [fresh.inboxSeq]);
});

it('panic survives a crash after acknowledgement and before runner settlement, including IM', async (t) => {
  const dir = makeTmpDir();
  const cleanup: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of cleanup) await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const start = async (name: string) => {
    const db = openKernelDb(path.join(dir, name));
    const socketPath = path.join(dir, name + '.sock');
    const server = new KernelServer(db, { socketPath, groupCommitMs: 2 });
    const client = new KernelClient(socketPath);
    const wakes: WakeupEvent[] = [];
    server.scheduler.onWakeup(event => wakes.push(event));
    await server.start();
    await client.connect();
    cleanup.push(async () => { await client.close(); await server.close(); db.close(); });
    return { db, client, wakes };
  };
  const { db, client } = await start('original');
  await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master' } });
  for (const senderId of ['im:feishu:test', 'user', 'child']) {
    await client.request({ op: 'inbox.post', message: {
      targetActorId: 'root', senderId, kind: senderId === 'child' ? 'message' : 'user_message', payload: { text: 'old' },
    } });
  }
  const claim = await client.request<{ claimedInboxSeqs: number[] }>({ op: 'turn.acquire', actorId: 'root', turnId: 'old' });
  assert.equal(claim.claimedInboxSeqs.length, 3);
  const reason = 'panic_stop:panel';
  const result = await client.request<{ interrupted: boolean }>({ op: 'actor.interrupt', actorId: 'root', reason, cancelPending: 'all' });
  assert.equal(result.interrupted, true);
  // A committed snapshot before any graceful disconnect/release can run.
  db.raw.prepare('VACUUM INTO ?').run(path.join(dir, 'restart'));
  const restarted = await start('restart');
  assert.equal(restarted.wakes.some(w => w.reason === 'disconnect_recovery'), false);
  for (const table of ['turn_attempts', 'turn_attempt_inbox']) {
    const rows = restarted.db.raw.prepare(`SELECT status, failure_reason FROM ${table}`).all();
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.equal(row.status, 'released');
      assert.equal(row.failure_reason, reason);
    }
  }
  const next = await restarted.client.request<{ claimedInboxSeqs: number[] }>({ op: 'turn.acquire', actorId: 'root', turnId: 'new' });
  assert.deepEqual(next.claimedInboxSeqs, []);
});

it('R59: conversation owner_stop interrupts active turn without draining unclaimed steering messages, while panic_stop drains all', async (t) => {
  const dir = makeTmpDir();
  const db = openKernelDb(path.join(dir, 'state.db'));
  const socketPath = path.join(dir, 'k.sock');
  const server = new KernelServer(db, { socketPath, groupCommitMs: 2 });
  const client = new KernelClient(socketPath);
  const wakes: WakeupEvent[] = [];
  server.scheduler.onWakeup(event => wakes.push(event));
  t.after(async () => {
    await client.close();
    await server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await server.start();
  await client.connect();
  await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master' } });

  const post = (text: string, opts?: { refId?: string; dedupKey?: string }) =>
    client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        refId: opts?.refId,
        dedupKey: opts?.dedupKey,
        payload: { text },
      },
    });
  const drainedAt = (seq: number) =>
    db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(seq)?.drained_at ?? null;

  // 1. Local active turn + mid-turn steering + aborted in-flight send
  const runningMsg = await post('initial');
  const claim1 = await client.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({
    op: 'turn.acquire', actorId: 'root', turnId: 'turn-1',
  });
  assert.ok(claim1.leaseEpoch > 0);
  assert.deepEqual(claim1.claimedInboxSeqs, [runningMsg.inboxSeq]);

  const steeringMsg = await post('steer: do B instead');
  const abortedInflight = await post('aborted draft', { dedupKey: 'cmid:aborted-1' });
  const stopRes = await client.request<{ interrupted: boolean }>({
    op: 'actor.interrupt',
    actorId: 'root',
    reason: 'owner_stop',
    cancelPending: { issueId: null, clientMutationIds: ['aborted-1'], onlyInflight: false },
  });
  assert.equal(stopRes.interrupted, true);
  assert.notEqual(drainedAt(runningMsg.inboxSeq), null, 'claimed running input must be drained');
  assert.notEqual(drainedAt(abortedInflight.inboxSeq), null, 'aborted in-flight cmid must be drained');
  assert.equal(drainedAt(steeringMsg.inboxSeq), null, 'mid-turn steering message must be preserved');

  wakes.length = 0;
  await client.request({
    op: 'turn.release',
    actorId: 'root',
    turnId: 'turn-1',
    leaseEpoch: claim1.leaseEpoch,
    outcome: 'interrupted',
    failureReason: 'owner_stop',
  });
  assert.equal(wakes.some(w => w.actorId === 'root' && w.reason === 'turn_released_pending_inbox'), true);

  // Next turn immediately claims the preserved steering message
  const claim2 = await client.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({
    op: 'turn.acquire', actorId: 'root', turnId: 'turn-2',
  });
  assert.ok(claim2.leaseEpoch > 0);
  assert.deepEqual(claim2.claimedInboxSeqs, [steeringMsg.inboxSeq]);

  // 2. panic_stop ('all') while active still drains both active and queued steering messages
  const panicSteering = await post('queued before panic');
  const panicRes = await client.request<{ interrupted: boolean }>({
    op: 'actor.interrupt', actorId: 'root', reason: 'panic_stop:panel', cancelPending: 'all',
  });
  assert.equal(panicRes.interrupted, true);
  assert.notEqual(drainedAt(steeringMsg.inboxSeq), null);
  assert.notEqual(drainedAt(panicSteering.inboxSeq), null);
  await client.request({
    op: 'turn.release', actorId: 'root', turnId: 'turn-2', leaseEpoch: claim2.leaseEpoch, outcome: 'interrupted', failureReason: 'panic_stop:panel',
  });

  // 3. Remote turn CAS snapshot + mid-turn steering: only remoteTurn's claimed seq is drained
  const remoteRunning = await post('remote-running');
  const remoteSteering = await post('remote-steering');
  const remoteStop = await client.request<{ interrupted: boolean; reason?: string; cancelled?: number; turnId?: string }>({
    op: 'actor.interrupt',
    actorId: 'root',
    reason: 'owner_stop',
    cancelPending: { issueId: null, remoteTurn: { turnId: 'remote-t1', inboxSeqs: [remoteRunning.inboxSeq] } },
  });
  assert.equal(remoteStop.reason, 'cancelled');
  assert.equal(remoteStop.turnId, 'remote-t1');
  assert.equal(remoteStop.cancelled, 1);
  assert.notEqual(drainedAt(remoteRunning.inboxSeq), null);
  assert.equal(drainedAt(remoteSteering.inboxSeq), null);

  // 4. Stopping again while idle (no active turn) cancels the queued steering message
  const idleStop = await client.request<{ interrupted: boolean; reason?: string; cancelled?: number }>({
    op: 'actor.interrupt', actorId: 'root', reason: 'owner_stop', cancelPending: { issueId: null },
  });
  assert.equal(idleStop.reason, 'cancelled');
  assert.equal(idleStop.cancelled, 1);
  assert.notEqual(drainedAt(remoteSteering.inboxSeq), null);
});

it('keeps CLI task directories separate across claims and leased inbox takes', async (t) => {
  const dir = makeTmpDir();
  const db = openKernelDb(path.join(dir, 'state.db'));
  const socketPath = path.join(dir, 'kernel.sock');
  const server = new KernelServer(db, { socketPath, groupCommitMs: 2 });
  const client = new KernelClient(socketPath);
  t.after(async () => {
    await client.close();
    await server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await server.start();
  await client.connect();
  await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master' } });
  const post = (kind: string, taskCwd?: string) =>
    client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: {
      targetActorId: 'root', senderId: 'user', kind, readUrgency: 'now',
      payload: { text: 'edit the file', taskCwd },
    } });
  const acquire = (turnId: string, inboxSeqs?: number[]) =>
    client.request<{ claimedInboxSeqs: number[]; leaseEpoch: number }>({
      op: 'turn.acquire', actorId: 'root', turnId, inboxSeqs,
    });
  const take = (turnId: string, leaseEpoch: number, seqs: number[]) =>
    client.request<{ drainedSeqs: number[] }>({
      op: 'inbox.drain', ownerActorId: 'root', turnId, leaseEpoch, seqs,
    });
  const settle = async (turnId: string, leaseEpoch: number, seq: number) => {
    await client.request({ op: 'boundary.commit', boundary: {
      actorId: 'root', turnId, leaseEpoch, actorStatus: 'idle', drainInboxSeqs: [seq],
    } });
    await client.request({ op: 'turn.release', actorId: 'root', turnId, leaseEpoch });
  };
  const first = await post('issue_say', path.join(dir, 'first'));
  const chat = await post('user_message');
  const second = await post('issue_say', path.join(dir, 'second'));
  const task = await acquire('task');
  assert.deepEqual(task.claimedInboxSeqs, [first.inboxSeq]);
  assert.deepEqual((await take('task', task.leaseEpoch, [chat.inboxSeq, second.inboxSeq])).drainedSeqs, []);
  await settle('task', task.leaseEpoch, first.inboxSeq);
  const ordinary = await acquire('chat', [chat.inboxSeq, second.inboxSeq]);
  assert.deepEqual(ordinary.claimedInboxSeqs, [chat.inboxSeq]);
  assert.deepEqual((await take('chat', ordinary.leaseEpoch, [second.inboxSeq])).drainedSeqs, []);
  await settle('chat', ordinary.leaseEpoch, chat.inboxSeq);
  const next = await acquire('next');
  assert.deepEqual(next.claimedInboxSeqs, [second.inboxSeq], JSON.stringify(next));
});

it('owner and urgent deliveries survive the 64 row claim limit', async (t) => {
  const dir = makeTmpDir();
  const db = openKernelDb(path.join(dir, 'state.db'));
  const socketPath = path.join(dir, 'kernel.sock');
  const server = new KernelServer(db, { socketPath, groupCommitMs: 2 });
  const client = new KernelClient(socketPath);
  t.after(async () => {
    await client.close();
    await server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await server.start();
  await client.connect();
  await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master' } });
  const post = (senderId: string, readUrgency = 'normal', kind = 'message') =>
    client.request<{ inboxSeq: number }>({ op: 'inbox.post',
      message: { targetActorId: 'root', senderId, readUrgency, kind, payload: { text: 'report' } } });
  await Promise.all(Array.from({ length: 100 }, () => post('worker')));
  const priority = [await post('user'), await post('im:alice'), await post('worker', 'now'), await post('harness', 'normal', 'alert')];
  const claim = await client.request<{ claimedInboxSeqs: number[] }>({ op: 'turn.acquire', actorId: 'root', turnId: 'priority' });
  assert.equal(claim.claimedInboxSeqs.length, 64);
  for (const { inboxSeq } of priority) assert.ok(claim.claimedInboxSeqs.includes(inboxSeq));
});
