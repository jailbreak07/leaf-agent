// Domain contract suite: turn lease lifecycle, heartbeat fencing, per-seq crash recovery,
// expired lease takeover invariants, and exclusive UDS startup lock.

import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_TURN_LEASE_TTL_MS,
  DEFAULT_WAITING_NODE_GRACE_MS,
  KernelDb,
  KernelServer,
  SpendLedgerMap,
  TurnScheduler,
  claimTurnAttemptInTx,
  openKernelDb,
  recoverInterruptedActorsInTx,
  type AcquireTurnResult,
  type HeartbeatTurnResult,
  type KernelPriorTurnRetry,
  type LiveEvent,
} from '../src/index.ts';
import { dispatchKernelRequest } from '../src/protocol/rpc-dispatcher.ts';
import {
  createTempEnv,
  extractHandlerCtx,
  makeTmpDir,
  seedRootActor,
  sleep,
  startTestKernel,
  waitFor,
} from './helpers.ts';

function seedInbox(
  db: KernelDb,
  actorId: string,
  text: string,
  opts: { senderId?: string; kind?: string; now?: number } = {},
): number {
  const now = opts.now ?? Date.now();
  const info = db.raw
    .prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
       VALUES (?, ?, ?, NULL, ?, 'now', ?, NULL, ?)`,
    )
    .run(actorId, opts.senderId ?? 'user', opts.kind ?? 'message', JSON.stringify({ text }), now, now);
  return Number(info.lastInsertRowid);
}

function seedWorkerActor(db: KernelDb, actorId: string, name: string, now: number, status = 'running'): void {
  db.raw
    .prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, 'worker', ?, 'root', NULL, ?, 'gemini-4-neon', '.', -1, 0, ?)`,
    )
    .run(actorId, name, status, now);
}

function isInboxDrained(db: KernelDb, seq: number): boolean {
  const row = db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seq) as { drained_at: number | null };
  return row.drained_at !== null;
}

function isAddrInUse(err: unknown): boolean {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  const msg = err instanceof Error ? err.message : String(err);
  return code === 'EADDRINUSE' || msg.includes('EADDRINUSE');
}

function durablyTakeClaimedInbox(db: KernelDb, actorId: string, attemptId: string, seq: number, now: number): void {
  db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ? AND target_actor_id = ?`).run(now, seq, actorId);
  db.raw.prepare(`INSERT INTO turn_attempt_takes (actor_id, attempt_id, inbox_seq) VALUES (?, ?, ?)`).run(actorId, attemptId, seq);
}

describe('Per-seq turn crash recovery prevents draining unexecuted inbox messages', () => {
  it('survives a real child SIGKILL immediately after ctx post --end and settles once on Kernel restart', async () => {
    const h = await startTestKernel({ prefix: 'leaf-turn-rec-post-end-kill-', connectClient: false });
    let restartedDb: KernelDb | undefined;
    let restartedServer: KernelServer | undefined;
    try {
      const now = 1_760_000_030_000;
      let seq = 0;
      h.db.inTransaction(() => {
        seedRootActor(h.db, 'root', { budgetCents: -1 });
        seedWorkerActor(h.db, 'w-post-end-kill', 'PostEndKillWorker', now, 'running');
        seq = seedInbox(h.db, 'w-post-end-kill', 'run and report', {
          senderId: 'root', kind: 'delegate', now: now - 1_000,
        });
      });

      const leaseClient = await h.connectClient();
      const acquired = await leaseClient.request<AcquireTurnResult>({
        op: 'turn.acquire', actorId: 'w-post-end-kill', turnId: 'turn-post-end-kill', maxAttempts: 3,
      });
      assert.equal(acquired.ok, true);
      assert.deepEqual(acquired.claimedInboxSeqs, [seq]);
      const attemptId = acquired.attemptId;
      const leaseEpoch = acquired.leaseEpoch;

      const child = fork(new URL('./helpers/post-end-before-crash.ts', import.meta.url), [JSON.stringify({
        dbPath: h.dbPath,
        socketPath: h.sockPath,
        actorId: 'w-post-end-kill',
        turnId: 'turn-post-end-kill',
        leaseEpoch,
      })]);
      const [exitCode, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
      assert.equal(exitCode, null, 'child must not exit cleanly before the kill');
      assert.equal(signal, 'SIGKILL');

      await h.server.close();
      h.db.close();
      restartedDb = openKernelDb(h.dbPath);
      restartedServer = new KernelServer(restartedDb, {
        tracesDir: h.tracesDir,
        socketPath: h.sockPath,
        groupCommitMs: 2,
        idleSweepIntervalMs: 0,
        walCheckpointIntervalMs: 0,
        casGcIntervalMs: 0,
      });
      await restartedServer.start();

      const attempt = restartedDb.raw.prepare(
        `SELECT status, failure_reason FROM turn_attempts WHERE attempt_id = ?`,
      ).get(attemptId) as { status: string; failure_reason: string | null };
      assert.equal(attempt.status, 'completed');
      assert.equal(attempt.failure_reason, 'ctx_post_end_recovered');
      assert.notEqual(
        (restartedDb.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seq) as { drained_at: number | null }).drained_at,
        null,
      );
      assert.equal(
        (restartedDb.raw.prepare(`SELECT status FROM turn_attempt_inbox WHERE attempt_id = ? AND inbox_seq = ?`)
          .get(attemptId, seq) as { status: string }).status,
        'completed',
      );
      assert.equal(
        restartedDb.raw.prepare(`SELECT COUNT(*) AS n FROM messages_meta WHERE actor_id = ? AND kind = 'turn_interrupted'`)
          .get('w-post-end-kill')?.n,
        0,
      );
    } finally {
      await restartedServer?.close().catch(() => {});
      try { restartedDb?.close(); } catch { /* already closed */ }
      await h.cleanup();
    }
  });

  it('recovers a durable ctx post --end as completed without replaying the claimed input', async () => {
    const h = await startTestKernel({ prefix: 'leaf-turn-rec-post-end-', connectClient: false });
    try {
      const ctx = extractHandlerCtx(h.server);
      const now = 1_760_000_000_000;
      let seq = 0;
      h.db.inTransaction(() => {
        seedRootActor(h.db, 'root', { budgetCents: -1 });
        seedWorkerActor(h.db, 'w-post-end', 'PostEndWorker', now, 'running');
        seq = seedInbox(h.db, 'w-post-end', 'run and report', { senderId: 'root', kind: 'delegate', now: now - 1_000 });
        const claim = claimTurnAttemptInTx(h.db.raw, {
          actorId: 'w-post-end', turnId: 'turn-post-end', leaseEpoch: 11,
          attemptId: 'attempt-post-end', ownerConnId: 'runner-post-end', now: now - 500, maxAttempts: 3,
        });
        durablyTakeClaimedInbox(h.db, 'w-post-end', claim.attemptId, seq, now - 250);
        h.db.raw.prepare(`INSERT INTO inbox
          (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
          VALUES ('root', 'w-post-end', 'message', ?, 'now', ?, NULL, ?)`)
          .run(JSON.stringify({ text: 'finished', end: true, turnId: 'turn-post-end', leaseEpoch: 11 }), now - 100, now - 100);
      });

      h.db.inTransaction(() => {
        const recovered = recoverInterruptedActorsInTx(ctx, [{ id: 'w-post-end' }], 'kernel_restart', now);
        assert.deepEqual(recovered.resumedActorIds, []);
        assert.deepEqual(recovered.exhaustedActorIds, []);
      });

      const inbox = h.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seq) as { drained_at: number | null };
      assert.notEqual(inbox.drained_at, null, 'post-end recovery must leave the claimed input drained');
      const attempt = h.db.raw.prepare(`SELECT status, failure_reason FROM turn_attempts WHERE attempt_id = ?`).get('attempt-post-end') as { status: string; failure_reason: string | null };
      assert.equal(attempt.status, 'completed');
      assert.equal(attempt.failure_reason, 'ctx_post_end_recovered');
      const child = h.db.raw.prepare(`SELECT status FROM turn_attempt_inbox WHERE attempt_id = ? AND inbox_seq = ?`).get('attempt-post-end', seq) as { status: string };
      assert.equal(child.status, 'completed');
      assert.equal(h.db.raw.prepare(`SELECT COUNT(*) AS n FROM messages_meta WHERE actor_id = 'w-post-end' AND kind = 'turn_interrupted'`).get()?.n, 0);
    } finally {
      await h.cleanup();
    }
  });

  it('does not let an older end=true turn settle a newer crashed turn, and restores the newer claim', async () => {
    const h = await startTestKernel({ prefix: 'leaf-turn-rec-post-end-old-', connectClient: false });
    try {
      const ctx = extractHandlerCtx(h.server);
      const base = 1_760_000_010_000;
      let firstSeq = 0;
      let secondSeq = 0;
      h.db.inTransaction(() => {
        seedRootActor(h.db, 'root', { budgetCents: -1 });
        seedWorkerActor(h.db, 'w-post-end-old', 'PostEndOldWorker', base, 'running');
        firstSeq = seedInbox(h.db, 'w-post-end-old', 'first', { senderId: 'root', kind: 'delegate', now: base - 2_000 });
        const claim = claimTurnAttemptInTx(h.db.raw, {
          actorId: 'w-post-end-old', turnId: 'turn-old', leaseEpoch: 21,
          attemptId: 'attempt-old', ownerConnId: 'runner-old', now: base - 1_500, maxAttempts: 3,
        });
        durablyTakeClaimedInbox(h.db, 'w-post-end-old', claim.attemptId, firstSeq, base - 1_400);
        h.db.raw.prepare(`INSERT INTO inbox
          (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
          VALUES ('root', 'w-post-end-old', 'message', ?, 'now', ?, NULL, ?)`)
          .run(JSON.stringify({ text: 'old done', end: true, turnId: 'turn-old', leaseEpoch: 21 }), base - 1_300, base - 1_300);
        recoverInterruptedActorsInTx(ctx, [{ id: 'w-post-end-old' }], 'kernel_restart', base - 1_000);
      });

      h.db.inTransaction(() => {
        h.db.raw.prepare(`UPDATE actors SET status = 'running' WHERE id = 'w-post-end-old'`).run();
        secondSeq = seedInbox(h.db, 'w-post-end-old', 'second', { senderId: 'root', kind: 'delegate', now: base - 900 });
        const claim = claimTurnAttemptInTx(h.db.raw, {
          actorId: 'w-post-end-old', turnId: 'turn-new', leaseEpoch: 22,
          attemptId: 'attempt-new', ownerConnId: 'runner-new', now: base - 800, maxAttempts: 3,
        });
        durablyTakeClaimedInbox(h.db, 'w-post-end-old', claim.attemptId, secondSeq, base - 700);
        const recovered = recoverInterruptedActorsInTx(ctx, [{ id: 'w-post-end-old' }], 'runner_disconnect', base - 600);
        assert.deepEqual(recovered.resumedActorIds, ['w-post-end-old']);
      });

      assert.equal((h.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(firstSeq) as { drained_at: number | null }).drained_at !== null, true);
      assert.equal((h.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(secondSeq) as { drained_at: number | null }).drained_at, null);
      assert.equal((h.db.raw.prepare(`SELECT status FROM turn_attempts WHERE attempt_id = 'attempt-new'`).get() as { status: string }).status, 'interrupted');
    } finally {
      await h.cleanup();
    }
  });

  it('restores the claimed input after a non-ending post followed by a crash', async () => {
    const h = await startTestKernel({ prefix: 'leaf-turn-rec-post-progress-', connectClient: false });
    try {
      const ctx = extractHandlerCtx(h.server);
      const now = 1_760_000_020_000;
      let seq = 0;
      h.db.inTransaction(() => {
        seedRootActor(h.db, 'root', { budgetCents: -1 });
        seedWorkerActor(h.db, 'w-post-progress', 'PostProgressWorker', now, 'running');
        seq = seedInbox(h.db, 'w-post-progress', 'run and continue', { senderId: 'root', kind: 'delegate', now: now - 1_000 });
        const claim = claimTurnAttemptInTx(h.db.raw, {
          actorId: 'w-post-progress', turnId: 'turn-progress', leaseEpoch: 31,
          attemptId: 'attempt-progress', ownerConnId: 'runner-progress', now: now - 500, maxAttempts: 3,
        });
        durablyTakeClaimedInbox(h.db, 'w-post-progress', claim.attemptId, seq, now - 250);
        h.db.raw.prepare(`INSERT INTO inbox
          (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
          VALUES ('root', 'w-post-progress', 'message', ?, 'now', ?, NULL, ?)`)
          .run(JSON.stringify({ text: 'progress', turnId: 'turn-progress', leaseEpoch: 31 }), now - 100, now - 100);
        recoverInterruptedActorsInTx(ctx, [{ id: 'w-post-progress' }], 'runner_disconnect', now);
      });

      assert.equal((h.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seq) as { drained_at: number | null }).drained_at, null);
      assert.equal((h.db.raw.prepare(`SELECT status FROM turn_attempts WHERE attempt_id = 'attempt-progress'`).get() as { status: string }).status, 'interrupted');
      assert.equal((h.db.raw.prepare(`SELECT status FROM turn_attempt_inbox WHERE attempt_id = 'attempt-progress' AND inbox_seq = ?`).get(seq) as { status: string }).status, 'interrupted');
    } finally {
      await h.cleanup();
    }
  });

  it('drains only exhausted msg A on attempt 3/3 while leaving newly arrived msg B pending, untainted, and resumed', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-turn-rec-p01-',
      connectClient: false,
      serverOptions: { groupCommitMs: 5, env: { ...process.env, LEAF_TURN_RETRY_MAX_ATTEMPTS: '3' } },
    });
    try {
      const ctx = extractHandlerCtx(h.server);
      const baseNow = 1_760_000_000_000;
      let seqA = 0;
      let seqB = 0;

      h.db.inTransaction(() => {
        seedRootActor(h.db, 'root', { budgetCents: -1 });
        seedWorkerActor(h.db, 'w-crash', 'CrashWorker', baseNow);
        seqA = seedInbox(h.db, 'w-crash', 'Task A that keeps crashing', {
          senderId: 'root',
          kind: 'delegate',
          now: baseNow - 10_000,
        });
      });

      let epoch = 1;
      for (const round of [1, 2]) {
        h.db.inTransaction(() => {
          h.db.raw.prepare(`UPDATE actors SET status = 'running' WHERE id = 'w-crash'`).run();
          claimTurnAttemptInTx(h.db.raw, {
            actorId: 'w-crash',
            turnId: `turn-a-${round}`,
            leaseEpoch: epoch++,
            attemptId: `att-a-${round}`,
            ownerConnId: 'conn-a',
            now: baseNow + round * 1_000 - 500,
            maxAttempts: 3,
          });
          const res = recoverInterruptedActorsInTx(ctx, [{ id: 'w-crash' }], 'runner_disconnect', baseNow + round * 1_000);
          assert.deepEqual(res.resumedActorIds, ['w-crash']);
          assert.deepEqual(res.exhaustedActorIds, []);
        });
      }

      h.db.inTransaction(() => {
        h.db.raw.prepare(`UPDATE actors SET status = 'running' WHERE id = 'w-crash'`).run();
        claimTurnAttemptInTx(h.db.raw, {
          actorId: 'w-crash',
          turnId: 'turn-a-3',
          leaseEpoch: epoch++,
          attemptId: 'att-a-3',
          ownerConnId: 'conn-a',
          now: baseNow + 2_100,
          maxAttempts: 3,
        });
        seqB = seedInbox(h.db, 'w-crash', 'Brand new task B arriving mid-turn', {
          senderId: 'root',
          kind: 'message',
          now: baseNow + 2_500,
        });
      });

      h.db.inTransaction(() => {
        const res = recoverInterruptedActorsInTx(ctx, [{ id: 'w-crash' }], 'runner_disconnect', baseNow + 3_000);
        assert.deepEqual(res.exhaustedActorIds, ['w-crash'], 'actor had an exhausted seq (A)');
        assert.deepEqual(res.resumedActorIds, ['w-crash'], 'actor MUST still be resumed to process fresh msg B');
      });

      assert.equal(isInboxDrained(h.db, seqA), true, 'msg A must be drained after 3/3 failures');
      assert.equal(isInboxDrained(h.db, seqB), false, 'brand-new msg B MUST remain undrained (pending)');

      const alerts = h.db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'root' AND kind = 'alert' ORDER BY seq ASC`)
        .all() as Array<{ payload: string }>;
      assert.equal(alerts.length, 1);
      const alertPayload = JSON.parse(alerts[0]!.payload) as {
        event: string;
        inboxSeqs: number[];
        inboxPreview: Array<{ seq: number; preview: string }>;
        text: string;
      };
      assert.equal(alertPayload.event, 'turn.retry_exhausted');
      assert.deepEqual(alertPayload.inboxSeqs, [seqA], 'escalation inboxSeqs must list ONLY exhausted seq A');
      assert.deepEqual(alertPayload.inboxPreview.map((p) => p.seq), [seqA], 'escalation preview must list ONLY seq A');
      assert.ok(!alertPayload.text.includes('Brand new task B'), 'alert text must not blame msg B');

      const recoveryMsgs = h.db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE actor_id = 'w-crash' AND kind = 'turn_interrupted' ORDER BY created_at ASC`)
        .all() as Array<{ meta: string }>;
      assert.equal(recoveryMsgs.length, 3);
      for (const m of recoveryMsgs) {
        const parsed = JSON.parse(m.meta) as { turnRetry: { inboxSeqs: number[] } };
        assert.ok(!parsed.turnRetry.inboxSeqs.includes(seqB), 'fresh msg B must not appear in A turnRetry records');
      }

      h.db.inTransaction(() => {
        h.db.raw.prepare(`UPDATE actors SET status = 'running' WHERE id = 'w-crash'`).run();
        claimTurnAttemptInTx(h.db.raw, {
          actorId: 'w-crash',
          turnId: 'turn-b-1',
          leaseEpoch: epoch++,
          attemptId: 'att-b-1',
          ownerConnId: 'conn-b',
          now: baseNow + 3_500,
          maxAttempts: 3,
        });
        const resB1 = recoverInterruptedActorsInTx(ctx, [{ id: 'w-crash' }], 'runner_disconnect', baseNow + 4_000);
        assert.deepEqual(resB1.resumedActorIds, ['w-crash']);
        assert.deepEqual(resB1.exhaustedActorIds, []);
      });
      assert.equal(isInboxDrained(h.db, seqB), false, 'msg B must still be pending after its own attempt 1/3');
      const latestBRec = h.db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE actor_id = 'w-crash' AND kind = 'turn_interrupted' ORDER BY created_at DESC LIMIT 1`)
        .get() as { meta: string };
      const parsedBRec = JSON.parse(latestBRec.meta) as { turnRetry: { attempt: number; inboxSeqs: number[]; exhausted: boolean } };
      assert.equal(parsedBRec.turnRetry.attempt, 1);
      assert.deepEqual(parsedBRec.turnRetry.inboxSeqs, [seqB]);
      assert.equal(parsedBRec.turnRetry.exhausted, false);
    } finally {
      await h.cleanup();
    }
  });

  it('keeps fresh msg B untainted when arriving during non-exhausting crash 2/3 of msg A', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-turn-rec-mid-',
      connectClient: false,
      serverOptions: { groupCommitMs: 5, env: { ...process.env, LEAF_TURN_RETRY_MAX_ATTEMPTS: '3' } },
    });
    try {
      const ctx = extractHandlerCtx(h.server);
      const baseNow = 1_760_000_100_000;
      let seqA = 0;
      let seqB = 0;

      h.db.inTransaction(() => {
        seedRootActor(h.db, 'root', { budgetCents: -1 });
        seedWorkerActor(h.db, 'w-mid', 'MidWorker', baseNow);
        seqA = seedInbox(h.db, 'w-mid', 'Task A', { senderId: 'root', kind: 'delegate', now: baseNow - 5_000 });
      });

      let midEpoch = 1;
      h.db.inTransaction(() => {
        claimTurnAttemptInTx(h.db.raw, {
          actorId: 'w-mid',
          turnId: 'turn-mid-1',
          leaseEpoch: midEpoch++,
          attemptId: 'att-mid-1',
          ownerConnId: 'conn-mid',
          now: baseNow + 500,
          maxAttempts: 3,
        });
        recoverInterruptedActorsInTx(ctx, [{ id: 'w-mid' }], 'turn_lease_expired', baseNow + 1_000);
      });

      h.db.inTransaction(() => {
        h.db.raw.prepare(`UPDATE actors SET status = 'running' WHERE id = 'w-mid'`).run();
        claimTurnAttemptInTx(h.db.raw, {
          actorId: 'w-mid',
          turnId: 'turn-mid-2',
          leaseEpoch: midEpoch++,
          attemptId: 'att-mid-2',
          ownerConnId: 'conn-mid',
          now: baseNow + 1_200,
          maxAttempts: 3,
        });
        seqB = seedInbox(h.db, 'w-mid', 'Task B', { senderId: 'root', kind: 'message', now: baseNow + 1_500 });
        const res2 = recoverInterruptedActorsInTx(ctx, [{ id: 'w-mid' }], 'turn_lease_expired', baseNow + 2_000);
        assert.deepEqual(res2.resumedActorIds, ['w-mid']);
        assert.deepEqual(res2.exhaustedActorIds, []);
      });

      h.db.inTransaction(() => {
        h.db.raw.prepare(`UPDATE actors SET status = 'running' WHERE id = 'w-mid'`).run();
        claimTurnAttemptInTx(h.db.raw, {
          actorId: 'w-mid',
          turnId: 'turn-mid-3',
          leaseEpoch: midEpoch++,
          attemptId: 'att-mid-3',
          ownerConnId: 'conn-mid',
          now: baseNow + 2_500,
          maxAttempts: 3,
        });
        const res3 = recoverInterruptedActorsInTx(ctx, [{ id: 'w-mid' }], 'turn_lease_expired', baseNow + 3_000);
        assert.deepEqual(res3.exhaustedActorIds, ['w-mid']);
        assert.deepEqual(res3.resumedActorIds, ['w-mid']);
      });

      assert.equal(isInboxDrained(h.db, seqA), true);
      assert.equal(isInboxDrained(h.db, seqB), false);
    } finally {
      await h.cleanup();
    }
  });

  it('runner.drain applies to its connection only and leaves ordinary disconnects bounded', async t => {
    const h = await startTestKernel({ seed: db => {
      seedRootActor(db, 'root');
      seedWorkerActor(db, 'peer', 'Peer', Date.now(), 'idle');
    } });
    t.after(h.cleanup);
    const planned = await h.connectClient();
    const peer = await h.connectClient();
    const a = seedInbox(h.db, 'root', 'resume');
    const b = seedInbox(h.db, 'peer', 'crash');
    const acquire = (actorId: string) => ({ op: 'turn.acquire' as const, actorId, turnId: actorId, maxAttempts: 1 });
    assert.equal((await planned.request<AcquireTurnResult>(acquire('root'))).ok, true);
    await planned.request({ op: 'runner.drain' });
    assert.equal(h.server.scheduler.isDraining(), false);
    assert.deepEqual(await planned.request(acquire('peer')), { ok: false, actorId: 'peer', reason: 'scheduler_draining' });
    assert.equal((await peer.request<AcquireTurnResult>(acquire('peer'))).ok, true);
    await Promise.all([planned.close(), peer.close()]);
    const db = h.db.raw;
    await waitFor(() => db.prepare('SELECT COUNT(*) AS n FROM release_turn_outcomes').get()?.n === 2);
    assert.equal(isInboxDrained(h.db, a), false);
    assert.equal(isInboxDrained(h.db, b), true);
    const attempt = db.prepare('SELECT failure_reason FROM turn_attempts WHERE actor_id = ?');
    assert.equal(attempt.get('root')?.failure_reason, 'runner_disconnected_during_drain');
    assert.equal(attempt.get('peer')?.failure_reason, 'runner_disconnected_mid_turn');
    const outcome = db.prepare('SELECT outcome_class FROM release_turn_outcomes WHERE actor_id = ?');
    assert.equal(outcome.get('root')?.outcome_class, 'user_abort');
    assert.equal(outcome.get('peer')?.outcome_class, 'local_fault');
  });

  it('a disconnect under scheduler drain preserves mixed retry history across upgrades', async t => {
    let a = 0;
    let b = 0;
    const h = await startTestKernel({ seed: kernel => {
      seedRootActor(kernel, 'root');
      const db = kernel.raw;
      const now = Date.now();
      a = seedInbox(kernel, 'root', 'previous failure', { senderId: 'user', kind: 'user' });
      b = seedInbox(kernel, 'root', 'shutdown only', { senderId: 'user', kind: 'user' });
      // Pre-upgrade: A's first real failure was stored as attempt 2. B has only
      // an interruption with its reason recorded on the parent.
      db.prepare(`INSERT INTO turn_attempts
        (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, failure_reason, started_at, updated_at)
        VALUES ('old1', 'root', 'old1', 1, 1, 3, 'interrupted', 'runner_sigterm', ?, ?),
               ('old2', 'root', 'old2', 2, 2, 3, 'failed', 'failure', ?, ?)`).run(now, now, now, now);
      db.prepare(`INSERT INTO turn_attempt_inbox
        (attempt_id, actor_id, inbox_seq, attempt_num, status, error_signature, consecutive_same_error, updated_at)
        VALUES ('old1', 'root', ?, 1, 'interrupted', NULL, 0, ?),
               ('old1', 'root', ?, 1, 'interrupted', NULL, 0, ?),
               ('old2', 'root', ?, 2, 'failed', 'real-error', 1, ?)`).run(a, now, b, now, a, now);
    } });
    t.after(h.cleanup);
    const db = h.db.raw;

    for (const draining of [true, false]) {
      const runner = await h.connectClient();
      const turnId = draining ? 'deploy' : 'crash';
      const claim = await runner.request<AcquireTurnResult>({ op: 'turn.acquire', actorId: 'root', turnId, maxAttempts: 2 });
      assert.equal(claim.ok, true);
      assert.deepEqual(claim.seqPriorAttempts, { [a]: 1, [b]: 0 });
      assert.equal(claim.priorRetry?.perSeqPrior?.[a]?.errorSignature, 'real-error');
      assert.equal(claim.priorRetry?.perSeqPrior?.[a]?.consecutiveSameErrorCount, 1);
      h.server.scheduler.setDraining(draining);
      await runner.close();
      const outcome = () => db.prepare('SELECT outcome_class FROM release_turn_outcomes WHERE turn_id = ?').get(turnId);
      await waitFor(() => Boolean(outcome()));
      assert.equal(outcome()?.outcome_class, draining ? 'user_abort' : 'local_fault');
      assert.equal(isInboxDrained(h.db, a), !draining);
      assert.equal(isInboxDrained(h.db, b), false);
      h.server.scheduler.setDraining(false);
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE kind = 'alert'").get()?.n, 1);
  });

  it('respects heterogeneous seqAttempts without letting tr.attempt clobber lower-attempt seqs', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-turn-rec-het-',
      connectClient: false,
      serverOptions: { groupCommitMs: 5, env: { ...process.env, LEAF_TURN_RETRY_MAX_ATTEMPTS: '3' } },
    });
    try {
      const ctx = extractHandlerCtx(h.server);
      const baseNow = 1_760_000_200_000;
      let seqHigh = 0;
      let seqLow = 0;

      h.db.inTransaction(() => {
        seedRootActor(h.db, 'root', { budgetCents: -1 });
        seedWorkerActor(h.db, 'w-het', 'HetWorker', baseNow);
        seqHigh = seedInbox(h.db, 'w-het', 'Task high', { senderId: 'root', kind: 'delegate', now: baseNow - 5_000 });
        seqLow = seedInbox(h.db, 'w-het', 'Task low', { senderId: 'root', kind: 'message', now: baseNow - 4_000 });
        h.db.raw
          .prepare(
            `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, started_at, settled_at, updated_at)
             VALUES ('att:het:1', 'w-het', 't-het-1', 1, 1, 3, 'interrupted', ?, ?, ?),
                    ('att:het:2', 'w-het', 't-het-2', 2, 2, 3, 'interrupted', ?, ?, ?)`,
          )
          .run(baseNow - 3_000, baseNow - 2_900, baseNow - 2_900, baseNow - 2_000, baseNow - 1_900, baseNow - 1_900);
        h.db.raw
          .prepare(
            `INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at)
             VALUES ('att:het:1', 'w-het', ?, 1, 'interrupted', ?),
                    ('att:het:2', 'w-het', ?, 2, 'interrupted', ?),
                    ('att:het:2', 'w-het', ?, 1, 'interrupted', ?)`,
          )
          .run(seqHigh, baseNow - 2_900, seqHigh, baseNow - 1_900, seqLow, baseNow - 1_900);
        claimTurnAttemptInTx(h.db.raw, {
          actorId: 'w-het',
          turnId: 't-het-3',
          leaseEpoch: 3,
          attemptId: 'att:het:3',
          ownerConnId: 'conn-het',
          now: baseNow - 500,
          maxAttempts: 3,
        });
      });

      h.db.inTransaction(() => {
        const res = recoverInterruptedActorsInTx(ctx, [{ id: 'w-het' }], 'runner_disconnect', baseNow + 1_000);
        assert.deepEqual(res.exhaustedActorIds, ['w-het']);
        assert.deepEqual(res.resumedActorIds, ['w-het']);
      });

      assert.equal(isInboxDrained(h.db, seqHigh), true, 'seqHigh (prior 2 -> attempt 3) must exhaust and drain');
      assert.equal(isInboxDrained(h.db, seqLow), false, 'seqLow (prior 1 -> attempt 2) must NOT be clobbered by tr.attempt=2');
    } finally {
      await h.cleanup();
    }
  });
});

describe('Renewable turn lease, frozen-runner recovery and fencing', () => {
  it('preserves an active lease across a wall-clock sleep jump and still expires after awake starvation', () => {
    const db = new KernelDb(':memory:');
    const ledger = new SpendLedgerMap();
    let wallNow = 1_000;
    let monotonicNow = 0;
    const scheduler = new TurnScheduler(db, ledger, {
      defaultTurnLeaseTtlMs: 900,
      maxTurnLeaseTtlMs: 10_000,
      leaseClock: { wallNow: () => wallNow, monotonicNow: () => monotonicNow },
    });
    try {
      seedRootActor(db);
      const acquired = scheduler.tryAcquireTurn('agent1', 'sleeping-turn', 'conn:sleeping');
      assert.equal(acquired.ok, true);

      wallNow += 20 * 60_000;
      monotonicNow += 50;
      const afterWake = scheduler.heartbeatTurn('agent1', 'sleeping-turn', acquired.ok ? acquired.leaseEpoch : -1, {
        ownerConnId: 'conn:sleeping',
      });
      assert.equal(afterWake.ok, true, 'first post-wake heartbeat must renew before lease reaping');
      if (afterWake.ok) assert.equal(afterWake.leaseExpiresAt, wallNow + 900);

      wallNow += 901;
      monotonicNow += 901;
      assert.equal(scheduler.listExpiredActiveTurns().length, 1, 'awake heartbeat starvation must expire deterministically');
    } finally {
      scheduler.close();
      db.close();
    }
  });

  it('reclaims expired turn lease after TTL (including 24h jump), renews live long turns via heartbeatTurn, and fences stale epoch', () => {
    const dir = makeTmpDir('leaf-turn-lease-sched-');
    const db = new KernelDb(path.join(dir, 'state.db'));
    const ledger = new SpendLedgerMap();
    const logs: string[] = [];
    const scheduler = new TurnScheduler(db, ledger, {
      logStream: { write: (chunk: string) => { logs.push(chunk); } },
    });

    try {
      seedRootActor(db, 'agent1');
      const t0 = 1_800_000_000_000;

      const acq1 = scheduler.tryAcquireTurn('agent1', 'turn-1', 'conn:1', t0);
      assert.equal(acq1.ok, true);
      assert.equal(acq1.leaseTtlMs, DEFAULT_TURN_LEASE_TTL_MS);
      assert.equal(acq1.leaseExpiresAt, t0 + DEFAULT_TURN_LEASE_TTL_MS);

      const busy = scheduler.tryAcquireTurn('agent1', 'turn-2', 'conn:2', t0 + DEFAULT_TURN_LEASE_TTL_MS - 1);
      assert.deepEqual(busy, { ok: false, reason: 'actor_busy', actorId: 'agent1', activeTurnId: 'turn-1' });

      const hb1 = scheduler.heartbeatTurn('agent1', 'turn-1', acq1.leaseEpoch, {
        now: t0 + 30 * 60 * 1000,
        ownerConnId: 'conn:1',
      });
      assert.equal(hb1.ok, true);
      assert.equal(hb1.leaseExpiresAt, t0 + 30 * 60 * 1000 + DEFAULT_TURN_LEASE_TTL_MS);

      const hb2 = scheduler.heartbeatTurn('agent1', 'turn-1', acq1.leaseEpoch, {
        now: t0 + 60 * 60 * 1000,
        ownerConnId: 'conn:1',
      });
      assert.equal(hb2.ok, true);
      assert.equal(hb2.leaseExpiresAt, t0 + 60 * 60 * 1000 + DEFAULT_TURN_LEASE_TTL_MS);

      const badEpoch = scheduler.heartbeatTurn('agent1', 'turn-1', acq1.leaseEpoch + 99, {
        now: t0 + 61 * 60 * 1000,
        ownerConnId: 'conn:1',
      });
      assert.equal(badEpoch.ok, false);
      assert.equal(badEpoch.reason, 'not_owned');

      const badConn = scheduler.heartbeatTurn('agent1', 'turn-1', acq1.leaseEpoch, {
        now: t0 + 61 * 60 * 1000,
        ownerConnId: 'conn:2',
      });
      assert.equal(badConn.ok, false);
      assert.equal(badConn.reason, 'not_owned');

      const t24h = t0 + 24 * 60 * 60 * 1000;
      const hbLate = scheduler.heartbeatTurn('agent1', 'turn-1', acq1.leaseEpoch, {
        now: t24h,
        ownerConnId: 'conn:1',
      });
      assert.equal(hbLate.ok, false);
      assert.equal(hbLate.reason, 'lease_expired');

      const acq2 = scheduler.tryAcquireTurn('agent1', 'turn-2', 'conn:2', t24h);
      assert.equal(acq2.ok, true);
      assert.ok(acq2.leaseEpoch > acq1.leaseEpoch, 'new leaseEpoch must strictly fence old epoch');

      const staleRel = scheduler.releaseTurn('agent1', 'turn-1', t24h + 100, acq1.leaseEpoch);
      assert.equal(staleRel.released, false);
      assert.equal(staleRel.reason, 'not_owned');

      const metrics = scheduler.getMetrics(t24h + 500);
      assert.equal(metrics.totalTurnHeartbeats, 2);
      assert.equal(metrics.totalLeaseExpirations, 1);
      assert.equal(metrics.activeTurnDetails.length, 1);
      assert.equal(metrics.activeTurnDetails[0]!.turnId, 'turn-2');
      assert.equal(metrics.activeTurnDetails[0]!.leaseEpoch, acq2.leaseEpoch);
      assert.equal(metrics.activeTurnDetails[0]!.idleMs, 500);
      assert.equal(metrics.activeTurnDetails[0]!.expired, false);
      assert.ok(
        logs.some((l) => l.includes('kernel.scheduler.turn_lease_expired') && l.includes('"turn-1"')),
        'structured turn_lease_expired log must be emitted',
      );
    } finally {
      scheduler.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejected acquires preserve the expired turn for exactly one reaper pass', () => {
    const db = new KernelDb(':memory:');
    const scheduler = new TurnScheduler(db, new SpendLedgerMap());
    try {
      seedRootActor(db);
      const acquired = scheduler.tryAcquireTurn('agent1', 'old', 'conn:1');
      assert.equal(acquired.ok, true);
      const now = acquired.leaseExpiresAt;
      scheduler.setDraining(true, { now: now - 1000 });
      for (const id of ['old', 'new']) {
        assert.deepEqual(scheduler.tryAcquireTurn('agent1', id, 'conn:2', now), {
          ok: false,
          reason: 'scheduler_draining',
          actorId: 'agent1',
        });
      }
      scheduler.setDraining(false, { now });
      db.raw.exec("UPDATE actors SET status='held' WHERE id='agent1'");
      assert.deepEqual(scheduler.tryAcquireTurn('agent1', 'new', 'conn:2', now), {
        ok: false,
        reason: 'actor_held',
        actorId: 'agent1',
      });
      assert.equal(scheduler.getMetrics(now).totalLeaseExpirations, 0);
      const expired = scheduler.listExpiredActiveTurns(now);
      assert.equal(expired.length, 1);
      const args = ['agent1', 'old', acquired.leaseEpoch, now] as const;
      assert.equal(scheduler.markTurnRecoveringIfExpired(...args), expired[0]);
      const detached = scheduler.detachTurnForLeaseExpiry(...args);
      assert.equal(detached, expired[0]);
      scheduler.finishLeaseExpiryRecovery('agent1', acquired.leaseEpoch, detached, now);
      assert.equal(scheduler.getMetrics(now).totalLeaseExpirations, 1);
      assert.deepEqual(scheduler.listExpiredActiveTurns(now), []);
    } finally {
      scheduler.close();
      db.close();
    }
  });

  it('claims only the original interrupted remote batch and fences concurrent or stale receipts', async (t) => {
    const dir = makeTmpDir('receipt-');
    let h: Awaited<ReturnType<typeof startTestKernel>>;
    t.after(async () => {
      await h?.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const first = await startTestKernel({ dir });
    const claims = new Map<string, { receiptEpoch: number; inboxSeqs: number[] }>();
    const remoteNodeId = 'node-a';
    try {
      seedRootActor(first.db, 'root');
      for (const actorId of ['saved', 'no-receipt', 'partial', 'reused', 'local', 'cancelled']) {
        seedWorkerActor(first.db, actorId, actorId, Date.now(), 'idle');
        const inboxSeqs = ['A', 'B'].map(text => seedInbox(first.db, actorId, text));
        const granted = await first.client.request<AcquireTurnResult>({
          op: 'turn.acquire', actorId, turnId: actorId, inboxSeqs,
          ...(actorId !== 'local' ? { remoteNodeId } : {}),
        });
        assert.ok(granted.ok);
        claims.set(actorId, { receiptEpoch: granted.leaseEpoch, inboxSeqs });
        if (actorId === 'cancelled') await first.client.request({
          op: 'turn.release', actorId, turnId: actorId, leaseEpoch: granted.leaseEpoch, outcome: 'interrupted',
        });
      }
    } finally {
      await first.cleanup();
    }
    h = await startTestKernel({ dir });
    const other = await h.connectClient();
    const recover = (actorId: string) => ({
      op: 'turn.recover_remote_receipt' as const, actorId, turnId: actorId, remoteNodeId, ...claims.get(actorId)!,
    });
    const saved = recover('saved');
    const late = seedInbox(h.db, 'saved', 'arrived after execution');
    const noReceipt = await h.client.request<AcquireTurnResult>({
      op: 'turn.acquire', actorId: 'no-receipt', turnId: 'fresh', remoteNodeId,
    });
    assert.ok(noReceipt.ok);
    assert.deepEqual(noReceipt.claimedInboxSeqs, claims.get('no-receipt')!.inboxSeqs);
    h.db.raw.prepare('UPDATE inbox SET drained_at=? WHERE seq=?').run(Date.now(), claims.get('partial')!.inboxSeqs[0]!);
    const reused = await other.request<AcquireTurnResult>({
      op: 'turn.acquire', actorId: 'reused', turnId: 'reused', remoteNodeId,
    });
    assert.ok(reused.ok);
    for (const request of [
      recover('partial'), recover('local'), recover('cancelled'), recover('reused'),
      { ...saved, remoteNodeId: 'node-b' }, { ...saved, receiptEpoch: saved.receiptEpoch + 1 },
      { ...saved, inboxSeqs: saved.inboxSeqs.slice(1) }, { ...saved, inboxSeqs: [...saved.inboxSeqs, late] },
    ]) {
      assert.deepEqual(await h.client.request(request), { ok: false, reason: 'stale_receipt' });
    }
    assert.equal(h.server.scheduler.getActiveTurn('reused')?.leaseEpoch, reused.leaseEpoch);
    const [a, b] = await Promise.all([h.client, h.client].map(c => c.request<AcquireTurnResult>(saved)));
    assert.ok(a.ok && b.ok && a.leaseEpoch === b.leaseEpoch && a.leaseEpoch > saved.receiptEpoch);
    assert.deepEqual(await other.request(saved), { ok: false, reason: 'actor_busy' });
    assert.equal((await h.client.request<HeartbeatTurnResult>({
      op: 'turn.heartbeat', actorId: 'saved', turnId: 'saved', remoteNodeId, leaseEpoch: saved.receiptEpoch,
    })).ok, false);
    assert.equal(h.server.scheduler.getActiveTurn('saved')?.leaseEpoch, a.leaseEpoch);
    assert.deepEqual(h.db.raw.prepare(`SELECT inbox_seq FROM turn_attempt_inbox
      WHERE actor_id='saved' AND status='running' ORDER BY inbox_seq`).all().map(r => r.inbox_seq), saved.inboxSeqs);
    assert.equal(isInboxDrained(h.db, late), false);
  });

  it('only a disconnected gateway lease can rebind, on the same node and epoch, before expiry', async (t) => {
    const h = await startTestKernel({ seed: db => seedRootActor(db, 'agent1') });
    t.after(h.cleanup);
    const next = await h.connectClient();
    const identity = { actorId: 'agent1', turnId: 'remote-turn', remoteNodeId: 'mac' };
    const acq = await h.client.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', ...identity });
    assert.ok(acq.ok);
    const heartbeat = { op: 'turn.heartbeat' as const, ...identity, leaseEpoch: acq.leaseEpoch };
    assert.equal((await next.request<HeartbeatTurnResult>(heartbeat)).ok, false);
    await h.client.close();
    const active = () => h.server.scheduler.getActiveTurn(identity.actorId);
    await waitFor(() => active()?.gatewayDisconnected === true, 1_000);
    assert.ok(active()!.expiresAt <= Date.now() + DEFAULT_WAITING_NODE_GRACE_MS);
    for (const override of [{ remoteNodeId: 'other' }, { remoteNodeId: undefined }, { leaseEpoch: acq.leaseEpoch + 1 }]) {
      assert.equal((await next.request<HeartbeatTurnResult>({ ...heartbeat, ...override })).ok, false);
    }
    assert.equal((await next.request<HeartbeatTurnResult>(heartbeat)).ok, true);
    assert.ok(active()!.expiresAt > Date.now() + DEFAULT_WAITING_NODE_GRACE_MS);
    assert.equal(active()!.leaseEpoch, acq.leaseEpoch);
    await next.close();
    await waitFor(() => active()?.gatewayDisconnected === true, 1_000);
    const expired = h.server.scheduler.heartbeatTurn(identity.actorId, identity.turnId, acq.leaseEpoch, {
      now: active()!.expiresAt, ownerConnId: 'conn:late', remoteNodeId: identity.remoteNodeId,
    });
    assert.ok(!expired.ok && expired.reason === 'lease_expired');
  });

  it('the automatic reaper reclaims a disconnected remote turn if no node returns', async (t) => {
    let seq = 0;
    const h = await startTestKernel({ seed(db) {
      seedRootActor(db, 'agent1');
      seq = seedInbox(db, 'agent1', 'remote work');
    } });
    t.after(h.cleanup);
    const next = await h.connectClient();
    const actorId = 'agent1';
    // Use the shorter execution deadline to exercise the real timer without
    // sleeping through the entire production grace period in every CI run.
    const lease = await h.client.request<{ ok: boolean; leaseEpoch: number }>({
      op: 'turn.acquire', actorId, turnId: 'disconnected', remoteNodeId: 'mac', leaseTtlMs: 500,
    });
    assert.ok(lease.ok);
    await h.client.close();
    const active = () => h.server.scheduler.getActiveTurn(actorId);
    await waitFor(() => active()?.gatewayDisconnected === true, 1_000);
    const until = active()!.expiresAt;
    await waitFor(() => !active() && !h.server.scheduler.isActorRecovering(actorId), 3_000);
    assert.ok(Date.now() >= until);
    const row = h.db.raw.prepare('SELECT status, recovery_source FROM turn_attempts WHERE turn_id=?').get('disconnected');
    assert.equal(row?.status, 'interrupted');
    assert.equal(row?.recovery_source, 'turn_lease_expired');
    const retry = await next.request<{ ok: boolean; leaseEpoch: number; claimedInboxSeqs: number[] }>({
      op: 'turn.acquire', actorId, turnId: 'replacement',
    });
    assert.ok(retry.ok && retry.leaseEpoch > lease.leaseEpoch);
    assert.deepEqual(retry.claimedInboxSeqs, [seq]);
  });

  it('reclaims frozen runner turn over open UDS via automatic reaper, wakes Master, and rejects stale boundary/compact/release commits', async () => {
    let seq1 = 0;
    const h = await startTestKernel({
      prefix: 'leaf-turn-lease-e2e-',
      seed: (db) => {
        seedRootActor(db, 'agent1');
        seq1 = seedInbox(db, 'agent1', 'Master task while runner-1 freezes');
      },
      serverOptions: {
        disableTimers: true,
        defaultTurnLeaseTtlMs: 180,
        maxTurnLeaseTtlMs: 10_000,
      },
    });
    const client1 = h.client;
    const client2 = await h.connectClient();

    try {
      const c1Interrupts: Array<Record<string, unknown>> = [];
      client1.onNotify((n) => {
        if (n.event === 'interrupt') c1Interrupts.push(n as unknown as Record<string, unknown>);
      });

      const wakeups: Array<{ actorId: string; reason: string }> = [];
      h.server.scheduler.onWakeup((ev) => wakeups.push({ actorId: ev.actorId, reason: ev.reason }));

      const acq1 = await client1.request<{
        ok: true;
        turnId: string;
        leaseEpoch: number;
        attemptId: string;
        leaseTtlMs: number;
        leaseExpiresAt: number;
      }>({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-frozen-1',
        leaseTtlMs: 180,
      });
      assert.equal(acq1.ok, true);
      assert.equal(acq1.leaseTtlMs, 180);

      const resBudget = await client1.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'agent1',
        reservationId: 'res-frozen-1',
        amountCents: 250,
      });
      assert.equal(resBudget.ok, true);

      await sleep(90);
      const hb = await client1.request<HeartbeatTurnResult>({
        op: 'turn.heartbeat',
        actorId: 'agent1',
        turnId: 'turn-frozen-1',
        leaseEpoch: acq1.leaseEpoch,
      });
      assert.equal(hb.ok, true);

      await sleep(90);
      await client1.request({
        op: 'live.publish',
        event: { actorId: 'agent1', turnId: 'turn-frozen-1', kind: 'status', ts: Date.now(), text: 'tool_running' },
      });
      const expiresAfterLivePublish = h.server.scheduler.getActiveTurn('agent1')?.expiresAt;

      await sleep(30);
      await client1.request({ op: 'ping' });

      assert.equal(h.server.scheduler.getActiveTurn('agent1')?.leaseEpoch, acq1.leaseEpoch);
      assert.equal(
        h.server.scheduler.getActiveTurn('agent1')?.expiresAt,
        expiresAfterLivePublish,
        'connection-level ping MUST NOT renew per-turn lease TTL (F7)',
      );
      assert.equal(h.server.scheduler.getMetrics().totalLeaseExpirations, 0);

      await waitFor(
        () =>
          h.server.scheduler.getActiveTurn('agent1') === undefined &&
          !h.server.scheduler.isActorRecovering('agent1') &&
          h.server.scheduler.getMetrics().totalLeaseExpirations >= 1,
        2_500,
      );

      const actorRow = h.db.raw.prepare(`SELECT status FROM actors WHERE id = 'agent1'`).get() as { status: string };
      assert.equal(actorRow.status, 'idle', 'Master status must be reset to idle so healthy runners can pick it up');

      const attemptRow = h.db.raw
        .prepare(`SELECT status, failure_reason, recovery_source FROM turn_attempts WHERE attempt_id = ?`)
        .get(acq1.attemptId) as { status: string; failure_reason: string; recovery_source: string };
      assert.equal(attemptRow.status, 'interrupted');
      assert.equal(attemptRow.failure_reason, 'turn_lease_expired_mid_turn');
      assert.equal(attemptRow.recovery_source, 'turn_lease_expired');

      assert.equal(h.server.ledger.getReservation('res-frozen-1'), undefined, 'dangling budget reservation must be released');
      assert.ok(
        wakeups.some((w) => w.actorId === 'agent1' && w.reason === 'lease_expired_recovery'),
        'Master must receive lease_expired_recovery wakeup for pending inbox',
      );
      await waitFor(() => c1Interrupts.some((i) => i.reason === 'turn_lease_expired'), 1_000);

      const acq2 = await client2.request<{
        ok: true;
        turnId: string;
        leaseEpoch: number;
        claimedInboxSeqs: number[];
      }>({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-healthy-2',
        leaseTtlMs: 2_000,
      });
      assert.equal(acq2.ok, true);
      assert.ok(acq2.leaseEpoch > acq1.leaseEpoch);
      assert.deepEqual(acq2.claimedInboxSeqs, [seq1]);

      await assert.rejects(
        () =>
          client1.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'agent1',
              turnId: 'turn-frozen-1',
              leaseEpoch: acq1.leaseEpoch,
              drainInboxSeqs: [seq1],
              messages: [{ id: 'msg-stale-1', role: 'assistant', kind: 'assistant', summary: 'duplicate commit' }],
            },
          }),
        (err: unknown) => (err as { code?: string })?.code === 'TURN_NOT_OWNED',
      );

      await assert.rejects(
        () =>
          client1.request({
            op: 'compact.commit',
            compact: {
              actorId: 'agent1',
              turnId: 'turn-frozen-1',
              leaseEpoch: acq1.leaseEpoch,
              notes: [{ content: 'stale compact' }],
            },
          }),
        (err: unknown) => (err as { code?: string })?.code === 'TURN_NOT_OWNED',
      );

      const staleRelease = await client1.request<{ released: boolean; reason?: string }>({
        op: 'turn.release',
        actorId: 'agent1',
        turnId: 'turn-frozen-1',
        leaseEpoch: acq1.leaseEpoch,
      });
      assert.equal(staleRelease.released, false);
      assert.equal(staleRelease.reason, 'not_owned');

      const staleHb = await client1.request<HeartbeatTurnResult>({
        op: 'turn.heartbeat',
        actorId: 'agent1',
        turnId: 'turn-frozen-1',
        leaseEpoch: acq1.leaseEpoch,
      });
      assert.equal(staleHb.ok, false);
      assert.equal(staleHb.reason, 'not_owned');

      await assert.rejects(
        () =>
          client2.request({
            op: 'turn.heartbeat',
            actorId: 'agent1',
            turnId: 'turn-healthy-2',
            leaseEpoch: acq2.leaseEpoch,
            ttlMs: -5,
          }),
        (err: unknown) => (err as { code?: string })?.code === 'INVALID_ARGUMENT',
      );
      await assert.rejects(
        () => client2.request({ op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-bad', leaseTtlMs: 0 }),
        (err: unknown) => (err as { code?: string })?.code === 'INVALID_ARGUMENT',
      );

      const staleMsg = h.db.raw.prepare(`SELECT id FROM messages_meta WHERE id = 'msg-stale-1'`).get();
      assert.equal(staleMsg, undefined);

      const commit2 = await client2.request<{ drained: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1',
          turnId: 'turn-healthy-2',
          leaseEpoch: acq2.leaseEpoch,
          drainInboxSeqs: [seq1],
          actorStatus: 'idle',
          turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 1 },
          messages: [{ id: 'msg-healthy-2', role: 'assistant', kind: 'assistant', summary: 'recovered ok' }],
        },
      });
      assert.equal(commit2.drained, 1);

      const rel2 = await client2.request<{ released: boolean }>({
        op: 'turn.release',
        actorId: 'agent1',
        turnId: 'turn-healthy-2',
        leaseEpoch: acq2.leaseEpoch,
      });
      assert.equal(rel2.released, true);
    } finally {
      await h.cleanup();
    }
  });

  it('sends turn_lease_expired interrupt to prevTurn.ownerConnId and counts expired takeovers toward maxAttempts instead of resetting attemptNum', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-lease-takeover-retry-',
      serverOptions: { disableTimers: true, groupCommitMs: 1, defaultTurnLeaseTtlMs: 60_000 },
    });
    const tracker = (h.server as unknown as { inflightTracker: { handleExpiredTurnLeases: () => void } }).inflightTracker;
    const origHandleExpired = tracker.handleExpiredTurnLeases.bind(tracker);
    tracker.handleExpiredTurnLeases = () => {};

    const liveEvents: LiveEvent[] = [];
    const unsubLive = h.server.onLocalLive((ev) => liveEvents.push(ev));
    const client1 = h.client;
    const client2 = await h.connectClient();
    const c1Interrupts: Array<{ actorId?: string; turnId?: string; leaseEpoch?: number; reason?: string }> = [];
    client1.onNotify((n) => {
      if (n.event === 'interrupt') {
        c1Interrupts.push({
          actorId: n.actorId,
          turnId: n.turnId,
          leaseEpoch: n.leaseEpoch,
          reason: n.reason,
        });
      }
    });

    try {
      await client1.request({
        op: 'actor.upsert',
        actor: { id: 'actor-poison', kind: 'worker', name: 'WorkerPoison', status: 'idle' },
      });

      const posted = await client1.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-poison',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: 'poison-pill message' },
        },
      });
      const poisonSeq = posted.inboxSeq;

      const acq1 = await client1.request<{
        ok: true;
        turnId: string;
        leaseEpoch: number;
        attemptId: string;
        attemptNum: number;
        maxAttempts: number;
        claimedInboxSeqs: number[];
        seqPriorAttempts: Record<string, number>;
        priorRetry: KernelPriorTurnRetry | null;
      }>({
        op: 'turn.acquire',
        actorId: 'actor-poison',
        turnId: 'turn-p-1',
        leaseTtlMs: 40,
        maxAttempts: 3,
      });
      assert.equal(acq1.ok, true);
      assert.equal(acq1.attemptNum, 1);
      assert.deepEqual(acq1.claimedInboxSeqs, [poisonSeq]);
      assert.equal(acq1.seqPriorAttempts[String(poisonSeq)], 0);
      assert.equal(acq1.priorRetry, null);

      await client1.request({
        op: 'budget.reserve',
        actorId: 'actor-poison',
        reservationId: 'res-poison-dangling',
        amountCents: 120,
      });
      assert.ok(h.server.ledger.getReservation('res-poison-dangling'));

      await sleep(70);

      const acq2 = await client2.request<{
        ok: true;
        turnId: string;
        leaseEpoch: number;
        attemptId: string;
        attemptNum: number;
        maxAttempts: number;
        claimedInboxSeqs: number[];
        seqPriorAttempts: Record<string, number>;
        priorRetry: KernelPriorTurnRetry | null;
      }>({
        op: 'turn.acquire',
        actorId: 'actor-poison',
        turnId: 'turn-p-2',
        leaseTtlMs: 40,
        maxAttempts: 3,
      });
      assert.equal(acq2.ok, true);
      assert.ok(acq2.leaseEpoch > acq1.leaseEpoch);
      assert.equal(acq2.attemptNum, 2, 'expired takeover must increment attemptNum to 2');
      assert.equal(acq2.seqPriorAttempts[String(poisonSeq)], 1);
      assert.ok(acq2.priorRetry, 'priorRetry must reflect expired prior attempt');
      assert.equal(acq2.priorRetry.attempt, 1);
      assert.equal(acq2.priorRetry.interrupted, true);
      assert.equal(acq2.priorRetry.reason, 'turn_lease_expired_mid_turn');
      assert.equal(acq2.priorRetry.recoverySource, 'turn_lease_expired');

      await waitFor(
        () =>
          c1Interrupts.some(
            (i) =>
              i.actorId === 'actor-poison' &&
              i.turnId === 'turn-p-1' &&
              i.leaseEpoch === acq1.leaseEpoch &&
              i.reason === 'turn_lease_expired',
          ),
        1_000,
      );
      assert.ok(
        liveEvents.some(
          (e) =>
            e.actorId === 'actor-poison' &&
            e.turnId === 'turn-p-1' &&
            e.text === 'lease_expired' &&
            e.meta?.reason === 'turn_lease_expired',
        ),
        'live lease_expired status event must be broadcast on expired takeover',
      );

      assert.equal(h.server.ledger.getReservation('res-poison-dangling'), undefined);

      const att1Row = h.db.raw
        .prepare(`SELECT status, failure_reason, recovery_source FROM turn_attempts WHERE attempt_id = ?`)
        .get(acq1.attemptId) as { status: string; failure_reason: string; recovery_source: string };
      assert.equal(att1Row.status, 'interrupted');
      assert.equal(att1Row.failure_reason, 'turn_lease_expired_mid_turn');
      assert.equal(att1Row.recovery_source, 'turn_lease_expired');

      const tai1Row = h.db.raw
        .prepare(`SELECT status, failure_reason FROM turn_attempt_inbox WHERE attempt_id = ? AND inbox_seq = ?`)
        .get(acq1.attemptId, poisonSeq) as { status: string; failure_reason: string };
      assert.equal(tai1Row.status, 'interrupted');
      assert.equal(tai1Row.failure_reason, 'turn_lease_expired_mid_turn');

      await sleep(70);
      const acq3 = await client1.request<{
        ok: true;
        attemptNum: number;
        seqPriorAttempts: Record<string, number>;
        priorRetry: KernelPriorTurnRetry | null;
      }>({
        op: 'turn.acquire',
        actorId: 'actor-poison',
        turnId: 'turn-p-3',
        leaseTtlMs: 40,
        maxAttempts: 3,
      });
      assert.equal(acq3.ok, true);
      assert.equal(acq3.attemptNum, 3);
      assert.equal(acq3.seqPriorAttempts[String(poisonSeq)], 2);
      assert.equal(acq3.priorRetry?.attempt, 2);

      await sleep(70);
      const acq4 = await client2.request<{
        ok: true;
        attemptNum: number;
        maxAttempts: number;
        seqPriorAttempts: Record<string, number>;
        priorRetry: KernelPriorTurnRetry | null;
      }>({
        op: 'turn.acquire',
        actorId: 'actor-poison',
        turnId: 'turn-p-4',
        leaseTtlMs: 2_000,
        maxAttempts: 3,
      });
      assert.equal(acq4.ok, true);
      assert.equal(acq4.attemptNum, 4, 'poison-pill message must reach attemptNum > maxAttempts');
      assert.equal(acq4.maxAttempts, 3);
      assert.equal(acq4.seqPriorAttempts[String(poisonSeq)], 3);
      assert.equal(acq4.priorRetry?.attempt, 3);
    } finally {
      tracker.handleExpiredTurnLeases = origHandleExpired;
      unsubLive();
      await h.cleanup();
    }
  });

  it('defers expired takeover while boundary.commit is in flight (pendingCommitActors) and excludes pendingCommitReservations from releaseByOwnerAndActor', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-lease-takeover-inflight-',
      connectClient: false,
      serverOptions: { disableTimers: true, groupCommitMs: 1, defaultTurnLeaseTtlMs: 60_000 },
    });
    const tracker = (h.server as unknown as { inflightTracker: { handleExpiredTurnLeases: () => void } }).inflightTracker;
    tracker.handleExpiredTurnLeases = () => {};

    try {
      const rpcDeps = (h.server as unknown as { rpcDeps: Parameters<typeof dispatchKernelRequest>[0] }).rpcDeps;
      await dispatchKernelRequest(
        rpcDeps,
        { id: 'req-upsert-1', op: 'actor.upsert', actor: { id: 'actor-inflight', kind: 'worker', name: 'WorkerInflight', status: 'idle' } },
        'local-1',
      );

      const acq1 = (await dispatchKernelRequest(
        rpcDeps,
        { id: 'req-acq-1', op: 'turn.acquire', actorId: 'actor-inflight', turnId: 'turn-if-1', leaseTtlMs: 40 },
        'local-1',
      )) as { ok: true; leaseEpoch: number };
      assert.equal(acq1.ok, true);

      h.server.ledger.reserve('actor-inflight', 'res-free', 100, Date.now(), 'local-1');
      h.server.ledger.reserve('actor-inflight', 'res-protected', 200, Date.now(), 'local-1');

      await sleep(70);

      const blockedDeps = {
        ...rpcDeps,
        hasPendingBoundaryCommitForActor: (cId: string, aId: string) =>
          cId === 'local-1' && aId === 'actor-inflight',
        getPendingCommitReservationIds: () => new Set(['res-protected']),
      };
      const blockedRes = (await dispatchKernelRequest(
        blockedDeps,
        { id: 'req-acq-2', op: 'turn.acquire', actorId: 'actor-inflight', turnId: 'turn-if-2', leaseTtlMs: 5_000 },
        'local-2',
      )) as { ok: false; reason: string; activeTurnId?: string };
      assert.equal(blockedRes.ok, false);
      assert.equal(blockedRes.reason, 'actor_busy');
      assert.equal(blockedRes.activeTurnId, 'turn-if-1');
      assert.equal(h.server.scheduler.getActiveTurn('actor-inflight')?.leaseEpoch, acq1.leaseEpoch);
      assert.ok(h.server.ledger.getReservation('res-free'), 'blocked takeover must not release res-free');
      assert.ok(h.server.ledger.getReservation('res-protected'), 'blocked takeover must not release res-protected');

      const partialDeps = {
        ...rpcDeps,
        hasPendingBoundaryCommitForActor: () => false,
        getPendingCommitReservationIds: () => new Set(['res-protected']),
      };
      const takeoverRes = (await dispatchKernelRequest(
        partialDeps,
        { id: 'req-acq-3', op: 'turn.acquire', actorId: 'actor-inflight', turnId: 'turn-if-2', leaseTtlMs: 5_000 },
        'local-2',
      )) as { ok: true; leaseEpoch: number };
      assert.equal(takeoverRes.ok, true);
      assert.ok(takeoverRes.leaseEpoch > acq1.leaseEpoch);
      assert.equal(h.server.ledger.getReservation('res-free'), undefined, 'non-pending reservation must be released');
      assert.ok(
        h.server.ledger.getReservation('res-protected'),
        'reservation in pendingCommitReservations must NOT be released prematurely',
      );
    } finally {
      await h.cleanup();
    }
  });

  it('real BoundaryInflightTracker wiring blocks expired takeover while boundary.commit is queued in GroupCommitQueue', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-lease-takeover-tracker-',
      serverOptions: { disableTimers: true, groupCommitMs: 60, defaultTurnLeaseTtlMs: 60_000 },
    });
    const tracker = (
      h.server as unknown as {
        inflightTracker: {
          handleExpiredTurnLeases: () => void;
          hasPendingCommitForActor: (connId: string, actorId: string) => boolean;
          getPendingCommitReservationIds: () => Set<string> | undefined;
        };
      }
    ).inflightTracker;
    tracker.handleExpiredTurnLeases = () => {};

    const client1 = h.client;
    const client2 = await h.connectClient();
    try {
      await client1.request({
        op: 'actor.upsert',
        actor: { id: 'actor-real-if', kind: 'worker', name: 'WorkerRealIf', status: 'idle' },
      });

      const acq1 = await client1.request<{ ok: true; leaseEpoch: number }>({
        op: 'turn.acquire',
        actorId: 'actor-real-if',
        turnId: 'turn-real-1',
        leaseTtlMs: 35,
      });
      assert.equal(acq1.ok, true);

      await client1.request({
        op: 'budget.reserve',
        actorId: 'actor-real-if',
        reservationId: 'res-real-if',
        amountCents: 75,
      });

      const commitPromise = client1.request<{ seq: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'actor-real-if',
          turnId: 'turn-real-1',
          leaseEpoch: acq1.leaseEpoch,
          reservationId: 'res-real-if',
          spentCents: 25,
          messages: [{ id: 'msg-real-if-1', role: 'assistant', kind: 'assistant', summary: 'in-flight commit' }],
        },
      });

      await waitFor(() => tracker.getPendingCommitReservationIds()?.has('res-real-if') === true, 1_000);
      const active = h.server.scheduler.getActiveTurn('actor-real-if');
      assert.ok(active);
      assert.equal(tracker.hasPendingCommitForActor(active.ownerConnId, 'actor-real-if'), true);

      (active as { expiresAt: number }).expiresAt = Date.now() - 10;

      const acq2Promise = client2.request<{ ok: boolean; reason?: string; activeTurnId?: string }>({
        op: 'turn.acquire',
        actorId: 'actor-real-if',
        turnId: 'turn-real-2',
        leaseTtlMs: 5_000,
      });

      const [commitSettled, acq2Res] = await Promise.all([
        commitPromise.then(
          (value) => ({ ok: true as const, value }),
          (err) => ({ ok: false as const, err }),
        ),
        acq2Promise,
      ]);
      assert.ok(commitSettled, 'in-flight boundary.commit must settle cleanly');
      assert.equal(acq2Res.ok, false, 'turn.acquire must not preempt while boundary.commit is in flight');
      assert.equal(acq2Res.reason, 'actor_busy');
      assert.equal(acq2Res.activeTurnId, 'turn-real-1');
      assert.ok(h.server.ledger.getReservation('res-real-if'));
    } finally {
      await h.cleanup();
    }
  });
});

describe('Kernel exclusive UDS bind before startup recovery & heartbeat DB terminal check', () => {
  it('competing KernelServer.start() fails with EADDRINUSE without touching active state.db turns or actors', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-start-lock-',
      serverOptions: { groupCommitMs: 1, disableTimers: true },
    });
    try {
      await h.client.request({
        id: 'upsert-1',
        op: 'actor.upsert',
        actor: { id: 'w-live', kind: 'worker', name: 'Live Worker', status: 'idle' },
      });
      await h.client.request({
        id: 'post-1',
        op: 'inbox.post',
        message: { targetActorId: 'w-live', senderId: 'agent1', kind: 'message', payload: { text: 'do work' } },
      });

      const acq = (await h.client.request({
        id: 'acq-1',
        op: 'turn.acquire',
        actorId: 'w-live',
        turnId: 'gw-turn-live-1',
      })) as { ok: true; leaseEpoch: number; attemptId: string };
      assert.equal(acq.ok, true);

      const queryAttempt = () =>
        h.db.raw
          .prepare(
            `SELECT status, failure_reason, recovery_source
             FROM turn_attempts
             WHERE actor_id = 'w-live' AND turn_id = 'gw-turn-live-1' AND lease_epoch = ?`,
          )
          .get(acq.leaseEpoch) as {
          status: string;
          failure_reason: string | null;
          recovery_source: string | null;
        };

      assert.equal((h.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-live'`).get() as { status: string }).status, 'running');
      assert.equal(queryAttempt().status, 'running');

      const db2 = openKernelDb(h.dbPath);
      const server2 = new KernelServer(db2, { socketPath: h.sockPath, groupCommitMs: 1, disableTimers: true });
      try {
        await assert.rejects(() => server2.start(), isAddrInUse, 'competing KernelServer.start() must reject with EADDRINUSE');
      } finally {
        await server2.close().catch(() => {});
        db2.close();
      }

      assert.equal((h.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-live'`).get() as { status: string }).status, 'running');
      const afterAttempt = queryAttempt();
      assert.equal(afterAttempt.status, 'running');
      assert.equal(afterAttempt.failure_reason, null);
      assert.equal(afterAttempt.recovery_source, null);

      const hb = (await h.client.request({
        id: 'hb-1',
        op: 'turn.heartbeat',
        actorId: 'w-live',
        turnId: 'gw-turn-live-1',
        leaseEpoch: acq.leaseEpoch,
      })) as HeartbeatTurnResult;
      assert.equal(hb.ok, true);
    } finally {
      await h.cleanup();
    }
  });

  it('heartbeatTurn rejects and evicts in-memory lease when SQLite turn_attempts row is already terminal', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-hb-terminal-',
      serverOptions: { groupCommitMs: 1, disableTimers: true },
    });
    try {
      await h.client.request({
        id: 'upsert-hb',
        op: 'actor.upsert',
        actor: { id: 'w-hb', kind: 'worker', name: 'Heartbeat Worker', status: 'idle' },
      });

      const acq = (await h.client.request({
        id: 'acq-hb',
        op: 'turn.acquire',
        actorId: 'w-hb',
        turnId: 'gw-turn-hb-1',
      })) as { ok: true; leaseEpoch: number };
      assert.equal(acq.ok, true);

      const hbOk = (await h.client.request({
        id: 'hb-ok',
        op: 'turn.heartbeat',
        actorId: 'w-hb',
        turnId: 'gw-turn-hb-1',
        leaseEpoch: acq.leaseEpoch,
      })) as HeartbeatTurnResult;
      assert.equal(hbOk.ok, true);
      assert.ok(h.server.scheduler.getActiveTurn('w-hb'));

      const now = Date.now();
      h.db.raw
        .prepare(
          `UPDATE turn_attempts
           SET status = 'interrupted',
               failure_reason = 'kernel_restart_mid_turn',
               recovery_source = 'kernel_restart',
               settled_at = ?,
               updated_at = ?
           WHERE actor_id = 'w-hb' AND turn_id = 'gw-turn-hb-1' AND lease_epoch = ?`,
        )
        .run(now, now, acq.leaseEpoch);

      const expiresBeforeTerminalHb = h.server.scheduler.getActiveTurn('w-hb')?.expiresAt;
      const hbTerminal = (await h.client.request({
        id: 'hb-term',
        op: 'turn.heartbeat',
        actorId: 'w-hb',
        turnId: 'gw-turn-hb-1',
        leaseEpoch: acq.leaseEpoch,
      })) as HeartbeatTurnResult;
      assert.equal(hbTerminal.ok, false);
      if (!hbTerminal.ok) {
        assert.equal(hbTerminal.reason, 'attempt_terminal');
        if (hbTerminal.reason === 'attempt_terminal') {
          assert.equal(hbTerminal.status, 'interrupted');
        }
      }
      assert.equal(
        h.server.scheduler.getActiveTurn('w-hb')?.leaseEpoch,
        acq.leaseEpoch,
        'in-memory lease must remain retained without TTL renewal until turn.release/disconnect/expiry (F3)',
      );
      assert.equal(h.server.scheduler.getActiveTurn('w-hb')?.expiresAt, expiresBeforeTerminalHb);

      const hbAfter = (await h.client.request({
        id: 'hb-after',
        op: 'turn.heartbeat',
        actorId: 'w-hb',
        turnId: 'gw-turn-hb-1',
        leaseEpoch: acq.leaseEpoch,
      })) as HeartbeatTurnResult;
      assert.equal(hbAfter.ok, false);
      if (!hbAfter.ok) {
        assert.equal(hbAfter.reason, 'attempt_terminal');
      }

      const relAfter = (await h.client.request({
        id: 'rel-after',
        op: 'turn.release',
        actorId: 'w-hb',
        turnId: 'gw-turn-hb-1',
        leaseEpoch: acq.leaseEpoch,
      })) as { released: boolean };
      assert.equal(relAfter.released, true);
      assert.equal(h.server.scheduler.getActiveTurn('w-hb'), undefined);
    } finally {
      await h.cleanup();
    }
  });

  it('concurrent KernelServer.start() callers all reject with EADDRINUSE when UDS is already bound', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-concurrent-start-',
      connectClient: false,
      serverOptions: { groupCommitMs: 1, disableTimers: true },
    });
    const db2 = openKernelDb(h.dbPath);
    const server2 = new KernelServer(db2, { socketPath: h.sockPath, groupCommitMs: 1, disableTimers: true });
    try {
      const [r1, r2] = await Promise.allSettled([server2.start(), server2.start()]);
      assert.equal(r1.status, 'rejected', 'first concurrent start() must reject with EADDRINUSE');
      assert.equal(r2.status, 'rejected', 'second concurrent start() must also reject with EADDRINUSE');
      for (const r of [r1, r2]) {
        if (r.status === 'rejected') {
          assert.ok(isAddrInUse(r.reason), `expected EADDRINUSE, got ${String(r.reason)}`);
        }
      }
    } finally {
      await server2.close().catch(() => {});
      db2.close();
      await h.cleanup();
    }
  });

  it('same-tick start() followed immediately by close() settles cleanly without hanging', async () => {
    const env = createTempEnv('leaf-start-close-race-');
    const db = openKernelDb(env.dbPath);
    const server = new KernelServer(db, { socketPath: env.sockPath, groupCommitMs: 1, disableTimers: true });

    try {
      const pStart = server.start();
      const pClose = server.close();
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const results = await Promise.race([
        Promise.allSettled([pStart, pClose]),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error('start(); close() hung past 5s')), 5_000);
          timeoutHandle.unref?.();
        }),
      ]);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      assert.equal(results[1].status, 'fulfilled', 'close() must resolve cleanly');
      assert.ok(results[0].status === 'rejected' || results[0].status === 'fulfilled');
    } finally {
      await server.close().catch(() => {});
      db.close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });
});

describe('turn.acquire rollback after superseding an expired lease preserves activeTurns & avoids leak/double-count', () => {
  it('TurnScheduler.restoreActiveTurnOnRollback restores an expired previousTurn and rolls back eager expiration count', () => {
    const db = new KernelDb(':memory:');
    const scheduler = new TurnScheduler(db, new SpendLedgerMap());
    try {
      seedRootActor(db, 'agent1');
      const t0 = 1_800_000_000_000;

      const acq1 = scheduler.tryAcquireTurn('agent1', 'turn-1', 'conn:1', t0, { leaseTtlMs: 1_000 });
      assert.equal(acq1.ok, true);
      const prevTurn = scheduler.getActiveTurn('agent1');
      assert.ok(prevTurn);

      const tExpired = t0 + 5_000;
      const acq2 = scheduler.tryAcquireTurn('agent1', 'turn-2', 'conn:2', tExpired, { leaseTtlMs: 1_000 });
      assert.equal(acq2.ok, true);

      scheduler.restoreActiveTurnOnRollback('agent1', acq2.leaseEpoch, prevTurn, tExpired);

      const restored = scheduler.getActiveTurn('agent1');
      assert.deepEqual(restored, prevTurn);
      const expiredList = scheduler.listExpiredActiveTurns(tExpired);
      assert.equal(expiredList.length, 1);
      assert.equal(expiredList[0]!.turnId, 'turn-1');
      assert.equal(expiredList[0]!.leaseEpoch, acq1.leaseEpoch);
      assert.equal(scheduler.getMetrics(tExpired).totalLeaseExpirations, 0);

      const acq3 = scheduler.tryAcquireTurn('agent1', 'turn-2', 'conn:2', tExpired + 10, { leaseTtlMs: 1_000 });
      assert.equal(acq3.ok, true);
      assert.equal(scheduler.getMetrics(tExpired + 10).totalLeaseExpirations, 1);
    } finally {
      scheduler.close();
      db.close();
    }
  });

  it('Pass-1 batch rollback -> Pass-2 retry releases old connection budget reservation and counts lease expiration once', async () => {
    const logs: string[] = [];
    const h = await startTestKernel({
      prefix: 'leaf-lease-rb-pass2-',
      seed: (db) => seedRootActor(db, 'agent1'),
      serverOptions: {
        disableTimers: true,
        groupCommitMs: 80,
        defaultTurnLeaseTtlMs: 60_000,
        maxTurnLeaseTtlMs: 120_000,
        logStream: { write: (chunk: string) => { logs.push(chunk); } },
      },
    });
    const client1 = h.client;
    const client2 = await h.connectClient();

    try {
      const acq1 = await client1.request<{ ok: true; leaseEpoch: number; attemptId: string }>({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-1',
        leaseTtlMs: 60_000,
      });
      assert.equal(acq1.ok, true);

      const resBudget = await client1.request<{ ok: true; reservedCents: number }>({
        op: 'budget.reserve',
        actorId: 'agent1',
        reservationId: 'res-i4021-pass2',
        amountCents: 500,
      });
      assert.equal(resBudget.ok, true);
      assert.equal(h.server.ledger.getActor('agent1')?.reservedCents, 500);

      const active1 = h.server.scheduler.getActiveTurn('agent1');
      assert.ok(active1);
      (active1 as { expiresAt: number }).expiresAt = Date.now() - 1_000;

      const fallbackBefore = h.server.queue.getMetrics().fallbackRetries;
      const acquirePromise = client2.request<{ ok: true; turnId: string; leaseEpoch: number }>({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-2',
        leaseTtlMs: 60_000,
      });
      await waitFor(() => h.server.queue.getMetrics().pendingOps >= 1, 2_000, 5);
      const failingSiblingPromise = h.server.queue.enqueue(() => {
        throw new Error('simulated sibling batch failure to force Pass-1 rollback');
      });
      h.server.queue.flushNow();

      const [acq2, siblingResult] = await Promise.allSettled([acquirePromise, failingSiblingPromise]);
      assert.equal(siblingResult.status, 'rejected');
      assert.equal(acq2.status, 'fulfilled');
      assert.equal(acq2.value.ok, true);
      assert.equal(acq2.value.turnId, 'turn-2');
      assert.ok(acq2.value.leaseEpoch > acq1.leaseEpoch);
      assert.ok(
        h.server.queue.getMetrics().fallbackRetries > fallbackBefore,
        'GroupCommitQueue must have executed Pass-1 rollback and Pass-2 fallback retry',
      );

      assert.equal(h.server.ledger.getActor('agent1')?.reservedCents, 0);
      assert.equal(h.server.ledger.activeReservationsForActor('agent1'), 0);
      assert.equal(h.server.scheduler.getMetrics().totalLeaseExpirations, 1);
      assert.equal(logs.filter((l) => l.includes('kernel.scheduler.turn_lease_expired')).length, 1);
    } finally {
      await h.cleanup();
    }
  });

  it('failed turn.acquire rollback preserves expired turn so lease reaper recovers actor from running and releases budget', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-lease-rb-fail-',
      seed: (db) => seedRootActor(db, 'agent1'),
      serverOptions: {
        disableTimers: true,
        defaultTurnLeaseTtlMs: 60_000,
        maxTurnLeaseTtlMs: 120_000,
      },
    });
    const client1 = h.client;
    const client2 = await h.connectClient();

    try {
      const acq1 = await client1.request<{ ok: true; leaseEpoch: number }>({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-1',
        leaseTtlMs: 60_000,
      });
      assert.equal(acq1.ok, true);

      const resBudget = await client1.request<{ ok: true }>({
        op: 'budget.reserve',
        actorId: 'agent1',
        reservationId: 'res-i4021-fail',
        amountCents: 400,
      });
      assert.equal(resBudget.ok, true);
      assert.equal(h.server.ledger.getActor('agent1')?.reservedCents, 400);

      h.db.raw.exec(`
        CREATE TEMP TRIGGER fail_turn2_insert
        BEFORE INSERT ON turn_attempts
        WHEN NEW.turn_id = 'turn-2'
        BEGIN
          SELECT RAISE(ABORT, 'injected_turn_attempt_failure');
        END;
      `);

      const active1 = h.server.scheduler.getActiveTurn('agent1');
      assert.ok(active1);
      (active1 as { expiresAt: number }).expiresAt = Date.now() - 1_000;

      await assert.rejects(
        () =>
          client2.request({
            op: 'turn.acquire',
            actorId: 'agent1',
            turnId: 'turn-2',
            leaseTtlMs: 60_000,
          }),
        /injected_turn_attempt_failure/,
      );

      h.db.raw.exec('DROP TRIGGER IF EXISTS temp.fail_turn2_insert;');

      await waitFor(() => {
        const row = h.db.raw.prepare(`SELECT status FROM actors WHERE id = 'agent1'`).get() as { status: string };
        return row.status === 'idle';
      }, 3_000);

      assert.equal(h.server.ledger.getActor('agent1')?.reservedCents, 0);
      assert.equal(h.server.scheduler.getMetrics().totalLeaseExpirations, 1);
      assert.equal(h.server.scheduler.getActiveTurn('agent1'), undefined);
    } finally {
      await h.cleanup();
    }
  });
});
