// adversarial tests (Kernel):
// 1. Durable TurnAttempt + immutable claimed inboxSeqs crash recovery (A fails 3x while concurrent B stays untouched at attempt=0)
// 2. Dual-executor reconnect race & monotonic leaseEpoch fencing (acquire / commit / release / superseded conn)
// 3. Conflict-class BoundaryStale (context_generation_changed / view_watermark_changed / actor_version_changed)
// 4. Additive SQLite migration from pre-Phase-1 v5 DB schema (backfills context_generation & creates turn_attempts)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  claimTurnAttemptInTx,
  findPriorAttemptsBySeqInDb,
  getRunningTurnAttemptInDb,
  openKernelDb,
  recordTurnAttemptBoundaryProgressInTx,
  recoverInterruptedActorsInTx,
  type AcquireTurnResult,
} from '../src/index.ts';
import { ReadOnlyLocalStore } from '../../store/src/index.ts';
import { inboxClaimPrioritySql, inboxDueSql } from '../../store/src/owner-inbox.ts';
import { reconcileCanonicalSchema } from '../src/store/migrations.ts';
import { openTempKernelDb, waitFor } from './helpers.ts';

describe('Durable TurnAttempt, monotonic leaseEpoch, conflict-class STALE, and additive migration', () => {
  const dirs: string[] = [];

  function makeTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  function makeTmpEnv(prefix: string) {
    const dir = makeTmpDir(prefix);
    return {
      dir,
      dbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      sockPath: path.join(dir, 'kernel.sock'),
    };
  }

  it('uses the recipient-first claim priority index without a temporary sort', () => {
    const h = openTempKernelDb('leaf-claim-plan-');
    try {
      const now = Date.now();
      const ins = h.db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
         VALUES (?, 'agent1', 'message', '{}', ?, NULL, ?)`,
      );
      ins.run('user', now, now);
      ins.run('user', now, now);
      ins.run('worker', now, now);
      for (const phase of ['pre-ANALYZE', 'post-ANALYZE'] as const) {
        if (phase === 'post-ANALYZE') h.db.raw.exec('ANALYZE');
        const plan = h.db.raw
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT seq FROM inbox INDEXED BY idx_inbox_claim_priority
             WHERE target_actor_id = ? AND target_actor_id != 'user' AND drained_at IS NULL AND ${inboxDueSql()}
             ORDER BY ${inboxClaimPrioritySql()}, seq ASC LIMIT ?`,
          )
          .all('worker', now, 4) as Array<{ detail: string }>;
        const details = plan.map((row) => row.detail).join('\n');
        assert.match(details, /idx_inbox_claim_priority/, phase);
        assert.doesNotMatch(details, /TEMP B-TREE FOR ORDER BY/, phase);
      }
      const stat = h.db.raw
        .prepare(`SELECT stat FROM sqlite_stat1 WHERE tbl = 'inbox' AND idx = 'idx_inbox_claim_priority'`)
        .get() as { stat?: string } | undefined;
      assert.equal(Number(stat?.stat?.split(' ')[0]), 1, 'idx_inbox_claim_priority must exclude Owner-targeted user rows');
    } finally {
      h.cleanup();
    }
  });

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('1. Durable TurnAttempt crash recovery: A fails twice then crashes on 3rd while concurrent B arrives -> ONLY A drained, B untouched with attempt=0', async () => {
    const env = makeTmpEnv('leaf-i3710-attempt-rec-');
    const db = openKernelDb(env.dbPath);
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
      env: { ...process.env, LEAF_TURN_RETRY_MAX_ATTEMPTS: '3' },
    });
    await server.start();

    const admin = new KernelClient(env.sockPath);
    await admin.connect();

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle' },
      });
      await admin.request({
        op: 'issue.create',
        issue: { id: 'I3710', num: 3710, title: 'Lease attempts test issue', status: 'doing', assigneeId: 'root' },
      });
      await admin.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-attempt',
          kind: 'worker',
          name: 'AttemptWorker',
          parentId: 'root',
          status: 'idle',
          issueId: 'I3710',
        },
      });

      const postA = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-attempt',
          senderId: 'root',
          kind: 'delegate', refId: 'I3710',
          payload: { text: 'Message A keeps crashing' },
        },
      });
      const seqA = postA.inboxSeq;

      // Attempt 1 & Attempt 2: real runner socket acquires (claims [seqA]), then disconnects abruptly
      for (const expectedAttempt of [1, 2]) {
        const runner = new KernelClient(env.sockPath);
        await runner.connect();
        const acq = await runner.request<Extract<AcquireTurnResult, { ok: true }>>({
          op: 'turn.acquire',
          actorId: 'w-attempt',
          turnId: `turn-a-${expectedAttempt}`,
        });
        assert.equal(acq.ok, true);
        assert.deepEqual(acq.claimedInboxSeqs, [seqA]);
        assert.equal(acq.attemptNum, expectedAttempt);
        assert.ok(acq.leaseEpoch >= expectedAttempt);

        // Abrupt disconnect triggers durable disconnect recovery on claimed [seqA]
        await runner.close();
        await waitFor(() => {
          const row = db.raw
            .prepare(`SELECT status FROM turn_attempts WHERE attempt_id = ?`)
            .get(acq.attemptId) as { status: string } | undefined;
          return row?.status === 'interrupted';
        });
      }

      // Attempt 3: runner acquires (claims ONLY [seqA], attemptNum=3)
      const runner3 = new KernelClient(env.sockPath);
      await runner3.connect();
      const acq3 = await runner3.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-attempt',
        turnId: 'turn-a-3',
      });
      assert.equal(acq3.ok, true);
      assert.deepEqual(acq3.claimedInboxSeqs, [seqA]);
      assert.equal(acq3.attemptNum, 3);
      assert.equal(acq3.priorRetry?.attempt, 2);

      // Concurrent brand-new Message B arrives WHILE Attempt 3 is executing!
      const postB = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-attempt',
          senderId: 'root',
          kind: 'message',
          payload: { text: 'Brand new Message B arriving mid-turn 3' },
        },
      });
      const seqB = postB.inboxSeq;

      // Attempt 3 crashes! Kernel MUST recover ONLY immutable claimed [seqA] -> exhausts & drains A, leaving B untouched!
      await runner3.close();
      await waitFor(() => {
        const row = db.raw
          .prepare(`SELECT status FROM turn_attempts WHERE attempt_id = ?`)
          .get(acq3.attemptId) as { status: string } | undefined;
        return row?.status === 'exhausted';
      });

      const inboxA = db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seqA) as { drained_at: number | null };
      const inboxB = db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seqB) as { drained_at: number | null };
      assert.ok(inboxA.drained_at !== null, 'seqA must be drained after 3/3 crashes');
      assert.equal(inboxB.drained_at, null, 'brand-new seqB MUST remain undrained');

      // Verify turn_attempt_inbox has ZERO failure rows for seqB
      const bAttemptRows = db.raw
        .prepare(`SELECT * FROM turn_attempt_inbox WHERE actor_id = 'w-attempt' AND inbox_seq = ?`)
        .all(seqB);
      assert.equal(bAttemptRows.length, 0, 'seqB must have 0 turn_attempt_inbox rows (attempt=0)');

      // Verify escalation alert posted to root lists ONLY seqA
      const alertRow = db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'root' AND kind = 'alert' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload: string } | undefined;
      assert.ok(alertRow, 'exhaustion alert must be posted to parent');
      const alertPayload = JSON.parse(alertRow!.payload) as { inboxSeqs: number[]; text: string };
      assert.deepEqual(alertPayload.inboxSeqs, [seqA]);
      assert.ok(!alertPayload.text.includes('Message B'));

      // Next turn.acquire claims ONLY seqB with attemptNum=1 and priorRetry=null!
      const runner4 = new KernelClient(env.sockPath);
      await runner4.connect();
      try {
        const acq4 = await runner4.request<Extract<AcquireTurnResult, { ok: true }>>({
          op: 'turn.acquire',
          actorId: 'w-attempt',
          turnId: 'turn-b-1',
        });
        assert.equal(acq4.ok, true);
        assert.deepEqual(acq4.claimedInboxSeqs, [seqB]);
        assert.equal(acq4.attemptNum, 1, 'fresh msg B must start at attemptNum=1');
        assert.equal(acq4.priorRetry, null, 'fresh msg B must have zero priorRetry history');
        await runner4.request({
          op: 'turn.release',
          actorId: 'w-attempt',
          turnId: 'turn-b-1',
          leaseEpoch: acq4.leaseEpoch,
        });
      } finally {
        await runner4.close();
      }
    } finally {
      await admin.close();
      await server.close();
      db.close();
    }
  });

  it('2. Dual-executor reconnect race: stale (turnId, oldEpoch) and superseded conn CANNOT commit or release active (turnId, newEpoch)', async () => {
    const env = makeTmpEnv('leaf-i3710-dual-epoch-');
    const db = openKernelDb(env.dbPath);
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();

    const c1 = new KernelClient(env.sockPath);
    const c2 = new KernelClient(env.sockPath);
    await c1.connect();
    await c2.connect();

    try {
      await c1.request({
        op: 'actor.upsert',
        actor: { id: 'w-dual', kind: 'worker', name: 'DualWorker', status: 'idle', budgetCents: 1000 },
      });
      const post = await c1.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-dual',
          senderId: 'user',
          kind: 'message',
          payload: { text: 'exclusive work' },
        },
      });

      // Executor 1 acquires turn-same -> epoch1
      const acq1 = await c1.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-dual',
        turnId: 'turn-same',
      });
      assert.equal(acq1.ok, true);
      const epoch1 = acq1.leaseEpoch;
      assert.ok(epoch1 >= 1);

      // Executor 2 reconnects and re-acquires the SAME turnId -> strictly higher epoch2!
      const acq2 = await c2.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-dual',
        turnId: 'turn-same',
      });
      assert.equal(acq2.ok, true);
      const epoch2 = acq2.leaseEpoch;
      assert.ok(epoch2 > epoch1, `new leaseEpoch (${epoch2}) must be strictly greater than old (${epoch1})`);

      // Verify old TurnAttempt row was marked superseded
      const oldAttempt = db.raw
        .prepare(`SELECT status FROM turn_attempts WHERE attempt_id = ?`)
        .get(acq1.attemptId) as { status: string };
      assert.equal(oldAttempt.status, 'superseded');

      // Stale executor 1 attempts boundary.commit with (turn-same, epoch1) -> MUST reject TURN_NOT_OWNED
      await assert.rejects(
        () =>
          c1.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-dual',
              turnId: 'turn-same',
              leaseEpoch: epoch1,
              actualCostCents: 99,
              messages: [{ id: 'm-stale-epoch', role: 'assistant', kind: 'assistant', summary: 'stale' }],
              drainInboxSeqs: [post.inboxSeq],
            },
          }),
        (err: Error & { code?: string; data?: { activeLeaseEpoch?: number; leaseEpoch?: number } }) => {
          assert.equal(err.code, 'TURN_NOT_OWNED');
          assert.equal(err.data?.leaseEpoch, epoch1);
          assert.equal(err.data?.activeLeaseEpoch, epoch2);
          return true;
        },
      );

      // Even if stale executor 1 omits leaseEpoch (legacy caller), its superseded connection MUST STILL be rejected!
      await assert.rejects(
        () =>
          c1.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-dual',
              turnId: 'turn-same',
              actualCostCents: 88,
              messages: [{ id: 'm-stale-conn', role: 'assistant', kind: 'assistant', summary: 'stale conn' }],
              drainInboxSeqs: [post.inboxSeq],
            },
          }),
        (err: Error & { code?: string }) => err.code === 'TURN_NOT_OWNED',
      );

      // Stale executor 1 calls turn.release in its finally block (with old epoch AND omitting epoch) -> MUST NOT release c2's lock!
      const relOldEpoch = await c1.request<{ released: boolean }>({
        op: 'turn.release',
        actorId: 'w-dual',
        turnId: 'turn-same',
        leaseEpoch: epoch1,
      });
      assert.equal(relOldEpoch.released, false, 'stale epoch release must be rejected');

      const relSupersededConn = await c1.request<{ released: boolean }>({
        op: 'turn.release',
        actorId: 'w-dual',
        turnId: 'turn-same',
      });
      assert.equal(relSupersededConn.released, false, 'superseded conn release must be rejected');

      // Active lock is STILL owned by c2 with epoch2!
      const active = server.scheduler.getActiveTurn('w-dual');
      assert.ok(active);
      assert.equal(active!.turnId, 'turn-same');
      assert.equal(active!.leaseEpoch, epoch2);

      // Even if c1 disconnects, c2's lock remains untouched!
      await c1.close();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(server.scheduler.getActiveTurn('w-dual')?.leaseEpoch, epoch2);

      // Executor 2 commits cleanly with (turn-same, epoch2) and releases with epoch2
      const commitOk = await c2.request<{ seq: number; drained: number; spentCents: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-dual',
          turnId: 'turn-same',
          leaseEpoch: epoch2,
          actualCostCents: 15,
          actorStatus: 'idle',
          messages: [{ id: 'm-winner', role: 'assistant', kind: 'assistant', summary: 'winner' }],
          drainInboxSeqs: [post.inboxSeq],
        },
      });
      assert.equal(commitOk.drained, 1);
      assert.equal(commitOk.spentCents, 15);
      assert.equal(db.raw.prepare(`SELECT id FROM messages_meta WHERE id = 'm-stale-epoch'`).get(), undefined);
      assert.equal(db.raw.prepare(`SELECT id FROM messages_meta WHERE id = 'm-stale-conn'`).get(), undefined);

      const relWinner = await c2.request<{ released: boolean }>({
        op: 'turn.release',
        actorId: 'w-dual',
        turnId: 'turn-same',
        leaseEpoch: epoch2,
      });
      assert.equal(relWinner.released, true);
      assert.equal(server.scheduler.getActiveTurn('w-dual'), undefined);
    } finally {
      await c1.close().catch(() => {});
      await c2.close().catch(() => {});
      await server.close();
      db.close();
    }
  });

  it('3. Conflict-class BoundaryStale distinguishes context_generation_changed, view_watermark_changed, and actor_version_changed', async () => {
    const env = makeTmpEnv('leaf-i3710-stale-class-');
    const db = openKernelDb(env.dbPath);
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();

    const kc = new KernelClient(env.sockPath);
    await kc.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-stale', kind: 'worker', name: 'StaleWorker', status: 'idle' },
      });
      await kc.request({
        op: 'note.create',
        note: { actorId: 'w-stale', id: 'n-1', content: 'first active entry' },
      });
      const acq = await kc.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-stale',
        turnId: 'turn-s1',
      });
      assert.equal(acq.ok, true);
      const roSnapStore = new ReadOnlyLocalStore({ dbPath: env.dbPath, tracesDir: env.tracesDir });
      const snap0 = roSnapStore.readActorContextSnapshot('w-stale');
      roSnapStore.close();
      assert.equal(snap0.contextGeneration, 0);
      assert.equal(snap0.viewWatermarkPos, 1);

      // (a) Non-context metadata change -> actor_version_changed
      await kc.request({
        op: 'actor.patch',
        actorId: 'w-stale',
        patch: { statusLine: 'working' },
      });
      await assert.rejects(
        () =>
          kc.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-stale',
              turnId: 'turn-s1',
              leaseEpoch: acq.leaseEpoch,
              expectedSyncSeq: snap0.actorVersion,
              expectedContextGeneration: snap0.contextGeneration,
              expectedViewWatermark: snap0.viewWatermarkPos,
              viewEntries: [{ entryId: 'e-a', entryKind: 'assistant', position: 2, active: true }],
            },
          }),
        (err: Error & { code?: string; data?: { conflictClass?: string } }) => {
          assert.equal(err.code, 'STALE');
          assert.equal(err.data?.conflictClass, 'actor_version_changed');
          return true;
        },
      );

      // (b) Concurrent active view entry append -> view_watermark_changed
      await kc.request({
        op: 'note.create',
        note: { actorId: 'w-stale', id: 'n-2', content: 'concurrent view entry' },
      });
      await assert.rejects(
        () =>
          kc.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-stale',
              turnId: 'turn-s1',
              leaseEpoch: acq.leaseEpoch,
              expectedContextGeneration: snap0.contextGeneration,
              expectedViewWatermark: snap0.viewWatermarkPos,
              viewEntries: [{ entryId: 'e-b', entryKind: 'assistant', position: 2, active: true }],
            },
          }),
        (err: Error & { code?: string; data?: { conflictClass?: string; latestViewWatermark?: number } }) => {
          assert.equal(err.code, 'STALE');
          assert.equal(err.data?.conflictClass, 'view_watermark_changed');
          assert.equal(err.data?.latestViewWatermark, 2);
          return true;
        },
      );

      // (c) Concurrent compact.commit -> context_generation_changed (even with expectedSyncSeq omitted!)
      const cmp = await kc.request<{ compactNoteId: string; contextGeneration: number }>({
        op: 'compact.commit',
        compact: {
          actorId: 'w-stale',
          notes: [{ id: 'cmp-stale-1', content: 'compacted gen 1', sources: ['n-1', 'n-2'] }],
        },
      });
      assert.equal(cmp.contextGeneration, 1);

      await assert.rejects(
        () =>
          kc.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-stale',
              turnId: 'turn-s1',
              leaseEpoch: acq.leaseEpoch,
              expectedContextGeneration: snap0.contextGeneration,
              viewEntries: [{ entryId: 'e-stale-gen0', entryKind: 'assistant', position: 2, active: true }],
            },
          }),
        (err: Error & {
          code?: string;
          data?: { conflictClass?: string; latestContextGeneration?: number; latestCompactId?: string };
        }) => {
          assert.equal(err.code, 'STALE');
          assert.equal(err.data?.conflictClass, 'context_generation_changed');
          assert.equal(err.data?.latestContextGeneration, 1);
          assert.equal(err.data?.latestCompactId, 'cmp-stale-1');
          return true;
        },
      );

      await kc.request({
        op: 'turn.release',
        actorId: 'w-stale',
        turnId: 'turn-s1',
        leaseEpoch: acq.leaseEpoch,
      });
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('5. Astra P0-1 / P0-4: injected SQL failure on attempt INSERT, child INSERT, boundary settlement, and release retry all roll back atomically without orphans or phantom leases', async () => {
    const env = makeTmpEnv('leaf-i3710-sql-fail-');
    const db = openKernelDb(env.dbPath);
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const c1 = new KernelClient(env.sockPath);
    await c1.connect();

    try {
      await c1.request({
        op: 'actor.upsert',
        actor: { id: 'w-fail', kind: 'worker', name: 'FailWorker', status: 'idle', budgetCents: 1000 },
      });
      const postA = await c1.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-fail', senderId: 'user', kind: 'input', payload: { text: 'msg A' } },
      });

      // 5a. Inject failure on turn_attempts INSERT -> acquisition fails, rolls back, NO phantom in-memory lease!
      db.raw.exec(`
        CREATE TRIGGER trg_fail_ta_ins BEFORE INSERT ON turn_attempts
        BEGIN SELECT RAISE(ABORT, 'injected_ta_insert_fail'); END;
      `);
      await assert.rejects(
        () => c1.request({ op: 'turn.acquire', actorId: 'w-fail', turnId: 't-fail-parent' }),
        /injected_ta_insert_fail/,
      );
      assert.equal(server.scheduler.getActiveTurn('w-fail'), undefined, 'in-memory lease must roll back on SQL failure');
      assert.equal(
        (db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-fail'`).get() as { status: string }).status,
        'idle',
      );
      db.raw.exec(`DROP TRIGGER trg_fail_ta_ins;`);

      // 5b. Inject failure after parent INSERT, before child INSERT -> NO partial ledger!
      db.raw.exec(`
        CREATE TRIGGER trg_fail_tai_ins BEFORE INSERT ON turn_attempt_inbox
        BEGIN SELECT RAISE(ABORT, 'injected_tai_insert_fail'); END;
      `);
      await assert.rejects(
        () => c1.request({ op: 'turn.acquire', actorId: 'w-fail', turnId: 't-fail-child' }),
        /injected_tai_insert_fail/,
      );
      assert.equal(server.scheduler.getActiveTurn('w-fail'), undefined, 'in-memory lease must roll back on child SQL failure');
      assert.equal(
        (db.raw.prepare(`SELECT COUNT(*) AS cnt FROM turn_attempts WHERE actor_id = 'w-fail'`).get() as { cnt: number }).cnt,
        0,
        'parent turn_attempts row must roll back when child turn_attempt_inbox insert fails',
      );
      db.raw.exec(`DROP TRIGGER trg_fail_tai_ins;`);

      // 5c. Acquire cleanly, then inject failure during boundary settlement -> messages, drains, spend, and settlement roll back together!
      const acq = await c1.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-fail',
        turnId: 't-ok-1',
      });
      assert.equal(acq.ok, true);

      // Reacquire SQL failure MUST restore prior owner instead of dropping activeTurn
      db.raw.exec(`
        CREATE TRIGGER trg_fail_reacq BEFORE INSERT ON turn_attempts
        BEGIN SELECT RAISE(ABORT, 'injected_reacq_fail'); END;
      `);
      await assert.rejects(
        () => c1.request({ op: 'turn.acquire', actorId: 'w-fail', turnId: 't-ok-1' }),
        /injected_reacq_fail/,
      );
      assert.equal(
        server.scheduler.getActiveTurn('w-fail')?.leaseEpoch,
        acq.leaseEpoch,
        'failed same-turn reacquisition must restore prior leaseEpoch owner intact',
      );
      db.raw.exec(`DROP TRIGGER trg_fail_reacq;`);

      db.raw.exec(`
        CREATE TRIGGER trg_fail_ta_upd BEFORE UPDATE ON turn_attempts
        BEGIN SELECT RAISE(ABORT, 'injected_settlement_fail'); END;
      `);
      await assert.rejects(
        () =>
          c1.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-fail',
              turnId: 't-ok-1',
              leaseEpoch: acq.leaseEpoch,
              actualCostCents: 25,
              actorStatus: 'idle',
              turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 1 },
              messages: [{ id: 'msg-rollback-1', role: 'assistant', kind: 'assistant', summary: 'must roll back' }],
              drainInboxSeqs: [postA.inboxSeq],
            },
          }),
        /injected_settlement_fail/,
      );
      assert.equal(
        db.raw.prepare(`SELECT id FROM messages_meta WHERE id = 'msg-rollback-1'`).get(),
        undefined,
        'message must roll back with failed settlement',
      );
      assert.equal(
        (db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(postA.inboxSeq) as { drained_at: number | null }).drained_at,
        null,
        'inbox drain must roll back with failed settlement',
      );
      assert.equal(
        (db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-fail'`).get() as { spent_cents: number }).spent_cents,
        0,
        'spend must roll back with failed settlement',
      );

      // 5d. Release transaction fails -> lease restored; retry release -> settles cleanly with ZERO orphaned running attempts!
      await assert.rejects(
        () => c1.request({ op: 'turn.release', actorId: 'w-fail', turnId: 't-ok-1', leaseEpoch: acq.leaseEpoch }),
        /injected_settlement_fail/,
      );
      assert.equal(
        server.scheduler.getActiveTurn('w-fail')?.leaseEpoch,
        acq.leaseEpoch,
        'failed release must restore active lease so retry can succeed',
      );
      db.raw.exec(`DROP TRIGGER trg_fail_ta_upd;`);

      const relRetry = await c1.request<{ released: boolean }>({
        op: 'turn.release',
        actorId: 'w-fail',
        turnId: 't-ok-1',
        leaseEpoch: acq.leaseEpoch,
      });
      assert.equal(relRetry.released, true);
      const stillRunning = (
        db.raw.prepare(`SELECT COUNT(*) AS cnt FROM turn_attempts WHERE actor_id = 'w-fail' AND status = 'running'`).get() as { cnt: number }
      ).cnt;
      assert.equal(stillRunning, 0, 'retry release must leave zero orphaned running attempts');
    } finally {
      await c1.close();
      await server.close();
      db.close();
    }
  });

  it('6. Astra P0-2 / P1-2 / P1-4 / P1-5: legacy unknown ownership preserves all inbox, persisted maxAttempts wins, immutable attempt_id, explicit [] claims 0, and orphan startup sweep', async () => {
    const env = makeTmpEnv('leaf-i3710-invariants-');
    const db = openKernelDb(env.dbPath);
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
      // Intentionally set env maxAttempts=1 to verify:
      // (a) legacy unknown ownership does NOT exhaust fresh A & B even at maxAttempts=1
      // (b) persisted maxAttempts=5 on a durable running attempt overrides env maxAttempts=1
      env: { ...process.env, LEAF_TURN_RETRY_MAX_ATTEMPTS: '1' },
    });
    await server.start();
    const ctx = (server as unknown as { ctx: Parameters<typeof recoverInterruptedActorsInTx>[0] }).ctx;

    try {
      const now = Date.now();
      let seqA = 0;
      let seqB = 0;
      let seqP = 0;
      let seqFuture = 0;

      db.inTransaction(() => {
        const insActor = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, ?, ?)`,
        );
        insActor.run('w-legacy', 'Legacy', 'running', now);
        insActor.run('w-policy', 'Policy', 'running', now);
        insActor.run('w-explicit', 'Explicit', 'idle', now);

        const insInbox = db.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
           VALUES (?, 'user', 'input', ?, 'now', ?, ?)`,
        );
        seqA = Number(insInbox.run('w-legacy', JSON.stringify({ text: 'fresh A' }), now - 1000, now - 1000).lastInsertRowid);
        seqB = Number(insInbox.run('w-legacy', JSON.stringify({ text: 'fresh B' }), now - 500, now - 500).lastInsertRowid);
        seqP = Number(insInbox.run('w-policy', JSON.stringify({ text: 'policy task' }), now - 1000, now - 1000).lastInsertRowid);
        insInbox.run('w-explicit', JSON.stringify({ text: 'due explicit' }), now - 1000, now - 1000);
        seqFuture = Number(insInbox.run('w-explicit', JSON.stringify({ text: 'future explicit' }), now + 60_000, now).lastInsertRowid);

        // Claim w-policy with persisted maxAttempts=5 (env is 1!)
        claimTurnAttemptInTx(db.raw, {
          actorId: 'w-policy',
          turnId: 't-pol-1',
          leaseEpoch: 10,
          attemptId: 'att:w-policy:t-pol-1:e10',
          ownerConnId: 'conn-p',
          now,
          maxAttempts: 5,
        });
      });

      // 6a. Legacy running actor (NO durable running turn_attempts) with fresh A & B and env maxAttempts=1:
      // MUST reset to idle, preserve BOTH A and B undrained, create ZERO synthetic attempts, exhaust NEITHER!
      db.inTransaction(() => {
        const rec = recoverInterruptedActorsInTx(ctx, [{ id: 'w-legacy' }], 'kernel_restart', now + 100);
        assert.deepEqual(rec.exhaustedActorIds, [], 'unknown ownership must NEVER exhaust');
        assert.deepEqual(rec.resumedActorIds, ['w-legacy'], 'must wake legacy actor with preserved pending inbox');
      });
      assert.equal(
        (db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-legacy'`).get() as { status: string }).status,
        'idle',
      );
      assert.equal(
        (db.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE seq IN (?, ?) AND drained_at IS NULL`).get(seqA, seqB) as { cnt: number }).cnt,
        2,
        'BOTH fresh A and B must remain undrained',
      );
      assert.equal(
        (db.raw.prepare(`SELECT COUNT(*) AS cnt FROM turn_attempts WHERE actor_id = 'w-legacy'`).get() as { cnt: number }).cnt,
        0,
        'must NOT manufacture synthetic turn_attempts on unknown ownership',
      );

      // 6b. Persisted maxAttempts=5 wins over env maxAttempts=1
      db.inTransaction(() => {
        const rec = recoverInterruptedActorsInTx(ctx, [{ id: 'w-policy' }], 'turn_lease_expired', now + 100);
        assert.deepEqual(rec.exhaustedActorIds, [], 'persisted maxAttempts=5 must prevent exhaustion on attempt 1');
        assert.deepEqual(rec.resumedActorIds, ['w-policy']);
      });
      assert.equal(
        (db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seqP) as { drained_at: number | null }).drained_at,
        null,
      );

      // 6c. Explicit inboxSeqs: [] claims 0 messages (never falls through to implicit inbox);
      // explicit future deliver_at is excluded; immutable attempt_id returns original claim unchanged!
      db.inTransaction(() => {
        const emptyClaim = claimTurnAttemptInTx(db.raw, {
          actorId: 'w-explicit',
          turnId: 't-empty',
          leaseEpoch: 20,
          attemptId: 'att:w-explicit:t-empty:e20',
          ownerConnId: 'conn-e',
          now,
          explicitInboxSeqs: [],
        });
        assert.deepEqual(emptyClaim.claimedInboxSeqs, [], 'explicit [] must claim 0 messages');

        const futureClaim = claimTurnAttemptInTx(db.raw, {
          actorId: 'w-explicit',
          turnId: 't-future',
          leaseEpoch: 21,
          attemptId: 'att:w-explicit:t-future:e21',
          ownerConnId: 'conn-e',
          now,
          explicitInboxSeqs: [seqFuture],
        });
        assert.deepEqual(futureClaim.claimedInboxSeqs, [], 'explicit claim must enforce deliver_at <= now');

        // Normal claim of due message, then insert another due message and retry with SAME attempt_id -> immutable!
        const firstClaim = claimTurnAttemptInTx(db.raw, {
          actorId: 'w-explicit',
          turnId: 't-immut',
          leaseEpoch: 22,
          attemptId: 'att:w-explicit:t-immut:e22',
          ownerConnId: 'conn-e',
          now,
        });
        assert.equal(firstClaim.claimedInboxSeqs.length, 1);
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
             VALUES ('w-explicit', 'user', 'input', '{"text":"late arrival"}', 'now', ?, ?)`,
          )
          .run(now, now);
        const retryClaim = claimTurnAttemptInTx(db.raw, {
          actorId: 'w-explicit',
          turnId: 't-immut',
          leaseEpoch: 22,
          attemptId: 'att:w-explicit:t-immut:e22',
          ownerConnId: 'conn-e',
          now: now + 50,
        });
        assert.deepEqual(firstClaim.routes.map(row => row.seq), firstClaim.claimedInboxSeqs);
        assert.deepEqual(retryClaim.routes, firstClaim.routes);
        assert.deepEqual(
          retryClaim.claimedInboxSeqs,
          firstClaim.claimedInboxSeqs,
          'retry with existing attempt_id must return original persisted claim unchanged',
        );

        // Terminal state machine: mark first seq completed, then fail attempt -> completed seq stays completed;
        // subsequent settlement cannot overwrite terminal attempt!
        recordTurnAttemptBoundaryProgressInTx(db.raw, {
          actorId: 'w-explicit',
          turnId: 't-immut',
          leaseEpoch: 22,
          now: now + 60,
          drainedSeqs: firstClaim.claimedInboxSeqs,
        });
        recordTurnAttemptBoundaryProgressInTx(db.raw, {
          actorId: 'w-explicit',
          turnId: 't-immut',
          leaseEpoch: 22,
          now: now + 70,
          settlement: { status: 'failed', failureReason: 'step2_err' },
        });
        const childStatus = (
          db.raw
            .prepare(`SELECT status FROM turn_attempt_inbox WHERE actor_id = 'w-explicit' AND attempt_id = 'att:w-explicit:t-immut:e22'`)
            .get() as { status: string }
        ).status;
        assert.equal(childStatus, 'completed', 'already-completed child seq must NOT be overwritten on later step failure');
        recordTurnAttemptBoundaryProgressInTx(db.raw, {
          actorId: 'w-explicit',
          turnId: 't-immut',
          leaseEpoch: 22,
          now: now + 80,
          settlement: { status: 'completed' },
        });
        const finalAttemptStatus = (
          db.raw
            .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-explicit' AND attempt_id = 'att:w-explicit:t-immut:e22'`)
            .get() as { status: string }
        ).status;
        assert.equal(finalAttemptStatus, 'failed', 'terminal attempt state must NOT be overwritten');
      });

      // 6d. Orphaned running attempt on an 'idle' actor is swept on KernelServer.start()!
      db.inTransaction(() => {
        claimTurnAttemptInTx(db.raw, {
          actorId: 'w-explicit',
          turnId: 't-orphan',
          leaseEpoch: 25,
          attemptId: 'att:w-explicit:t-orphan:e25',
          ownerConnId: 'conn-dead',
          now: now + 100,
          explicitInboxSeqs: [],
        });
      });
    } finally {
      await server.close();
    }

    const server2 = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server2.start();
    try {
      const orphanedCount = (
        db.raw.prepare(`SELECT COUNT(*) AS cnt FROM turn_attempts WHERE status = 'running'`).get() as { cnt: number }
      ).cnt;
      assert.equal(orphanedCount, 0, 'KernelServer.start() must sweep all orphaned running attempts even on idle actors');
    } finally {
      await server2.close();
      db.close();
    }
  });

  it('7. Astra P0-3 / P1-1 / P1-10: same-socket epochless + C1->C2->C1 ABA fencing, per-seq mixed-batch lookup, terminal-before-compact priority, and mid-turn held preservation', async () => {
    const env = makeTmpEnv('leaf-i3710-aba-held-');
    const db = openKernelDb(env.dbPath);
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const c1 = new KernelClient(env.sockPath);
    const c2 = new KernelClient(env.sockPath);
    await c1.connect();
    await c2.connect();

    try {
      await c1.request({
        op: 'actor.upsert',
        actor: { id: 'w-aba', kind: 'worker', name: 'ABA', status: 'idle', budgetCents: 1000 },
      });

      // 7a. Same socket reacquires same turn -> old epochless boundary MUST be rejected!
      const e1 = await c1.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-aba',
        turnId: 'turn-aba',
      });
      const e2SameSock = await c1.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-aba',
        turnId: 'turn-aba',
      });
      assert.ok(e2SameSock.leaseEpoch > e1.leaseEpoch);
      await assert.rejects(
        () =>
          c1.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-aba',
              turnId: 'turn-aba',
              // epochless stale boundary on SAME socket!
              messages: [{ id: 'm-epochless', role: 'assistant', kind: 'assistant', summary: 'stale' }],
            },
          }),
        (err: Error & { code?: string }) => err.code === 'TURN_NOT_OWNED',
      );

      // 7b. C1 -> C2 -> C1 reconnect ABA: old C1 execution (e1 or epochless) cannot mutate C1's new lease (e4)!
      const e3C2 = await c2.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-aba',
        turnId: 'turn-aba',
      });
      const e4C1 = await c1.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-aba',
        turnId: 'turn-aba',
      });
      assert.ok(e4C1.leaseEpoch > e3C2.leaseEpoch);
      await assert.rejects(
        () =>
          c1.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-aba',
              turnId: 'turn-aba',
              leaseEpoch: e1.leaseEpoch,
              messages: [{ id: 'm-aba-old', role: 'assistant', kind: 'assistant', summary: 'old c1' }],
            },
          }),
        (err: Error & { code?: string }) => err.code === 'TURN_NOT_OWNED',
      );
      await assert.rejects(
        () =>
          c1.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-aba',
              turnId: 'turn-aba',
              messages: [{ id: 'm-aba-epochless', role: 'assistant', kind: 'assistant', summary: 'epochless c1' }],
            },
          }),
        (err: Error & { code?: string }) => err.code === 'TURN_NOT_OWNED',
      );

      // 7c. Mid-turn actor.hold MUST NOT cause fatal actor_state_changed abort:
      // refreshing expectedSyncSeq commits completed output & actualCostCents while preserving actors.status='held'!
      const preHoldSnap = await c1.request<{ seq: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-aba',
          turnId: 'turn-aba',
          leaseEpoch: e4C1.leaseEpoch,
          actorStatus: 'running',
          messages: [{ id: 'm-pre-hold', role: 'assistant', kind: 'assistant', summary: 'step 1' }],
        },
      });
      await c2.request({ op: 'actor.hold', actorId: 'w-aba', reason: 'operator_hold' });

      let heldErr: (Error & { code?: string; data?: { conflictClass?: string; latestSyncSeq?: number } }) | null = null;
      try {
        await c1.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'w-aba',
            turnId: 'turn-aba',
            leaseEpoch: e4C1.leaseEpoch,
            expectedSyncSeq: preHoldSnap.seq,
            actualCostCents: 15,
            actorStatus: 'idle',
            messages: [{ id: 'm-held-final', role: 'assistant', kind: 'assistant', summary: 'completed while held' }],
          },
        });
      } catch (err) {
        heldErr = err as Error & { code?: string; data?: { conflictClass?: string; latestSyncSeq?: number } };
      }
      assert.ok(heldErr && heldErr.code === 'STALE');
      assert.equal(heldErr.data?.conflictClass, 'actor_version_changed', 'mid-turn held must NOT classify as fatal actor_state_changed');
      const heldCommit = await c1.request<{ seq: number; spentCents: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-aba',
          turnId: 'turn-aba',
          leaseEpoch: e4C1.leaseEpoch,
          expectedSyncSeq: heldErr.data!.latestSyncSeq,
          actualCostCents: 15,
          actorStatus: 'idle',
          turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 2 },
          messages: [{ id: 'm-held-final', role: 'assistant', kind: 'assistant', summary: 'completed while held' }],
        },
      });
      assert.equal(heldCommit.spentCents, 15, 'completed spend must persist on mid-turn held actor');
      assert.equal(
        (db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-aba'`).get() as { status: string }).status,
        'held',
        'actors.status must remain held',
      );
      await c1.request({ op: 'turn.release', actorId: 'w-aba', turnId: 'turn-aba', leaseEpoch: e4C1.leaseEpoch });

      // 7d. Terminal state (killed) MUST be checked BEFORE retryable context_generation_changed!
      await c1.request({
        op: 'actor.upsert',
        actor: { id: 'w-term', kind: 'worker', name: 'Term', status: 'idle', budgetCents: 1000 },
      });
      const acqTerm = await c1.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-term',
        turnId: 't-term',
      });
      await c2.request({
        op: 'compact.commit',
        compact: { actorId: 'w-term', notes: [{ id: 'cmp-t', content: 'compact', sources: ['s'] }] },
      });
      await c2.request({ op: 'actor.kill', actorId: 'w-term', reason: 'killed_after_compact' });
      let termErr: (Error & { code?: string; data?: { conflictClass?: string } }) | null = null;
      try {
        await c1.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'w-term',
            turnId: 't-term',
            leaseEpoch: acqTerm.leaseEpoch,
            expectedContextGeneration: 0,
            messages: [{ id: 'm-term', role: 'assistant', kind: 'assistant', summary: 'too late' }],
          },
        });
      } catch (err) {
        termErr = err as Error & { code?: string; data?: { conflictClass?: string } };
      }
      assert.ok(termErr && termErr.code === 'STALE');
      assert.equal(
        termErr.data?.conflictClass,
        'actor_state_changed',
        'killed actor state must take priority over retryable context_generation_changed',
      );

      // 7e. Mixed-batch per-seq lookup: A exhausted at attempt 3, B interrupted at attempt 1 ->
      // querying B alone MUST report priorRetry.attempt === 1 (NOT polluted to 3 by batch attempt_num)!
      const now = Date.now();
      db.inTransaction(() => {
        db.raw.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('w-mix', 'worker', 'Mix', 'idle', ?)`).run(now);
        db.raw
          .prepare(
            `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, failure_reason, started_at, settled_at, updated_at)
             VALUES ('att:mix:1', 'w-mix', 't-m1', 500, 3, 3, 'interrupted', 'boom', ?, ?, ?)`,
          )
          .run(now, now, now);
        db.raw
          .prepare(
            `INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at)
             VALUES ('att:mix:1', 'w-mix', 101, 3, 'exhausted', ?),
                    ('att:mix:1', 'w-mix', 102, 1, 'interrupted', ?)`,
          )
          .run(now, now);
      });
      const lookupB = findPriorAttemptsBySeqInDb(db.raw, 'w-mix', [102]);
      assert.equal(lookupB.priorBySeq.get(102), 1);
      assert.equal(lookupB.priorRetry?.attempt, 1, 'seq B priorRetry.attempt must be 1, NOT polluted to batch attempt_num=3');
    } finally {
      await c1.close();
      await c2.close();
      await server.close();
      db.close();
    }
  });

  it('9. Astra R2-P0-2 (§9 P0): closing UDS socket while turn.acquire is queued in GroupCommitWindow creates ZERO ghost lease and ZERO durable running attempt', async () => {
    const tmp = makeTmpDir('leaf-i3710-r2-p02-ghost-');
    const dbPath = path.join(tmp, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    // Use a 100ms batch window so turn.acquire stays queued while the raw UDS socket disconnects!
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir: path.join(tmp, 'traces'), groupCommitMs: 100 });
    const admin = new KernelClient(sockPath);

    try {
      await server.start();
      await admin.connect();
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'w-ghost', kind: 'worker', name: 'Ghost', status: 'idle' },
      });

      // Connect a raw UDS socket, write a turn.acquire request, wait 10ms for server to enqueue it
      // into GroupCommitQueue (still well inside the 100ms window), then immediately destroy the socket!
      await new Promise<void>((resolve, reject) => {
        const sock = net.createConnection(sockPath, () => {
          sock.write(
            `${JSON.stringify({ id: 'ghost-req-1', op: 'turn.acquire', actorId: 'w-ghost', turnId: 't-ghost-1' })}\n`,
          );
          setTimeout(() => {
            sock.destroy();
            resolve();
          }, 15);
        });
        sock.once('error', reject);
      });

      // Wait for GroupCommit batch window (100ms) to flush completely
      await new Promise((r) => setTimeout(r, 180));

      assert.equal(server.scheduler.getActiveTurn('w-ghost'), undefined, 'closed socket MUST NOT leave an in-memory ghost lease');
      const runningRows = db.raw
        .prepare(`SELECT attempt_id, status FROM turn_attempts WHERE actor_id = 'w-ghost' AND status = 'running'`)
        .all();
      assert.equal(runningRows.length, 0, 'closed socket MUST NOT leave a durable running attempt');

      // Next runner acquires cleanly without actor_busy deadlock!
      const acq2 = await admin.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-ghost',
        turnId: 't-live-2',
      });
      assert.equal(acq2.ok, true);
      if (acq2.ok) {
        await admin.request({ op: 'turn.release', actorId: 'w-ghost', turnId: 't-live-2', leaseEpoch: acq2.leaseEpoch });
      }
    } finally {
      await admin.close();
      await server.close();
      db.close();
    }
  });

  it('10. Astra R2-P0-3 + R2-P0-4 + R2-P1-10 (§9 P0): mandatory fencing rejects epoch-only & fieldless execution boundaries/releases, and pre-side-effect terminal guard blocks post-terminal spend/drain/outbound', async () => {
    const tmp = makeTmpDir('leaf-i3710-r2-p03-p04-');
    const dbPath = path.join(tmp, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir: path.join(tmp, 'traces'), groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);

    try {
      await server.start();
      await kc.connect();
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-gate', kind: 'worker', name: 'Gate', status: 'idle' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'p-recv', kind: 'worker', name: 'Recv', status: 'idle' },
      });
      const in1 = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-gate', senderId: 'user', kind: 'input', payload: { text: 'msg 1' } },
      });
      const in2 = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-gate', senderId: 'user', kind: 'input', payload: { text: 'msg 2' } },
      });

      const acq = await kc.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-gate',
        turnId: 't-gate-1',
      });
      assert.equal(acq.ok, true);
      if (!acq.ok) throw new Error('expected acquire');

      // (a) R2-P0-3: epoch-only boundary (missing turnId) -> MUST reject with TURN_NOT_OWNED, zero side effects
      await assert.rejects(
        () =>
          kc.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-gate',
              leaseEpoch: acq.leaseEpoch,
              actualCostCents: 33,
              drainInboxSeqs: [in1.inboxSeq],
              messages: [{ id: 'm-epoch-only', role: 'assistant', kind: 'assistant', summary: 'bad' }],
            },
          }),
        (err: Error & { code?: string }) => err.code === 'TURN_NOT_OWNED',
      );

      // (b) R2-P0-3: fieldless boundary (both turnId & leaseEpoch omitted) while active lease exists -> MUST reject!
      await assert.rejects(
        () =>
          kc.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-gate',
              actualCostCents: 44,
              drainInboxSeqs: [in1.inboxSeq],
              messages: [{ id: 'm-fieldless', role: 'assistant', kind: 'assistant', summary: 'bad' }],
            },
          }),
        (err: Error & { code?: string }) => err.code === 'TURN_NOT_OWNED',
      );

      // (c) R2-P0-3: fieldless turn.release (both turnId & leaseEpoch omitted) while active lease exists -> MUST NOT release!
      const badRel = await kc.request<{ released: boolean }>({ op: 'turn.release', actorId: 'w-gate' });
      assert.equal(badRel.released, false, 'fieldless turn.release must NEVER release an active execution lease');
      assert.equal(server.scheduler.getActiveTurn('w-gate')?.leaseEpoch, acq.leaseEpoch);

      // Verify zero side effects leaked from rejected boundaries
      assert.equal(
        (db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-gate'`).get() as { spent_cents: number }).spent_cents,
        0,
      );
      assert.equal(
        (db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(in1.inboxSeq) as { drained_at: number | null }).drained_at,
        null,
      );

      // (d) R2-P1-10: meta.turnRetry audit field on an assistant message does NOT block child 'completed' settlement
      // Commit B1: settles attempt to 'completed' and charges 20 cents
      const b1 = await kc.request<{ seq: number; spentCents: number; drained: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-gate',
          turnId: 't-gate-1',
          leaseEpoch: acq.leaseEpoch,
          idempotencyKey: 'idem-b1',
          actualCostCents: 20,
          actorStatus: 'idle',
          drainInboxSeqs: [in1.inboxSeq],
          messages: [
            {
              id: 'm-b1',
              role: 'assistant',
              kind: 'assistant',
              summary: 'done b1',
              meta: { turnRetry: { attempt: 1, maxAttempts: 3, inboxSeqs: [in1.inboxSeq], reason: 'audit_only', interrupted: false, exhausted: false, ts: Date.now() } },
            },
          ],
        },
      });
      assert.equal(b1.spentCents, 20);
      assert.equal(b1.drained, 1);
      const attStatus = (
        db.raw.prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-gate' AND turn_id = 't-gate-1'`).get() as { status: string }
      ).status;
      assert.equal(attStatus, 'completed', 'meta.turnRetry audit field must NOT prevent normal completed settlement');

      // (e) R2-P0-4: Before turn.release, replaying B1 with SAME idempotencyKey returns cached idempotent reply,
      // while submitting B2 with a DIFFERENT idempotencyKey MUST be rejected BEFORE spend/drain/outbound!
      const b1Replay = await kc.request<{ idempotent?: boolean; spentCents: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-gate',
          turnId: 't-gate-1',
          leaseEpoch: acq.leaseEpoch,
          idempotencyKey: 'idem-b1',
          actualCostCents: 20,
        },
      });
      assert.equal(b1Replay.idempotent, true);

      await assert.rejects(
        () =>
          kc.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-gate',
              turnId: 't-gate-1',
              leaseEpoch: acq.leaseEpoch,
              idempotencyKey: 'idem-b2-post-terminal',
              actualCostCents: 99,
              drainInboxSeqs: [in2.inboxSeq],
              outboundInbox: [{ targetActorId: 'p-recv', senderId: 'w-gate', kind: 'message', payload: { text: 'MUST_NOT_SEND' } }],
              messages: [{ id: 'm-b2-bad', role: 'assistant', kind: 'assistant', summary: 'post-terminal leak' }],
            },
          }),
        (err: Error & { code?: string }) => err.code === 'ATTEMPT_ALREADY_SETTLED',
      );
      assert.equal(
        (db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-gate'`).get() as { spent_cents: number }).spent_cents,
        20,
        'post-terminal boundary MUST NOT add spend',
      );
      assert.equal(
        (db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(in2.inboxSeq) as { drained_at: number | null }).drained_at,
        null,
        'post-terminal boundary MUST NOT drain additional inbox seqs',
      );
      assert.equal(
        (db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'p-recv'`).get() as { c: number }).c,
        0,
        'post-terminal boundary MUST NOT post outboundInbox',
      );

      await kc.request({ op: 'turn.release', actorId: 'w-gate', turnId: 't-gate-1', leaseEpoch: acq.leaseEpoch });
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('11. Astra R2-P1-1 + R2-P1-2 + same-batch release/acquire wakeup + nested GroupCommit guard + Worker held guard (§9 P1)', async () => {
    const tmp = makeTmpDir('leaf-i3710-r2-p1-own-');
    const dbPath = path.join(tmp, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir: path.join(tmp, 'traces'), groupCommitMs: 40 });
    const c1 = new KernelClient(sockPath);
    const c2 = new KernelClient(sockPath);

    try {
      await server.start();
      await Promise.all([c1.connect(), c2.connect()]);

      // (a) Nested GroupCommitQueue guard: flushing inside an active outer db.inTransaction MUST throw
      assert.throws(() => {
        db.inTransaction(() => {
          server.queue.flushNow();
        });
      }, /cannot run inside an active outer SQLite transaction/i);

      // (b) R2-P1-1: SQL error in hasPendingInbox during releaseTurn MUST leave activeTurns untouched
      await c1.request({ op: 'actor.upsert', actor: { id: 'w-rel-err', kind: 'worker', name: 'RelErr', status: 'idle' } });
      const acqRel = await c1.request<AcquireTurnResult>({ op: 'turn.acquire', actorId: 'w-rel-err', turnId: 't-rel-err' });
      assert.equal(acqRel.ok, true);
      if (!acqRel.ok) throw new Error('expected acq');
      const origHasPending = server.scheduler.hasPendingInbox.bind(server.scheduler);
      (server.scheduler as unknown as { hasPendingInbox: (id: string, now?: number) => boolean }).hasPendingInbox = () => {
        throw new Error('simulated_sqlite_query_error');
      };
      try {
        assert.throws(() => server.scheduler.releaseTurn('w-rel-err', 't-rel-err', Date.now(), acqRel.leaseEpoch));
        assert.equal(
          server.scheduler.getActiveTurn('w-rel-err')?.leaseEpoch,
          acqRel.leaseEpoch,
          'exact active turn lease MUST remain intact if SQLite query throws inside releaseTurn',
        );
      } finally {
        (server.scheduler as unknown as { hasPendingInbox: (id: string, now?: number) => boolean }).hasPendingInbox = origHasPending;
      }
      await c1.request({ op: 'turn.release', actorId: 'w-rel-err', turnId: 't-rel-err', leaseEpoch: acqRel.leaseEpoch });

      // (c) Same-batch release(T1) + acquire(T2) MUST NOT emit a spurious T1 wakeup!
      await c1.request({ op: 'actor.upsert', actor: { id: 'w-batch', kind: 'worker', name: 'Batch', status: 'idle' } });
      await c1.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-batch', senderId: 'user', kind: 'input', payload: { text: 'pending work' } },
      });
      const acqT1 = await c1.request<AcquireTurnResult>({ op: 'turn.acquire', actorId: 'w-batch', turnId: 't-batch-1' });
      assert.equal(acqT1.ok, true);
      if (!acqT1.ok) throw new Error('expected t1');

      const wakeups: Array<{ actorId: string; reason: string }> = [];
      const offWake = server.scheduler.onWakeup((ev) => wakeups.push({ actorId: ev.actorId, reason: ev.reason }));
      const [relT1, acqT2] = await Promise.all([
        c1.request<{ released: boolean }>({ op: 'turn.release', actorId: 'w-batch', turnId: 't-batch-1', leaseEpoch: acqT1.leaseEpoch }),
        c2.request<AcquireTurnResult>({ op: 'turn.acquire', actorId: 'w-batch', turnId: 't-batch-2' }),
      ]);
      offWake();
      assert.equal(relT1.released, true);
      assert.equal(acqT2.ok, true);
      assert.equal(
        wakeups.some((w) => w.actorId === 'w-batch' && w.reason === 'turn_released_pending_inbox'),
        false,
        'same-batch release(T1) + acquire(T2) MUST NOT emit spurious T1 wakeup while T2 owns actor',
      );
      if (acqT2.ok) {
        await c2.request({ op: 'turn.release', actorId: 'w-batch', turnId: 't-batch-2', leaseEpoch: acqT2.leaseEpoch });
      }

      // (d) R2-P1-6 Worker held guard: boundary.commit with actorStatus='closed' MUST NOT overwrite 'held'
      await c1.request({ op: 'actor.upsert', actor: { id: 'worker-held-1', kind: 'worker', name: 'WorkerHeld', status: 'idle' } });
      const acqWorker = await c1.request<AcquireTurnResult>({ op: 'turn.acquire', actorId: 'worker-held-1', turnId: 't-worker-1' });
      assert.equal(acqWorker.ok, true);
      if (!acqWorker.ok) throw new Error('expected worker acq');
      await c1.request({ op: 'actor.hold', actorId: 'worker-held-1', reason: 'operator_hold' });
      await c1.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-held-1',
          turnId: 't-worker-1',
          leaseEpoch: acqWorker.leaseEpoch,
          actorStatus: 'closed',
          turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 1 },
        },
      });
      const workerStatus = (db.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-held-1'`).get() as { status: string }).status;
      assert.equal(workerStatus, 'held', 'Worker boundary actorStatus=closed MUST NOT overwrite held status');
      await c1.request({ op: 'turn.release', actorId: 'worker-held-1', turnId: 't-worker-1', leaseEpoch: acqWorker.leaseEpoch });

      // (e) R2-P1-2: Disconnect recovery under persistent SQL fault stays recovering (blocking free supersession)
      // and automatically retries & recovers once fault clears WITHOUT Kernel restart!
      await c2.request({ op: 'actor.upsert', actor: { id: 'w-disc-busy', kind: 'worker', name: 'DiscBusy', status: 'idle' } });
      await c2.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-disc-busy', senderId: 'user', kind: 'input', payload: { text: 'retry after busy' } },
      });
      const tempRunner = new KernelClient(sockPath);
      await tempRunner.connect();
      const acqDisc = await tempRunner.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-disc-busy',
        turnId: 't-disc-busy-1',
      });
      assert.equal(acqDisc.ok, true);

      // Install a trigger that simulates persistent SQLITE_BUSY/abort on recovery UPDATE
      db.raw.exec(`
        CREATE TRIGGER trg_block_disc_recovery
        BEFORE UPDATE ON turn_attempts
        WHEN NEW.actor_id = 'w-disc-busy' AND NEW.status = 'interrupted'
        BEGIN
          SELECT RAISE(ABORT, 'simulated_sqlite_busy_during_recovery');
        END;
      `);

      // Disconnect tempRunner while fault trigger is active!
      await tempRunner.close();
      await new Promise((r) => setTimeout(r, 90));

      // Actor MUST be in recovering state: new acquire MUST be rejected as actor_busy (no free supersession!)
      assert.equal(server.scheduler.isActorRecovering('w-disc-busy'), true, 'failed disconnect recovery must hold recovering lock');
      const blockedReacq = await c2.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-disc-busy',
        turnId: 't-supersede-attempt',
      });
      assert.equal(blockedReacq.ok, false);
      if (!blockedReacq.ok) assert.equal(blockedReacq.reason, 'actor_busy');

      // Clear the fault trigger -> automatic backoff retry MUST complete recovery WITHOUT restarting Kernel!
      db.raw.exec(`DROP TRIGGER trg_block_disc_recovery;`);
      await waitFor(() => {
        const row = db.raw
          .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-disc-busy' AND turn_id = 't-disc-busy-1'`)
          .get() as { status: string } | undefined;
        return row?.status === 'interrupted' && !server.scheduler.isActorRecovering('w-disc-busy');
      }, 3000);

      const postRecAcq = await c2.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-disc-busy',
        turnId: 't-after-auto-recovery',
      });
      assert.equal(postRecAcq.ok, true);
      if (postRecAcq.ok) {
        assert.equal(postRecAcq.attemptNum, 2, 'auto-recovered disconnect MUST preserve attempt history (attemptNum=2)');
        await c2.request({
          op: 'turn.release',
          actorId: 'w-disc-busy',
          turnId: 't-after-auto-recovery',
          leaseEpoch: postRecAcq.leaseEpoch,
        });
      }
    } finally {
      await c1.close();
      await c2.close();
      await server.close();
      db.close();
    }
  });

  it('13. Astra R3-P1-1 + Leaf P1-3 (§8 P1): deferred boundary disconnect blocks same-turn reacquire in same batch AND !detached release race still wakes pending inbox on commit', async () => {
    const tmp = makeTmpDir('leaf-i3710-r3-p1-deferred-');
    const dbPath = path.join(tmp, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir: path.join(tmp, 'traces'),
      groupCommitMs: 60,
    });
    const c1 = new KernelClient(sockPath);
    const c2 = new KernelClient(sockPath);
    const admin = new KernelClient(sockPath);
    try {
      await server.start();
      await admin.connect();
      await c1.connect();
      await c2.connect();

      // (a) Deferred pending boundary disconnect + same-turn reacquire in same batch
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'w-defer', kind: 'worker', name: 'Defer', status: 'idle', budgetCents: 500 },
      });
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-defer', senderId: 'user', kind: 'input', payload: { text: 'defer work' } },
      });
      const acq1 = await c1.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-defer',
        turnId: 't-defer-same',
      });
      assert.equal(acq1.ok, true);
      if (!acq1.ok) throw new Error('expected acq1');

      // Queue a non-terminal boundary.commit on C1, then immediately disconnect C1 AND send same-turn reacquire from C2!
      const inflightBoundary = c1
        .request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'w-defer',
            turnId: 't-defer-same',
            leaseEpoch: acq1.leaseEpoch,
            idempotencyKey: 'defer-step-1',
            actorStatus: 'running',
            messages: [{ id: 'm-def-1', role: 'assistant', kind: 'assistant', summary: 'partial step' }],
          },
        })
        .catch(() => null);
      await new Promise((r) => setTimeout(r, 10));
      // Abruptly drop C1 while boundary is queued in GroupCommit window
      await c1.close();
      await new Promise((r) => setTimeout(r, 5));
      // Immediately attempt same-turn reacquire from C2 while deferred disconnect is pending!
      const racingReacq = await c2.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-defer',
        turnId: 't-defer-same',
      });
      assert.equal(racingReacq.ok, false, 'deferred disconnect MUST freeze recoveringTurns immediately and reject same-turn reacquire');
      if (!racingReacq.ok) assert.equal(racingReacq.reason, 'actor_busy');
      await inflightBoundary;

      // Wait for deferred disconnect recovery to commit and clear recoveringTurns
      await waitFor(() => {
        const row = db.raw
          .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-defer' AND lease_epoch = ?`)
          .get(acq1.leaseEpoch) as { status: string } | undefined;
        return row?.status === 'interrupted' && !server.scheduler.isActorRecovering('w-defer');
      }, 3000);

      // (b) Racing turn.release + disconnect (!detached branch) MUST still emit pending inbox wakeup on commit
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'w-race-wake', kind: 'worker', name: 'RaceWake', status: 'idle', budgetCents: 500 },
      });
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-race-wake', senderId: 'user', kind: 'input', payload: { text: 'pending msg' } },
      });
      const c3 = new KernelClient(sockPath);
      await c3.connect();
      const wakeups: string[] = [];
      const unsub = server.scheduler.onWakeup((ev) => {
        if (ev.actorId === 'w-race-wake') wakeups.push(ev.reason);
      });
      try {
        const acq3 = await c3.request<AcquireTurnResult>({
          op: 'turn.acquire',
          actorId: 'w-race-wake',
          turnId: 't-race-wake',
        });
        assert.equal(acq3.ok, true);
        if (!acq3.ok) throw new Error('expected acq3');
        wakeups.length = 0;

        // Queue turn.release and disconnect right behind it so release runs while recoveringTurns is set,
        // and disconnect recovery hits `!detached` -> MUST clear recoveringTurns + emit wakeup in tx.onCommit!
        const relP = c3
          .request({
            op: 'turn.release',
            actorId: 'w-race-wake',
            turnId: 't-race-wake',
            leaseEpoch: acq3.leaseEpoch,
          })
          .catch(() => null);
        await new Promise((r) => setTimeout(r, 10));
        await c3.close();
        await relP;

        await waitFor(
          () => !server.scheduler.isActorRecovering('w-race-wake') && wakeups.length > 0,
          3000,
        );
        assert.ok(wakeups.length > 0, '!detached disconnect recovery branch MUST emit pending inbox wakeup on commit');
      } finally {
        unsub();
        await c3.close();
      }
    } finally {
      await c1.close();
      await c2.close();
      await admin.close();
      await server.close();
      db.close();
    }
  });

  it('14. Astra R3-P1-9 + R3-P1-2 + R3-P1-7 + P2-2 (§8 P1): blank turnId rejected with 0 mutation, invalid/conflicting spendItems & cross-actor idempotency rejected, explicit 0/false per-seq metadata never falls back to parent', async () => {
    const tmp = makeTmpDir('leaf-i3710-r3-p1-guards-');
    const dbPath = path.join(tmp, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir: path.join(tmp, 'traces'), groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);
    try {
      await server.start();
      await kc.connect();
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-guard', kind: 'worker', name: 'Guard', status: 'idle', budgetCents: 1000 },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-other', kind: 'worker', name: 'Other', status: 'idle', budgetCents: 1000 },
      });

      // (a) R3-P1-9: Blank & whitespace turnId rejected with ZERO memory or SQLite mutation
      for (const badTurnId of ['', '   ', '\t\n']) {
        const res = await kc.request<AcquireTurnResult>({
          op: 'turn.acquire',
          actorId: 'w-guard',
          turnId: badTurnId,
        });
        assert.equal(res.ok, false, `blank turnId ${JSON.stringify(badTurnId)} MUST be rejected`);
        if (!res.ok) assert.equal(res.reason, 'invalid_turn_id');
      }
      assert.equal(server.scheduler.getActiveTurn('w-guard'), undefined, 'no active turn in memory after blank turnId');
      const attemptsCnt = (
        db.raw.prepare(`SELECT COUNT(*) AS c FROM turn_attempts WHERE actor_id = 'w-guard'`).get() as { c: number }
      ).c;
      assert.equal(attemptsCnt, 0, 'zero SQLite turn_attempts rows after blank turnId');

      // (b) R3-P1-2 + P2-2: Invalid spendItems rejected cleanly; conflicting accountingId rejected; cross-actor idem rejected
      const acq = await kc.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-guard',
        turnId: 't-guard-1',
      });
      assert.equal(acq.ok, true);
      if (!acq.ok) throw new Error('expected acq');

      await assert.rejects(
        () =>
          kc.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-guard',
              turnId: 't-guard-1',
              leaseEpoch: acq.leaseEpoch,
              idempotencyKey: 'bad-spend-key',
              actualCostCents: 25,
              spendItems: [{ accountingId: '   ', kind: 'main', costCents: 25 }],
            },
          }),
        (err: { code?: string }) => err.code === 'INVALID_SPEND_ITEM',
        'invalid/empty accountingId in non-empty spendItems must reject with INVALID_SPEND_ITEM instead of zeroing cost',
      );

      await kc.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-guard',
          turnId: 't-guard-1',
          leaseEpoch: acq.leaseEpoch,
          idempotencyKey: 'good-spend-key-1',
          spendItems: [{ accountingId: 'acct-strict-1', kind: 'main', costCents: 20, inputTokens: 100, outputTokens: 20 }],
        },
      });
      // Conflicting costCents on same accountingId MUST reject with ACCOUNTING_ID_CONFLICT
      await assert.rejects(
        () =>
          kc.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-guard',
              turnId: 't-guard-1',
              leaseEpoch: acq.leaseEpoch,
              idempotencyKey: 'conflict-spend-key-2',
              spendItems: [{ accountingId: 'acct-strict-1', kind: 'main', costCents: 35, inputTokens: 100, outputTokens: 20 }],
            },
          }),
        (err: { code?: string }) => err.code === 'ACCOUNTING_ID_CONFLICT',
        'conflicting provider_spend_accounting record MUST be rejected instead of silently ignored',
      );
      // Cross-actor idempotency key replay MUST reject with IDEMPOTENCY_CONFLICT (P2-2)
      const otherAcq = await kc.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-other',
        turnId: 't-other-1',
      });
      assert.equal(otherAcq.ok, true);
      if (otherAcq.ok) {
        await assert.rejects(
          () =>
            kc.request({
              op: 'boundary.commit',
              boundary: {
                actorId: 'w-other',
                turnId: 't-other-1',
                leaseEpoch: otherAcq.leaseEpoch,
                idempotencyKey: 'good-spend-key-1',
              },
            }),
          (err: { code?: string }) => err.code === 'IDEMPOTENCY_CONFLICT',
          'replaying another actor idempotencyKey MUST reject with IDEMPOTENCY_CONFLICT',
        );
        await kc.request({ op: 'turn.release', actorId: 'w-other', turnId: 't-other-1', leaseEpoch: otherAcq.leaseEpoch });
      }
      await kc.request({ op: 'turn.release', actorId: 'w-guard', turnId: 't-guard-1', leaseEpoch: acq.leaseEpoch });

      // (c) R3-P1-7: Explicit per-seq hadProgress=false and consecutiveSameErrorCount=0 MUST NOT fall back to parent true/nonzero
      const s1 = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-guard', senderId: 'user', kind: 'input', payload: { text: 'seq-A' } },
      });
      const s2 = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-guard', senderId: 'user', kind: 'input', payload: { text: 'seq-B' } },
      });
      const acqMeta = await kc.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-guard',
        turnId: 't-meta-1',
      });
      assert.equal(acqMeta.ok, true);
      if (!acqMeta.ok) throw new Error('expected acqMeta');

      await kc.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-guard',
          turnId: 't-meta-1',
          leaseEpoch: acqMeta.leaseEpoch,
          idempotencyKey: 'meta-settle-1',
          actorStatus: 'idle',
          turnAttemptSettlement: {
            status: 'failed',
            hadProgress: true,
            errorSignature: 'sig-parent',
            consecutiveSameErrorCount: 3,
            failureReason: 'parent_err',
            perSeqStatus: {
              [String(s1.inboxSeq)]: 'failed',
              [String(s2.inboxSeq)]: 'failed',
            },
            perSeqErrorMeta: {
              [String(s1.inboxSeq)]: {
                errorSignature: 'sig-A',
                consecutiveSameErrorCount: 2,
                hadProgress: true,
                failureReason: 'reason_A',
              },
              [String(s2.inboxSeq)]: {
                errorSignature: 'sig-B',
                consecutiveSameErrorCount: 0,
                hadProgress: false,
                failureReason: 'reason_B',
              },
            },
          },
        },
      });
      await kc.request({ op: 'turn.release', actorId: 'w-guard', turnId: 't-meta-1', leaseEpoch: acqMeta.leaseEpoch });

      const acqNext = await kc.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-guard',
        turnId: 't-meta-2',
      });
      assert.equal(acqNext.ok, true);
      if (acqNext.ok) {
        const perSeq = acqNext.priorRetry?.perSeqPrior;
        assert.ok(perSeq, 'perSeqPrior must be populated');
        assert.equal(perSeq[String(s1.inboxSeq)]?.hadProgress, true);
        assert.equal(perSeq[String(s1.inboxSeq)]?.consecutiveSameErrorCount, 2);
        assert.equal(perSeq[String(s2.inboxSeq)]?.hadProgress, false, 'explicit child hadProgress=false MUST NOT fall back to parent true');
        assert.equal(
          perSeq[String(s2.inboxSeq)]?.consecutiveSameErrorCount,
          0,
          'explicit child consecutiveSameErrorCount=0 MUST be preserved verbatim (not omitted or defaulted to parent 3)',
        );
        await kc.request({ op: 'turn.release', actorId: 'w-guard', turnId: 't-meta-2', leaseEpoch: acqNext.leaseEpoch });
      }
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('R6-P0-3 & R6-P1: turn.release returns structured non-ownership reasons and spendReconciliationOnly bills once + settles reservation without active turn', async () => {
    const { dbPath, tracesDir, sockPath } = makeTmpEnv('i3710-r6-reconcile-');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();
    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-reconcile', kind: 'worker', name: 'Reconcile', status: 'idle', budgetCents: 100 },
      });

      // 1. Structured turn.release reasons
      const relNoActive = await client.request<{ released: boolean; reason?: string }>({
        op: 'turn.release',
        actorId: 'w-reconcile',
        turnId: 't-none',
        leaseEpoch: 1,
      });
      assert.equal(relNoActive.released, false);
      assert.equal(relNoActive.reason, 'not_active');

      const acq = await client.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-reconcile',
        turnId: 't-live-1',
      });
      assert.equal(acq.ok, true);
      if (!acq.ok) throw new Error('acquire failed');

      const relInvalidId = await client.request<{ released: boolean; reason?: string }>({
        op: 'turn.release',
        actorId: 'w-reconcile',
      });
      assert.equal(relInvalidId.released, false);
      assert.equal(relInvalidId.reason, 'invalid_identity');

      const relWrongOwner = await client.request<{ released: boolean; reason?: string }>({
        op: 'turn.release',
        actorId: 'w-reconcile',
        turnId: 't-wrong',
        leaseEpoch: acq.leaseEpoch,
      });
      assert.equal(relWrongOwner.released, false);
      assert.equal(relWrongOwner.reason, 'not_owned');

      // Reserve budget and then release turn (simulating unconfirmed spend retained reservation after turn ended)
      const resId = 'res-reconcile-1';
      const rsv = await client.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'w-reconcile',
        reservationId: resId,
        amountCents: 40,
      });
      assert.equal(rsv.ok, true);
      assert.equal(server.ledger.getActor('w-reconcile')?.reservedCents, 40);

      const relOk = await client.request<{ released: boolean }>({
        op: 'turn.release',
        actorId: 'w-reconcile',
        turnId: 't-live-1',
        leaseEpoch: acq.leaseEpoch,
      });
      assert.equal(relOk.released, true);

      // 2. spendReconciliationOnly MUST reject any execution side effects
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-reconcile',
              spendReconciliationOnly: true,
              actorStatus: 'idle',
              spendItems: [{ accountingId: 'acct-bad-1', kind: 'main', costCents: 15 }],
            },
          }),
        /INVALID_PARAMS|zero execution side effects/,
      );

      // 3. spendReconciliationOnly bills once AND releases reservationId even with NO active turn
      const rec1 = await client.request<{ spentCents: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-reconcile',
          turnId: 't-live-1',
          leaseEpoch: acq.leaseEpoch,
          idempotencyKey: 'spend-reconcile:w-reconcile:t-live-1:acct-rec-1',
          spendReconciliationOnly: true,
          reservationId: resId,
          actualCostCents: 15,
          spendItems: [{ accountingId: 'acct-rec-1', kind: 'main', costCents: 15, inputTokens: 100, outputTokens: 20 }],
        },
      });
      assert.equal(rec1.spentCents, 15);
      assert.equal(server.ledger.getActor('w-reconcile')?.spentCents, 15);
      assert.equal(server.ledger.getActor('w-reconcile')?.reservedCents, 0, 'reservation MUST be released on spend reconciliation');

      // 4. Replaying with a NEW idempotencyKey MUST still deduplicate via provider_spend_accounting (0 double-billing!)
      const rec2 = await client.request<{ spentCents: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-reconcile',
          idempotencyKey: 'spend-reconcile:second-replay:acct-rec-1',
          spendReconciliationOnly: true,
          reservationId: resId,
          actualCostCents: 15,
          spendItems: [{ accountingId: 'acct-rec-1', kind: 'main', costCents: 15, inputTokens: 100, outputTokens: 20 }],
        },
      });
      assert.equal(rec2.spentCents, 15, 'replayed spend MUST be billed exactly once');
      assert.equal(server.ledger.getActor('w-reconcile')?.spentCents, 15);

      // 5. R8-P1 (P1-R7-4): Replaying with the SAME cached idempotencyKey succeeds ONLY when the
      // canonical financial payload matches; any conflicting cost/token/accountingId payload MUST be
      // rejected with ACCOUNTING_ID_CONFLICT instead of returning cached ok!
      const recSameKeyExact = await client.request<{ spentCents: number; idempotent?: boolean }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-reconcile',
          turnId: 't-live-1',
          leaseEpoch: acq.leaseEpoch,
          idempotencyKey: 'spend-reconcile:w-reconcile:t-live-1:acct-rec-1',
          spendReconciliationOnly: true,
          reservationId: resId,
          actualCostCents: 15,
          spendItems: [{ accountingId: 'acct-rec-1', kind: 'main', costCents: 15, inputTokens: 100, outputTokens: 20 }],
        },
      });
      assert.equal(recSameKeyExact.idempotent, true);
      assert.equal(recSameKeyExact.spentCents, 15);

      const isAccountingConflict = (err: unknown): boolean =>
        err instanceof Error && (err as { code?: string }).code === 'ACCOUNTING_ID_CONFLICT';

      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-reconcile',
              turnId: 't-live-1',
              leaseEpoch: acq.leaseEpoch,
              idempotencyKey: 'spend-reconcile:w-reconcile:t-live-1:acct-rec-1',
              spendReconciliationOnly: true,
              reservationId: resId,
              actualCostCents: 29,
              spendItems: [{ accountingId: 'acct-rec-1', kind: 'main', costCents: 29, inputTokens: 100, outputTokens: 20 }],
            },
          }),
        isAccountingConflict,
        'P1-R7-4: conflicting cost reusing cached spendReconciliationOnly idempotencyKey MUST throw ACCOUNTING_ID_CONFLICT',
      );

      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-reconcile',
              turnId: 't-live-1',
              leaseEpoch: acq.leaseEpoch,
              idempotencyKey: 'spend-reconcile:w-reconcile:t-live-1:acct-rec-1',
              spendReconciliationOnly: true,
              reservationId: resId,
              actualCostCents: 15,
              spendItems: [{ accountingId: 'acct-rec-1', kind: 'main', costCents: 15, inputTokens: 999, outputTokens: 20 }],
            },
          }),
        isAccountingConflict,
        'P1-R7-4: conflicting inputTokens reusing cached spendReconciliationOnly idempotencyKey MUST throw ACCOUNTING_ID_CONFLICT',
      );

      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-reconcile',
              turnId: 't-live-1',
              leaseEpoch: acq.leaseEpoch,
              idempotencyKey: 'spend-reconcile:w-reconcile:t-live-1:acct-rec-1',
              spendReconciliationOnly: true,
              reservationId: resId,
              actualCostCents: 15,
              spendItems: [{ accountingId: 'acct-other-1', kind: 'main', costCents: 15, inputTokens: 100, outputTokens: 20 }],
            },
          }),
        isAccountingConflict,
        'P1-R7-4: conflicting accountingId reusing cached spendReconciliationOnly idempotencyKey MUST throw ACCOUNTING_ID_CONFLICT',
      );

      assert.equal(server.ledger.getActor('w-reconcile')?.spentCents, 15);

      // 6. R9-P2-1: Explicit mode collision guard on cached idempotencyKey:
      //    Reusing a cached spendReconciliationOnly key for a normal boundary commit (or vice versa)
      //    MUST reject with IDEMPOTENCY_CONFLICT!
      const isIdempotencyConflict = (err: unknown): boolean =>
        err instanceof Error && (err as { code?: string }).code === 'IDEMPOTENCY_CONFLICT';

      // Direction A: Cached spendReconciliationOnly=true key reused by a normal boundary commit
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-reconcile',
              turnId: 't-live-1',
              leaseEpoch: acq.leaseEpoch,
              idempotencyKey: 'spend-reconcile:w-reconcile:t-live-1:acct-rec-1',
              actualCostCents: 15,
              spendItems: [{ accountingId: 'acct-rec-1', kind: 'main', costCents: 15, inputTokens: 100, outputTokens: 20 }],
            },
          }),
        isIdempotencyConflict,
        'R9-P2-1: normal boundary.commit reusing cached spendReconciliationOnly idempotencyKey MUST throw IDEMPOTENCY_CONFLICT',
      );

      // Direction B: Cached normal boundary.commit key reused by spendReconciliationOnly=true
      const acqMode = await client.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-reconcile',
        turnId: 't-mode-normal-1',
      });
      assert.equal(acqMode.ok, true);
      if (!acqMode.ok) throw new Error('acquire failed');

      const normalKey = 'normal-boundary-key:w-reconcile:t-mode-normal-1';
      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-reconcile',
          turnId: 't-mode-normal-1',
          leaseEpoch: acqMode.leaseEpoch,
          idempotencyKey: normalKey,
          actualCostCents: 5,
          spendItems: [{ accountingId: 'acct-mode-norm-1', kind: 'main', costCents: 5 }],
          actorStatus: 'idle',
        },
      });
      await client.request({
        op: 'turn.release',
        actorId: 'w-reconcile',
        turnId: 't-mode-normal-1',
        leaseEpoch: acqMode.leaseEpoch,
      });

      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-reconcile',
              turnId: 't-mode-normal-1',
              leaseEpoch: acqMode.leaseEpoch,
              idempotencyKey: normalKey,
              spendReconciliationOnly: true,
              actualCostCents: 5,
              spendItems: [{ accountingId: 'acct-mode-norm-1', kind: 'main', costCents: 5 }],
            },
          }),
        isIdempotencyConflict,
        'R9-P2-1: spendReconciliationOnly reusing cached normal boundary idempotencyKey MUST throw IDEMPOTENCY_CONFLICT',
      );
      assert.equal(server.ledger.getActor('w-reconcile')?.spentCents, 20);
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });

  it('R9-P1-2 (P1-R8-2): multi-actor disconnect cleanup is exception-safe across TurnScheduler.onConnectionClosed, releaseTurnIfOwned, and BoundaryInflightTracker', async () => {
    // Part (a): Direct TurnScheduler.onConnectionClosed(connId) & releaseTurnIfOwned() with 2 active leases
    // on the same connection where SQLite read fails during Actor A's inbox check -> BOTH A & B reclaimed,
    // Actor B's wakeup still fires, and zero leases are stranded!
    {
      const { dbPath, tracesDir, sockPath } = makeTmpEnv('i3710-r9-p1-2a-');
      const db = openKernelDb(dbPath);
      const server = new KernelServer(db, {
        socketPath: sockPath,
        tracesDir,
        groupCommitMs: 2,
        idleSweepIntervalMs: 0,
        walCheckpointIntervalMs: 0,
        casGcIntervalMs: 0,
        logStream: { write: () => true },
      });
      await server.start();
      const client = new KernelClient(sockPath);
      await client.connect();

      const wakeups: Array<{ actorId: string; reason: string }> = [];
      const unsubWake = server.scheduler.onWakeup((ev) => wakeups.push({ actorId: ev.actorId, reason: ev.reason }));
      try {
        for (const id of ['w-disc-direct-a', 'w-disc-direct-b', 'w-disc-direct-c']) {
          await client.request({
            op: 'actor.upsert',
            actor: { id, kind: 'worker', name: id, status: 'idle', budgetCents: 100 },
          });
          await client.request({
            op: 'inbox.post',
            message: { targetActorId: id, senderId: 'user', kind: 'input', payload: { text: `msg for ${id}` } },
          });
        }

        const acqA = server.scheduler.tryAcquireTurn('w-disc-direct-a', 't-da-1', 'conn:shared-direct');
        const acqB = server.scheduler.tryAcquireTurn('w-disc-direct-b', 't-db-1', 'conn:shared-direct');
        assert.equal(acqA.ok, true);
        assert.equal(acqB.ok, true);
        wakeups.length = 0;

        // Inject transient SQLite error on hasPendingInbox ONLY for Actor A
        const origHasPending = server.scheduler.hasPendingInbox.bind(server.scheduler);
        server.scheduler.hasPendingInbox = (actorId: string, now?: number) => {
          if (actorId === 'w-disc-direct-a' || actorId === 'w-disc-direct-c') {
            throw new Error('SQLITE_IOERR: injected transient inbox read failure');
          }
          return origHasPending(actorId, now);
        };

        try {
          const res = server.scheduler.onConnectionClosed('conn:shared-direct', Date.now());
          assert.deepEqual(
            [...res.releasedTurns].sort(),
            ['w-disc-direct-a', 'w-disc-direct-b'],
            'P1-R8-2: BOTH Actor A and Actor B MUST be reclaimed despite SQLite error on Actor A',
          );
          assert.equal(server.scheduler.getActiveTurn('w-disc-direct-a'), undefined, 'Actor A must not be stranded');
          assert.equal(server.scheduler.getActiveTurn('w-disc-direct-b'), undefined, 'Actor B must not be stranded');
          assert.deepEqual(res.wokenActors, ['w-disc-direct-b'], 'Actor B must still be woken up');
          assert.ok(
            wakeups.some((w) => w.actorId === 'w-disc-direct-b' && w.reason === 'disconnect_recovery'),
            'P1-R8-2: Actor B disconnect_recovery wakeup MUST still fire',
          );

          // Also verify releaseTurnIfOwned() reclaims ownership & returns true even when hasPendingInbox throws!
          const acqC = server.scheduler.tryAcquireTurn('w-disc-direct-c', 't-dc-1', 'conn:shared-c');
          assert.equal(acqC.ok, true);
          const releasedC = server.scheduler.releaseTurnIfOwned('w-disc-direct-c', 'conn:shared-c', Date.now(), false);
          assert.equal(releasedC, true, 'P1-R8-2: releaseTurnIfOwned MUST return true even on post-delete SQLite error');
          assert.equal(server.scheduler.getActiveTurn('w-disc-direct-c'), undefined, 'Actor C must be removed from activeTurns');
        } finally {
          server.scheduler.hasPendingInbox = origHasPending;
        }
      } finally {
        unsubWake();
        await client.close();
        await server.close();
        db.close();
      }
    }

    // Part (b): Full KernelServer / BoundaryInflightTracker disconnect with 2 real leases (Actor A & Actor B)
    // on 1 shared UDS connection where a transient SQLite failure is injected on Actor A's disconnect recovery!
    {
      const { dbPath, tracesDir, sockPath } = makeTmpEnv('i3710-r9-p1-2b-');
      const db = openKernelDb(dbPath);
      const bgErrors: Array<{ source?: string; actorId?: unknown }> = [];
      const server = new KernelServer(db, {
        socketPath: sockPath,
        tracesDir,
        groupCommitMs: 2,
        idleSweepIntervalMs: 0,
        walCheckpointIntervalMs: 0,
        casGcIntervalMs: 0,
        errorLogStream: {
          write: (chunk: string) => {
            for (const line of chunk.split('\n')) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                const parsed = JSON.parse(trimmed) as { event?: string; source?: string; actorId?: unknown };
                if (parsed.event === 'kernel.background_error') {
                  bgErrors.push({ source: parsed.source, actorId: parsed.actorId });
                }
              } catch {
                // ignore non-json lines
              }
            }
            return true;
          },
        },
      });
      await server.start();

      const adminClient = new KernelClient(sockPath);
      await adminClient.connect();
      const sharedRunnerClient = new KernelClient(sockPath);
      await sharedRunnerClient.connect();

      const wakeups: Array<{ actorId: string; reason: string }> = [];
      const unsubWake = server.scheduler.onWakeup((ev) => wakeups.push({ actorId: ev.actorId, reason: ev.reason }));

      try {
        for (const id of ['w-inflight-a', 'w-inflight-b']) {
          await adminClient.request({
            op: 'actor.upsert',
            actor: { id, kind: 'worker', name: id, status: 'idle', budgetCents: 100 },
          });
          await adminClient.request({
            op: 'inbox.post',
            message: { targetActorId: id, senderId: 'user', kind: 'input', payload: { text: `pending for ${id}` } },
          });
        }

        // Acquire BOTH leases on the SAME runner UDS connection
        const acqA = await sharedRunnerClient.request<AcquireTurnResult>({
          op: 'turn.acquire',
          actorId: 'w-inflight-a',
          turnId: 't-inf-a-1',
        });
        const acqB = await sharedRunnerClient.request<AcquireTurnResult>({
          op: 'turn.acquire',
          actorId: 'w-inflight-b',
          turnId: 't-inf-b-1',
        });
        assert.equal(acqA.ok, true);
        assert.equal(acqB.ok, true);
        wakeups.length = 0;

        // Inject a transient SQLite failure ONLY on Actor A's turn_attempts settlement during disconnect recovery
        db.raw.exec(`
          CREATE TRIGGER trg_fail_disc_a
          BEFORE UPDATE ON turn_attempts
          WHEN NEW.actor_id = 'w-inflight-a' AND NEW.status = 'interrupted'
          BEGIN
            SELECT RAISE(ABORT, 'SQLITE_IOERR: injected transient disconnect recovery failure for A');
          END;
        `);

        // Disconnect the shared runner UDS connection abruptly!
        await sharedRunnerClient.close();

        // Actor B MUST be immediately reclaimed, durably settled in turn_attempts, and woken up without being blocked by Actor A!
        await waitFor(
          () =>
            server.scheduler.getActiveTurn('w-inflight-b') === undefined &&
            !server.scheduler.isActorRecovering('w-inflight-b') &&
            wakeups.some((w) => w.actorId === 'w-inflight-b' && w.reason === 'disconnect_recovery'),
          3_000,
        );
        const rowB = db.raw
          .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = ? AND turn_id = ?`)
          .get('w-inflight-b', 't-inf-b-1') as { status: string; failure_reason: string | null } | undefined;
        assert.equal(rowB?.status, 'interrupted', 'P1-R8-2: Actor B turn_attempts MUST be durably settled as interrupted');
        assert.equal(rowB?.failure_reason, 'runner_disconnected_mid_turn');

        // Actor A must have logged a background error and remain fenced in recoveringTurns while retrying
        await waitFor(() => bgErrors.some((e) => e.actorId === 'w-inflight-a'), 2_000);
        assert.equal(
          server.scheduler.isActorRecovering('w-inflight-a'),
          true,
          'Actor A must remain fenced in recoveringTurns until transient SQLite error clears',
        );

        // Clear the transient SQLite error -> Actor A's scheduled retry MUST reclaim/settle turn_attempts and emit wakeup!
        db.raw.exec(`DROP TRIGGER IF EXISTS trg_fail_disc_a;`);

        await waitFor(
          () =>
            server.scheduler.getActiveTurn('w-inflight-a') === undefined &&
            !server.scheduler.isActorRecovering('w-inflight-a') &&
            wakeups.some((w) => w.actorId === 'w-inflight-a' && w.reason === 'disconnect_recovery'),
          3_000,
        );
        const rowA = db.raw
          .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = ? AND turn_id = ?`)
          .get('w-inflight-a', 't-inf-a-1') as { status: string; failure_reason: string | null } | undefined;
        assert.equal(rowA?.status, 'interrupted', 'P1-R8-2: Actor A retry MUST durably settle turn_attempts as interrupted');
        assert.equal(rowA?.failure_reason, 'runner_disconnected_mid_turn');
        assert.equal(server.scheduler.getMetrics().activeTurns, 0, 'zero active turns remaining after both actors recover');

        // Also verify tx.onCommit wakeup error isolation: if notifyExternalWakeup throws on Actor A,
        // recoveringTurns is STILL cleared and error is routed to onBackgroundError!
        const runner2 = new KernelClient(sockPath);
        await runner2.connect();
        try {
          const acqA2 = await runner2.request<AcquireTurnResult>({
            op: 'turn.acquire',
            actorId: 'w-inflight-a',
            turnId: 't-inf-a-2',
          });
          assert.equal(acqA2.ok, true);
          const origNotify = server.scheduler.notifyExternalWakeup.bind(server.scheduler);
          server.scheduler.notifyExternalWakeup = (targetActorId, opts) => {
            if (targetActorId === 'w-inflight-a') {
              throw new Error('SQLITE_IOERR: injected onCommit wakeup read error');
            }
            return origNotify(targetActorId, opts);
          };
          try {
            await runner2.close();
            await waitFor(
              () =>
                server.scheduler.getActiveTurn('w-inflight-a') === undefined &&
                !server.scheduler.isActorRecovering('w-inflight-a') &&
                bgErrors.some((e) => e.source === 'disconnect_recovery_wakeup_notify' && e.actorId === 'w-inflight-a'),
              3_000,
            );
          } finally {
            server.scheduler.notifyExternalWakeup = origNotify;
          }
        } finally {
          await runner2.close().catch(() => {});
        }
      } finally {
        db.raw.exec(`DROP TRIGGER IF EXISTS trg_fail_disc_a;`);
        unsubWake();
        await sharedRunnerClient.close().catch(() => {});
        await adminClient.close();
        await server.close();
        db.close();
      }
    }
  });

  it('re-prepares cached turn-attempts statements transparently after DatabaseSync close -> open on the same instance', () => {
    const tmp = makeTmpDir('leaf-stmt-reopen-');
    const dbPath = path.join(tmp, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('w-reopen', 'worker', 'Reopen', 'idle', ?)`)
      .run(now);
    kdb.close();

    const raw = new DatabaseSync(dbPath);
    try {
      assert.equal(getRunningTurnAttemptInDb(raw, 'w-reopen'), null);
      const claimed = claimTurnAttemptInTx(raw, {
        actorId: 'w-reopen',
        turnId: 't-reopen-1',
        leaseEpoch: 1,
        attemptId: 'att-reopen-1',
        ownerConnId: 'conn:1',
        now,
      });
      assert.equal(claimed.attemptId, 'att-reopen-1');
      assert.equal(getRunningTurnAttemptInDb(raw, 'w-reopen')?.attemptId, 'att-reopen-1');

      // Close and reopen the SAME DatabaseSync JS object -> cached StatementSync handles are finalized
      raw.close();
      raw.open();

      const afterReopen = getRunningTurnAttemptInDb(raw, 'w-reopen');
      assert.equal(afterReopen?.attemptId, 'att-reopen-1');
      assert.equal(afterReopen?.status, 'running');
      const prior = findPriorAttemptsBySeqInDb(raw, 'w-reopen', [1]);
      assert.equal(prior.priorRetry, null);
    } finally {
      if (raw.isOpen) raw.close();
    }
  });

  it('reuses cached prepared statements in turn.verify_authority across high-frequency calls without recompiling SQL', async (t) => {
    const env = makeTmpEnv('leaf-verify-auth-cache-');
    const db = openKernelDb(env.dbPath);
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const client = new KernelClient(env.sockPath);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-auth-cache', kind: 'worker', name: 'AuthCache', status: 'idle' },
      });
      const acq = await client.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-auth-cache',
        turnId: 't-auth-1',
      });
      assert.equal(acq.ok, true);

      // Warm up all 3 verify_authority SQL statements (attempt, contextGen, compactBoundary)
      const okFirst = await client.request<{ ok: boolean }>({
        op: 'turn.verify_authority',
        actorId: 'w-auth-cache',
        turnId: 't-auth-1',
        leaseEpoch: acq.leaseEpoch,
        expectedContextGeneration: 0,
        expectedCompactBoundary: 'cmp-missing',
      });
      assert.equal(okFirst.ok, false);

      const okLive = await client.request<{ ok: boolean; leaseExpiresAt: number }>({
        op: 'turn.verify_authority',
        actorId: 'w-auth-cache',
        turnId: 't-auth-1',
        leaseEpoch: acq.leaseEpoch,
        expectedContextGeneration: 0,
      });
      assert.equal(okLive.ok, true);
      assert.equal(okLive.leaseExpiresAt, acq.leaseExpiresAt, 'verification reports the original lease without renewing it');

      // Spy on db.raw.prepare and execute 50 more verify_authority calls across all 3 statements -> 0 SQL recompilations!
      const prepareSpy = t.mock.method(db.raw, 'prepare');
      for (let i = 0; i < 25; i++) {
        const resOk = await client.request<{ ok: boolean }>({
          op: 'turn.verify_authority',
          actorId: 'w-auth-cache',
          turnId: 't-auth-1',
          leaseEpoch: acq.leaseEpoch,
          expectedContextGeneration: 0,
        });
        assert.equal(resOk.ok, true);
        const resCompact = await client.request<{ ok: boolean; reason?: string }>({
          op: 'turn.verify_authority',
          actorId: 'w-auth-cache',
          turnId: 't-auth-1',
          leaseEpoch: acq.leaseEpoch,
          expectedContextGeneration: 0,
          expectedCompactBoundary: 'cmp-missing',
        });
        assert.equal(resCompact.ok, false);
        assert.equal(resCompact.reason, 'context_compacted_conflict');
      }
      assert.equal(prepareSpy.mock.callCount(), 0, 'turn.verify_authority must reuse WeakMap-cached prepared statements');

      await client.request({
        op: 'turn.release',
        actorId: 'w-auth-cache',
        turnId: 't-auth-1',
        leaseEpoch: acq.leaseEpoch,
      });
    } finally {
      await client.close().catch(() => {});
      await server.close();
      db.close();
    }
  });
});
