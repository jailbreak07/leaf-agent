import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { GatewayServer } from '../../gateway/src/index.ts';
import { FeedReadOnlyQueries, ReadOnlyStoreContext } from '../../store/src/index.ts';
import {
  type ActorRecord,
  DEFAULT_UNREFERENCED_BLOB_GRACE_MS,
  getMinRetainedSyncSeq,
  getTraceBlobPath,
  KernelClient,
  type KernelDb,
  KernelServer,
  openKernelDb,
  putTrace,
  RetentionGc,
  runCasGcAsync,
  startKernel,
} from '../src/index.ts';
import { IdleProjectSweeper } from '../src/scheduler/idle-sweep.ts';
import { TurnScheduler } from '../src/scheduler/turn-scheduler.ts';
import { GroupCommitQueue, SpendLedgerMap } from '../src/store/group-commit.ts';
import { makeTmpDir } from './helpers.ts';
import { waitFor } from './helpers/async.ts';

describe('Layer 1/2/4a: bounded RetentionGc & /api/sync resync fallback', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let db: KernelDb;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-retention-gc-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    db = openKernelDb(dbPath);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prunes sync_actions by age and max row cap in bounded batches and records min_retained_sync_seq watermark', async () => {
    const now = 2_000_000_000_000;
    const dayMs = 86_400_000;

    // Insert 10 old rows (10 days old) and 6 recent rows (1 hour old)
    for (let i = 1; i <= 10; i += 1) {
      db.appendSyncAction('actor', `old-${i}`, 'upsert', { i }, now - 10 * dayMs + i);
    }
    for (let i = 1; i <= 6; i += 1) {
      db.appendSyncAction('actor', `new-${i}`, 'upsert', { i }, now - 3_600_000 + i);
    }

    const gc = new RetentionGc(db, {
      syncActionsRetentionMs: 7 * dayMs,
      syncActionsMaxRows: 4,
      syncActionsBatchLimit: 6,
    });

    // Pass 1: bounded by batchLimit=6 -> prunes seq 1..6
    const p1 = gc.pruneSyncActionsInTx(now);
    assert.equal(p1.pruned, 6);
    assert.equal(p1.maxPrunedSeq, 6);
    assert.equal(p1.minRetainedSyncSeq, 7);
    assert.equal(getMinRetainedSyncSeq(db.raw), 7);

    // Pass 2: prunes seq 7..12 (remaining 4 old rows + 2 recent rows exceeding maxRows=4)
    const p2 = gc.pruneSyncActionsInTx(now);
    assert.equal(p2.pruned, 6);
    assert.equal(p2.maxPrunedSeq, 12);
    assert.equal(p2.minRetainedSyncSeq, 13);

    // Pass 3: only 4 recent rows remain (13..16) -> 0 pruned
    const p3 = gc.pruneSyncActionsInTx(now);
    assert.equal(p3.pruned, 0);
    const remaining = db.raw.prepare(`SELECT seq FROM sync_actions ORDER BY seq ASC`).all() as Array<{
      seq: number;
    }>;
    assert.deepEqual(
      remaining.map((r) => Number(r.seq)),
      [13, 14, 15, 16],
    );
  });

  it('returns HTTP 410 reset_required on /api/sync when client since < minRetainedSyncSeq - 1 (even if sync_actions becomes empty)', async () => {
    const now = Date.now();
    const dayMs = 86_400_000;

    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'root', 'idle', ?)`,
      )
      .run(now);

    for (let i = 1; i <= 8; i += 1) {
      db.appendSyncAction('actor', 'root', 'upsert', { i }, now - 10 * dayMs + i);
    }
    for (let i = 9; i <= 12; i += 1) {
      db.appendSyncAction('actor', 'root', 'upsert', { i }, now - 1000 + i);
    }

    const gc = new RetentionGc(db, {
      syncActionsRetentionMs: 7 * dayMs,
      syncActionsMaxRows: 100,
      syncActionsBatchLimit: 100,
    });
    const pruned = gc.pruneSyncActionsInTx(now);
    assert.equal(pruned.pruned, 8);
    assert.equal(pruned.minRetainedSyncSeq, 9);

    const kernel = new KernelServer(db, { socketPath, tracesDir });
    await kernel.start();
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      autoDiscoverPlugins: false,
      outbound: { pollMs: 60_000 },
    });

    try {
      const addr = await gw.start();

      // Client behind minRetainedSyncSeq - 1 (since=3 < 8) -> HTTP 410 reset_required
      const staleRes = await fetch(`${addr.url}/api/sync?since=3`);
      assert.equal(staleRes.status, 410);
      const staleBody = (await staleRes.json()) as {
        ok: boolean;
        code: string;
        minSeq: number;
        epoch: string;
      };
      assert.equal(staleBody.ok, false);
      assert.equal(staleBody.code, 'reset_required');
      assert.equal(staleBody.minSeq, 9);

      // Client right at maxPrunedSeq (since=8) -> HTTP 200 (receives 9..12, zero missed events)
      const okRes = await fetch(`${addr.url}/api/sync?since=8`);
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as { minSeq: number; actions: Array<{ seq: number }> };
      assert.equal(okBody.minSeq, 9);
      assert.equal(okBody.actions.length, 4);

      // Now prune all old rows by advancing clock +10d:
      // P1-1: RetentionGc ALWAYS retains at least the 1 newest row (seq=12), so minSeq=12.
      const prunedAll = gc.pruneSyncActionsInTx(now + 10 * dayMs);
      assert.equal(prunedAll.pruned, 3);
      assert.equal(prunedAll.minRetainedSyncSeq, 12);
      const countRow = db.raw.prepare(`SELECT COUNT(*) AS cnt FROM sync_actions`).get() as {
        cnt: number;
      };
      assert.equal(Number(countRow.cnt), 1);

      const staleAfterPrune = await fetch(`${addr.url}/api/sync?since=10`);
      assert.equal(staleAfterPrune.status, 410);
      const staleAfterBody = (await staleAfterPrune.json()) as { code: string; minSeq: number };
      assert.equal(staleAfterBody.code, 'reset_required');
      assert.equal(staleAfterBody.minSeq, 12);

      // Follow-up /api/bootstrap -> /api/sync?since=<bootstrap.seq> MUST return HTTP 200 (no 410 loop!)
      const bootRes = await fetch(`${addr.url}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      const bootBody = (await bootRes.json()) as { seq: number; minSeq: number; epoch: string };
      assert.ok(bootBody.seq >= bootBody.minSeq - 1);
      const recoveredRes = await fetch(
        `${addr.url}/api/sync?since=${bootBody.seq}&epoch=${encodeURIComponent(bootBody.epoch)}`,
      );
      assert.equal(recoveredRes.status, 200);

      // Even if sync_actions is externally emptied with watermark=13, bootstrap.seq >= minSeq - 1 prevents 410 loop!
      db.raw.prepare(`DELETE FROM sync_actions`).run();
      db.raw
        .prepare(`UPDATE kernel_meta SET val = '13' WHERE key = 'min_retained_sync_seq'`)
        .run();

      const emptyStaleRes = await fetch(`${addr.url}/api/sync?since=10`);
      assert.equal(emptyStaleRes.status, 410);
      const emptyStaleBody = (await emptyStaleRes.json()) as { code: string; minSeq: number };
      assert.equal(emptyStaleBody.code, 'reset_required');
      assert.equal(emptyStaleBody.minSeq, 13);

      const emptyBootRes = await fetch(`${addr.url}/api/bootstrap`);
      assert.equal(emptyBootRes.status, 200);
      const emptyBootBody = (await emptyBootRes.json()) as { seq: number; minSeq: number; epoch: string };
      assert.equal(emptyBootBody.minSeq, 13);
      assert.equal(emptyBootBody.seq, 12);
      const emptyFollowupRes = await fetch(
        `${addr.url}/api/sync?since=${emptyBootBody.seq}&epoch=${encodeURIComponent(emptyBootBody.epoch)}`,
      );
      assert.equal(emptyFollowupRes.status, 200);
    } finally {
      await gw.close();
      await kernel.close();
    }
  });

  it('keeps both sides of 15-day-old chat through a full GC cycle', async () => {
    const now = Date.now();
    const old = now - 15 * 86_400_000;
    db.raw.prepare("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root','root','Master','idle',?)").run(old);
    const post = db.raw.prepare(`INSERT INTO inbox
      (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, console_seen_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const question = post.run('root', 'user', 'user_message', '{"text":"question"}', old, old, null, old);
    post.run('user', 'root', 'message', '{"text":"answer"}', old, old, old, old);
    post.run('root', 'worker', 'message', '{"text":"internal"}', old, old, null, old);
    const persist = db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
      VALUES (?, 'root', 'user', 'user', ?, ?, ?)`);
    // Runner stores both human and internal deliveries with the same role and kind.
    persist.run('copy', 'question', old, JSON.stringify({ senderId: 'user', inboxKind: 'user_message', inboxSeq: Number(question.lastInsertRowid) }));
    persist.run('missing', 'older question', old - 1, JSON.stringify({ senderId: 'im:owner', inboxKind: 'user_message', inboxSeq: 999 }));
    persist.run('private', 'internal', old, JSON.stringify({ senderId: 'worker', inboxKind: 'message', inboxSeq: 3 }));

    const queue = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    try {
      const result = await new RetentionGc(db).runCycle(fn => queue.enqueue((_db, tx) => fn(tx)), now);
      assert.equal(result.consumedInboxPruned, 1);
      assert.equal(db.raw.prepare("SELECT 1 FROM inbox WHERE sender_id = 'worker'").get(), undefined);
    } finally {
      await queue.close();
    }
    const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const feed = new FeedReadOnlyQueries(ctx);
      assert.deepEqual(feed.readUnifiedRecentFeed(20, 'root').map(item => [item.kind, item.text]), [
        ['user', 'older question'], ['user', 'question'], ['report', 'answer'],
      ]);
      const answerRow = db.raw.prepare("SELECT console_seen_at FROM inbox WHERE sender_id = 'root'").get() as { console_seen_at: number | null };
      assert.equal(answerRow.console_seen_at, old);
    } finally {
      ctx.close();
    }
  });

  it('P0-3: preserves issue_say/issue.approved/issue.rejected rows and Console-unseen user replies while pruning normal drained inbox rows', () => {
    const now = 2_000_000_000_000;
    const dayMs = 86_400_000;
    const oldTs = now - 30 * dayMs;
    const ins = db.raw.prepare(`
      INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, console_seen_at, created_at)
      VALUES (?, ?, ?, ?, '{"text":"msg"}', ?, ?, ?, ?)
    `);

    // Chat survives even after delivery and Console reads.
    ins.run('root', 'user', 'user_message', null, oldTs, oldTs, null, oldTs);
    ins.run('user', 'root', 'reply', null, oldTs, oldTs, oldTs, oldTs);

    // Protected old drained rows -> MUST NEVER be deleted!
    ins.run('root', 'user', 'issue_say', 'I42', oldTs, oldTs, null, oldTs);
    ins.run('root', 'user', 'issue.approved', 'I42', oldTs, oldTs, null, oldTs);
    ins.run('root', 'user', 'issue.rejected', 'I42', oldTs, oldTs, null, oldTs);
    ins.run('user', 'root', 'reply', null, oldTs, oldTs, null, oldTs); // console_seen_at IS NULL -> MUST survive!

    // Also test actor-scoped drained inbox deletion on worker reap
    db.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('w-old-reap', 'worker', 'w-old-reap', 'closed', ?)`)
      .run(oldTs);
    ins.run('w-old-reap', 'owner', 'user_message', null, oldTs, oldTs, null, oldTs);
    ins.run('w-old-reap', 'user', 'issue_say', 'I99', oldTs, oldTs, null, oldTs);
    ins.run('w-old-reap', 'root', 'message', null, oldTs, oldTs, null, oldTs);

    const gc = new RetentionGc(db, {
      consumedInboxRetentionMs: 14 * dayMs,
      consumedInboxBatchLimit: 100,
      terminalWorkerTtlMs: 7 * dayMs,
    });

    const inboxRes = gc.pruneConsumedInboxInTx(now);
    assert.equal(inboxRes.pruned, 1, 'Only the internal worker message should be pruned');

    // Re-add one drained non-issue row for w-old-reap to verify stmtDeleteActorDrainedInbox preserves issue_say
    ins.run('w-old-reap', 'root', 'message', null, now - 1000, now - 1000, null, now - 1000);
    const reapRes = gc.reapIdleWorkersInTx(now);
    assert.deepEqual(reapRes.deletedWorkerIds, ['w-old-reap']);

    const remainingKinds = (
      db.raw
        .prepare(`SELECT target_actor_id, kind, console_seen_at FROM inbox ORDER BY seq ASC`)
        .all() as Array<{ target_actor_id: string; kind: string; console_seen_at: number | null }>
    ).map((r) => `${r.target_actor_id}:${r.kind}:${r.console_seen_at === null ? 'unseen' : 'seen'}`);

    assert.deepEqual(remainingKinds, [
      'root:user_message:unseen',
      'user:reply:seen',
      'root:issue_say:unseen',
      'root:issue.approved:unseen',
      'root:issue.rejected:unseen',
      'user:reply:unseen',
      'w-old-reap:user_message:unseen',
      'w-old-reap:issue_say:unseen',
    ]);
  });

  it('P2-1: getSyncMinSeq lazily re-prepares minRetainedSeq after kernel_meta is created post-boot', async () => {
    const { GatewayRoStore } = await import('../../gateway/src/ro-store.ts');
    const { getSyncMinSeq } = await import('../../gateway/src/routes/sync-vnext-compat.ts');

    // Simulate a legacy DB that lacks kernel_meta at Gateway boot
    db.raw.exec(`DROP TABLE IF EXISTS kernel_meta;`);
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    try {
      assert.equal(getSyncMinSeq(roStore), 0);

      // Now kernel runs RetentionGc, creating kernel_meta and recording watermark
      db.raw.exec(`
        CREATE TABLE IF NOT EXISTS kernel_meta (
          key TEXT PRIMARY KEY,
          val TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;
      `);
      db.raw
        .prepare(`INSERT INTO kernel_meta (key, val, updated_at) VALUES ('min_retained_sync_seq', '42', ?)`)
        .run(Date.now());

      assert.equal(getSyncMinSeq(roStore), 42);
    } finally {
      roStore.close();
    }
  });

  it('prunes ONLY old consumed inbox rows in bounded batches and NEVER deletes unconsumed rows', () => {
    const now = 2_000_000_000_000;
    const dayMs = 86_400_000;
    const ins = db.raw.prepare(`
      INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
      VALUES (?, 'worker', 'message', '{"text":"hi"}', ?, ?, ?)
    `);

    // 7 old consumed rows (20 days old)
    for (let i = 0; i < 7; i += 1) {
      ins.run('root', now - 20 * dayMs, now - 20 * dayMs + i, now - 20 * dayMs);
    }
    // 2 recent consumed rows (2 days old)
    for (let i = 0; i < 2; i += 1) {
      ins.run('root', now - 2 * dayMs, now - 2 * dayMs + i, now - 2 * dayMs);
    }
    // 3 very old UNCONSUMED rows (60 days old, drained_at IS NULL) -> MUST NEVER BE DELETED!
    for (let i = 0; i < 3; i += 1) {
      ins.run('root', now - 60 * dayMs, null, now - 60 * dayMs);
    }

    const gc = new RetentionGc(db, {
      consumedInboxRetentionMs: 14 * dayMs,
      consumedInboxBatchLimit: 5,
    });

    const r1 = gc.pruneConsumedInboxInTx(now);
    assert.equal(r1.pruned, 5);
    const r2 = gc.pruneConsumedInboxInTx(now);
    assert.equal(r2.pruned, 2);
    const r3 = gc.pruneConsumedInboxInTx(now);
    assert.equal(r3.pruned, 0);

    const unconsumed = db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE drained_at IS NULL`)
      .get() as { cnt: number };
    const recentConsumed = db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE drained_at IS NOT NULL`)
      .get() as { cnt: number };
    assert.equal(Number(unconsumed.cnt), 3, 'All unconsumed inbox rows must be preserved');
    assert.equal(Number(recentConsumed.cnt), 2, 'Recent consumed inbox rows must be preserved');
  });

  it('reaps 1-turn idle workers and old terminal workers safely while protecting root/projects/active/multi-turn workers', async () => {
    const now = 2_000_000_000_000;
    const hourMs = 3_600_000;
    const dayMs = 86_400_000;

    const insActor = db.raw.prepare(`
      INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insMsg = db.raw.prepare(`
      INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at)
      VALUES (?, ?, ?, 'assistant', 'say', 'done', ?)
    `);

    // Protected actors
    insActor.run('root', 'root', 'root', null, null, 'idle', now - 30 * dayMs);
    insActor.run('proj-1', 'worker', 'proj-1', 'root', 'proj-1', 'idle', now - 30 * dayMs);
    insActor.run('w-running', 'worker', 'w-running', 'proj-1', 'proj-1', 'running', now - 30 * dayMs);
    insActor.run('w-held', 'worker', 'w-held', 'proj-1', 'proj-1', 'held', now - 2 * hourMs);
    insActor.run('w-recent-idle', 'worker', 'w-recent-idle', 'proj-1', 'proj-1', 'idle', now - 2 * hourMs);

    // Protected 1-turn idle worker with open issue
    insActor.run('w-has-issue', 'worker', 'w-has-issue', 'proj-1', 'proj-1', 'idle', now - 48 * hourMs);
    db.raw
      .prepare(
        `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
         VALUES ('I1', 1, 'Open work', 'todo', 1, 'w-has-issue', ?, ?)`,
      )
      .run(now - 48 * hourMs, now - 48 * hourMs);

    // Protected 1-turn idle worker with undrained inbox
    insActor.run('w-has-inbox', 'worker', 'w-has-inbox', 'proj-1', 'proj-1', 'idle', now - 48 * hourMs);
    db.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
         VALUES ('w-has-inbox', 'proj-1', 'message', '{"text":"pending"}', ?, NULL, ?)`,
      )
      .run(now - 48 * hourMs, now - 48 * hourMs);

    // Protected 1-turn idle worker with active wait
    insActor.run('w-has-wait', 'worker', 'w-has-wait', 'proj-1', 'proj-1', 'idle', now - 48 * hourMs);
    db.raw
      .prepare(
        `INSERT INTO actor_waits (id, actor_id, wait_kind, until_at, status, created_at)
         VALUES ('wait-1', 'w-has-wait', 'until', ?, 'waiting', ?)`,
      )
      .run(now + hourMs, now - 48 * hourMs);

    // Protected multi-turn idle worker (2 distinct turns)
    insActor.run('w-multi-turn', 'worker', 'w-multi-turn', 'proj-1', 'proj-1', 'idle', now - 48 * hourMs);
    insMsg.run('m1', 'w-multi-turn', 't1', now - 50 * hourMs);
    insMsg.run('m2', 'w-multi-turn', 't2', now - 48 * hourMs);

    // Protected active-turn worker (simulated via activeTurn callback)
    insActor.run('w-active-turn', 'worker', 'w-active-turn', 'proj-1', 'proj-1', 'idle', now - 48 * hourMs);

    // Eligible 1-turn idle worker -> should be closed
    insActor.run('w-oneshot-idle', 'worker', 'w-oneshot-idle', 'proj-1', 'proj-1', 'idle', now - 48 * hourMs);
    insMsg.run('m3', 'w-oneshot-idle', 't1', now - 48 * hourMs);

    // Eligible old terminal workers -> should be deleted
    insActor.run('w-old-exited', 'worker', 'w-old-exited', 'proj-1', 'proj-1', 'exited', now - 10 * dayMs);
    insActor.run('w-old-closed', 'worker', 'w-old-closed', 'proj-1', 'proj-1', 'closed', now - 10 * dayMs);

    // Recent terminal worker (1 day old < 7d TTL) -> must stay
    insActor.run('w-fresh-closed', 'worker', 'w-fresh-closed', 'proj-1', 'proj-1', 'closed', now - 1 * dayMs);

    const gc = new RetentionGc(db, {
      idleWorkerTtlMs: 24 * hourMs,
      worktreelessIdleWorkerTtlMs: 72 * hourMs,
      unboundMultiTurnWorkerTtlMs: 72 * hourMs,
      terminalWorkerTtlMs: 7 * dayMs,
      intervalMs: 1_000,
    });

    const res = gc.reapIdleWorkersInTx(now, (id) => id === 'w-active-turn');
    assert.deepEqual(res.closedWorkerIds, ['w-oneshot-idle']);
    assert.deepEqual(res.deletedWorkerIds.sort(), ['w-old-closed', 'w-old-exited']);

    const getStatus = (id: string) =>
      (db.raw.prepare(`SELECT status FROM actors WHERE id = ?`).get(id) as { status: string } | undefined)
        ?.status;

    assert.equal(getStatus('w-oneshot-idle'), 'closed');
    assert.equal(getStatus('w-old-exited'), undefined);
    assert.equal(getStatus('w-old-closed'), undefined);

    // All protected actors untouched
    assert.equal(getStatus('root'), 'idle');
    assert.equal(getStatus('proj-1'), 'idle');
    assert.equal(getStatus('w-running'), 'running');
    assert.equal(getStatus('w-held'), 'held');
    assert.equal(getStatus('w-recent-idle'), 'idle');
    assert.equal(getStatus('w-has-issue'), 'idle');
    assert.equal(getStatus('w-has-inbox'), 'idle');
    assert.equal(getStatus('w-has-wait'), 'idle');
    assert.equal(getStatus('w-multi-turn'), 'idle');
    assert.equal(getStatus('w-active-turn'), 'idle');
    assert.equal(getStatus('w-fresh-closed'), 'closed');
  });

  it('wires RetentionGc into IdleProjectSweeper via GroupCommitQueue on periodic interval', async () => {
    const now = 2_000_000_000_000;
    const dayMs = 86_400_000;
    db.appendSyncAction('actor', 'old-1', 'upsert', {}, now - 10 * dayMs);
    db.appendSyncAction('actor', 'new-1', 'upsert', {}, now - 1_000);
    db.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
         VALUES ('root', 'worker', 'message', '{}', ?, ?, ?)`,
      )
      .run(now - 20 * dayMs, now - 20 * dayMs, now - 20 * dayMs);

    const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    const scheduler = new TurnScheduler(db, new SpendLedgerMap());
    const sweeper = new IdleProjectSweeper(
      db,
      scheduler,
      {
        enqueueWrite: (fn) => gq.enqueue((_db, tx) => fn(tx)),
        postInboxInTx: () => ({ inboxSeq: 1, syncSeq: 1 }),
      },
      0,
      {
        syncActionsRetentionMs: 7 * dayMs,
        consumedInboxRetentionMs: 14 * dayMs,
        intervalMs: 60_000,
      },
    );

    try {
      await sweeper.sweepIdleProjects(now);
      const m1 = sweeper.getMetrics();
      assert.equal(m1.totalRetentionGcRuns, 1);
      assert.equal(m1.totalSyncActionsPruned, 1);
      assert.equal(m1.totalConsumedInboxPruned, 1);

      // Calling again within intervalMs skips GC
      await sweeper.sweepIdleProjects(now + 10_000);
      assert.equal(sweeper.getMetrics().totalRetentionGcRuns, 1);

      // Calling after intervalMs runs GC again
      await sweeper.sweepIdleProjects(now + 61_000);
      assert.equal(sweeper.getMetrics().totalRetentionGcRuns, 2);
    } finally {
      sweeper.close();
      await gq.close();
    }
  });

  it('Fix 2: creates/backfills idx_sync_actions_ts and uses it in EXPLAIN QUERY PLAN (no full table scan)', () => {
    const hasIdx = (d: KernelDb) =>
      Boolean(
        d.raw
          .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sync_actions_ts'`)
          .get(),
      );
    assert.equal(hasIdx(db), true, 'fresh DB must include idx_sync_actions_ts');

    // Simulate pre-existing DB without idx_sync_actions_ts, then reopen idempotently
    db.raw.exec('DROP INDEX idx_sync_actions_ts;');
    assert.equal(hasIdx(db), false);
    db.close();
    db = openKernelDb(dbPath);
    assert.equal(hasIdx(db), true, 'reopening existing DB must backfill idx_sync_actions_ts');

    const now = 2_000_000_000_000;
    db.inTransaction(() => {
      const ins = db.raw.prepare(
        `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'actor', ?, 'upsert', '{}')`,
      );
      for (let i = 1; i <= 500; i += 1) {
        ins.run(now - (500 - i) * 1_000, `a-${i}`);
      }
    });

    const checkPlan = (phase: string) => {
      const rows = db.raw
        .prepare(`EXPLAIN QUERY PLAN SELECT MIN(seq + 0) AS min_seq FROM sync_actions WHERE ts >= ?`)
        .all(now - 60_000) as Array<{ detail: string }>;
      const plan = rows.map((r) => r.detail).join('\n');
      assert.match(
        plan,
        /USING (COVERING )?INDEX idx_sync_actions_ts/,
        `[${phase}] expected idx_sync_actions_ts in query plan, got:\n${plan}`,
      );
      assert.doesNotMatch(
        plan,
        /\bSCAN sync_actions\b/,
        `[${phase}] must not full-table-scan sync_actions, got:\n${plan}`,
      );
    };

    checkPlan('pre-ANALYZE');
    db.raw.exec('ANALYZE;');
    checkPlan('post-ANALYZE');
  });

  it('Fix 2: drains high sync_actions backlog across chunked transactions in a single runCycle (>50k/hr throughput) with monotonic min_retained_sync_seq', async () => {
    const now = 2_000_000_000_000;
    const dayMs = 86_400_000;
    const expiredCount = 12_000;
    const recentCount = 50;

    db.inTransaction(() => {
      const ins = db.raw.prepare(
        `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'actor', ?, 'upsert', '{}')`,
      );
      for (let i = 1; i <= expiredCount; i += 1) {
        ins.run(now - 10 * dayMs + i, `old-${i}`);
      }
      for (let i = 1; i <= recentCount; i += 1) {
        ins.run(now - 60_000 + i, `new-${i}`);
      }
    });

    const gc = new RetentionGc(db, {
      syncActionsRetentionMs: 7 * dayMs,
      syncActionsMaxRows: 50_000,
    });
    assert.ok(
      gc.opts.syncActionsBatchLimit * gc.opts.syncActionsMaxBatchesPerCycle * (3_600_000 / gc.opts.intervalMs) >= 50_000,
      'default hourly sync_actions prune capacity must exceed 50k rows/hour',
    );

    const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    let writeChunks = 0;
    try {
      const res = await gc.runCycle(
        (fn) => {
          writeChunks += 1;
          return gq.enqueue((_db, tx) => fn(tx));
        },
        now,
      );
      assert.equal(res.syncActionsPruned, expiredCount, 'single runCycle must drain full 12k expired backlog');
      assert.equal(res.minRetainedSyncSeq, expiredCount + 1);
      assert.equal(getMinRetainedSyncSeq(db.raw), expiredCount + 1);
      // 12,000 rows / 2,000 batch limit = 6 full chunks + 1 empty check chunk + 2 (inbox + worker) = 9 chunks
      assert.ok(writeChunks >= 6, `expected chunked write transactions, got ${writeChunks}`);

      const rem = db.raw.prepare(`SELECT COUNT(*) AS cnt, MIN(seq) AS min_seq FROM sync_actions`).get() as {
        cnt: number;
        min_seq: number;
      };
      assert.equal(Number(rem.cnt), recentCount);
      assert.equal(Number(rem.min_seq), expiredCount + 1);
    } finally {
      await gq.close();
    }
  });
});

describe('F9: Kernel CAS GC wiring, actors metadata, retired actor.move', () => {
  it('1. wires periodic runCasGcAsync into KernelServer lifecycle and stops cleanly on close', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sock = path.join(dir, 'kernel.sock');
    const logs: string[] = [];
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sock,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 40,
      logStream: { write: (chunk: string) => logs.push(chunk) },
    });

    try {
      const now = Date.now();
      // Expired unreferenced blob -> must be swept (backdate mtime past online grace period)
      const expired = putTrace(db, tracesDir, 'trace-expired', 'expired payload content', {
        expiresAt: now - 10_000,
        pinned: false,
        now: now - 20_000,
      });
      const pastGraceSec = (now - (DEFAULT_UNREFERENCED_BLOB_GRACE_MS + 60_000)) / 1000;
      fs.utimesSync(expired.blobPath, pastGraceSec, pastGraceSec);
      // Active referenced blob (even if expired) -> must be preserved
      const referenced = putTrace(db, tracesDir, 'trace-referenced', 'referenced payload content', {
        expiresAt: now - 10_000,
        pinned: false,
        now: now - 20_000,
      });
      db.raw
        .prepare(
          `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 10, ?, ?, ?)`,
        )
        .run('a1', 'entry-ref', 'tool', 1, referenced.id, now, now);

      // Fresh non-expired blob -> must be preserved
      const fresh = putTrace(db, tracesDir, 'trace-fresh', 'fresh payload content', {
        expiresAt: now + 60_000,
        pinned: false,
        now,
      });

      assert.ok(fs.existsSync(getTraceBlobPath(tracesDir, expired.sha256)));
      assert.ok(fs.existsSync(getTraceBlobPath(tracesDir, referenced.sha256)));
      assert.ok(fs.existsSync(getTraceBlobPath(tracesDir, fresh.sha256)));

      await server.start();

      // Wait for periodic CAS GC to sweep the expired unreferenced blob and record the run
      await waitFor(
        () => !fs.existsSync(getTraceBlobPath(tracesDir, expired.sha256)) && server.getMetrics().casGc.runs >= 1,
        8000,
      );

      // Referenced and fresh blobs must remain untouched
      assert.ok(fs.existsSync(getTraceBlobPath(tracesDir, referenced.sha256)));
      assert.ok(fs.existsSync(getTraceBlobPath(tracesDir, fresh.sha256)));
      const expiredRow = db.raw
        .prepare('SELECT id FROM trace_index WHERE id = ?')
        .get(expired.id);
      assert.equal(expiredRow, undefined);

      const runsBeforeClose = server.getMetrics().casGc.runs;
      assert.ok(runsBeforeClose >= 1, `expected >= 1 CAS GC run, got ${runsBeforeClose}`);

      await server.close();

      // After close, timer must be stopped and no more runs should occur
      const expiredAfterClose = putTrace(
        db,
        tracesDir,
        'trace-after-close',
        'after close payload',
        { expiresAt: now - 10_000, pinned: false, now: now - 20_000 },
      );
      const runsRightAfterClose = server.getMetrics().casGc.runs;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(server.getMetrics().casGc.runs, runsRightAfterClose);
      assert.ok(fs.existsSync(getTraceBlobPath(tracesDir, expiredAfterClose.sha256)));
    } finally {
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('1b. logs CAS GC errors safely without crashing KernelServer', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const badTracesPath = path.join(dir, 'not-a-directory');
    fs.writeFileSync(badTracesPath, 'regular file causes ENOTDIR');
    const sock = path.join(dir, 'kernel.sock');
    const logs: string[] = [];
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sock,
      tracesDir: badTracesPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 30,
      logStream: { write: (chunk: string) => logs.push(chunk) },
    });
    const client = new KernelClient(sock);

    try {
      await server.start();
      await client.connect();
      await waitFor(() => server.getMetrics().casGc.errors >= 1, 8000);
      assert.ok(logs.some((line) => line.includes('"event":"kernel.cas_gc.error"')));
      // Kernel remains healthy and responsive after GC error
      const ping = await client.request<{ ts: number; seq: number }>({ op: 'ping' });
      assert.ok(ping.ts > 0);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. actor.move is retired under S5 with RETIRED_OP and leaves actor hierarchy unchanged', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sock = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    const client = new KernelClient(sock);

    await server.start();
    await client.connect();
    try {
      for (const actor of [
        { id: 'root', kind: 'root' as const, name: 'root' },
        { id: 'w-parent', kind: 'worker' as const, name: 'w-parent', parentId: 'root' },
        { id: 'w-child', kind: 'worker' as const, name: 'w-child', parentId: 'w-parent' },
      ]) {
        await client.request({ op: 'actor.upsert', actor });
      }

      // Retired op rejects with RETIRED_OP for both valid and invalid targets
      await assert.rejects(
        () =>
          client.request({
            op: 'actor.move',
            actorId: 'w-child',
            targetParentId: 'root',
          }),
        (err: Error & { code?: string }) => err.code === 'RETIRED_OP',
      );

      await assert.rejects(
        () =>
          client.request({
            op: 'actor.move',
            actorId: 'w-parent',
            targetParentId: 'w-parent',
          }),
        (err: Error & { code?: string }) => err.code === 'RETIRED_OP',
      );

      await assert.rejects(
        () =>
          client.request({
            op: 'actor.move',
            actorId: 'no-such-actor',
            targetParentId: 'root',
          }),
        (err: Error & { code?: string }) => err.code === 'RETIRED_OP',
      );

      // Ensure retired moves did not mutate hierarchy
      const unchangedParent = await client.request<ActorRecord | null>({
        op: 'actor.get',
        actorId: 'w-parent',
      });
      const unchangedChild = await client.request<ActorRecord | null>({
        op: 'actor.get',
        actorId: 'w-child',
      });
      assert.equal(unchangedParent?.parentId, 'root');
      assert.equal(unchangedChild?.parentId, 'w-parent');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('R2-K: Kernel P0 CAS GC grace/async + P1 actor/inbox fixes', () => {
  it('1. preserves unreferenced .zst blobs newer than unreferencedBlobGraceMs and sweeps older ones in runCasGcAsync', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const tracesDir = path.join(dir, 'traces');

    try {
      const now = Date.now();
      const graceMs = 30 * 60_000;

      // Write two unreferenced .zst blobs (not in trace_index at all, simulating in-flight runner writes)
      const freshSha = 'a'.repeat(64);
      const oldSha = 'b'.repeat(64);
      const freshPath = getTraceBlobPath(tracesDir, freshSha);
      const oldPath = getTraceBlobPath(tracesDir, oldSha);
      fs.mkdirSync(path.dirname(freshPath), { recursive: true });
      fs.mkdirSync(path.dirname(oldPath), { recursive: true });
      fs.writeFileSync(freshPath, Buffer.from('in-flight-fresh-blob'));
      fs.writeFileSync(oldPath, Buffer.from('stale-orphan-blob'));

      // Fresh blob is 5 minutes old (< 30 min grace); old blob is 45 minutes old (> 30 min grace)
      const freshTimeSec = (now - 5 * 60_000) / 1000;
      const oldTimeSec = (now - 45 * 60_000) / 1000;
      fs.utimesSync(freshPath, freshTimeSec, freshTimeSec);
      fs.utimesSync(oldPath, oldTimeSec, oldTimeSec);

      const asyncStats = await runCasGcAsync(db, tracesDir, {
        now,
        unreferencedBlobGraceMs: graceMs,
      });
      assert.equal(fs.existsSync(freshPath), true, 'runCasGcAsync must preserve fresh unreferenced .zst');
      assert.equal(fs.existsSync(oldPath), false, 'runCasGcAsync must sweep old unreferenced .zst');
      assert.equal(asyncStats.keptBlobFiles, 1);
      assert.equal(asyncStats.sweptBlobFiles, 1);

      // Default grace period (30 min) must also preserve fresh unreferenced .zst when option is omitted
      const defaultStats = await runCasGcAsync(db, tracesDir, { now });
      assert.equal(fs.existsSync(freshPath), true, 'default grace period must preserve 5m-old unreferenced .zst');
      assert.equal(defaultStats.keptBlobFiles, 1);
      assert.equal(defaultStats.sweptBlobFiles, 0);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. actor.move is retired under S5 with RETIRED_OP for both root and worker actors', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    const client = new KernelClient(sock);

    await server.start();
    await client.connect();
    try {
      for (const actor of [
        { id: 'agent1', kind: 'root' as const, name: 'root' },
        { id: 'w-parent', kind: 'worker' as const, name: 'w-parent', parentId: 'agent1' },
        { id: 'w-child', kind: 'worker' as const, name: 'w-child', parentId: 'w-parent' },
      ]) {
        await client.request({ op: 'actor.upsert', actor });
      }

      await assert.rejects(
        () =>
          client.request({
            op: 'actor.move',
            actorId: 'agent1',
            targetParentId: 'w-parent',
          }),
        (err: Error & { code?: string }) => err.code === 'RETIRED_OP',
      );

      await assert.rejects(
        () =>
          client.request({
            op: 'actor.move',
            actorId: 'w-child',
            targetParentId: 'agent1',
          }),
        (err: Error & { code?: string }) => err.code === 'RETIRED_OP',
      );

      const wParent = await client.request<ActorRecord | null>({ op: 'actor.get', actorId: 'w-parent' });
      const wChild = await client.request<ActorRecord | null>({ op: 'actor.get', actorId: 'w-child' });
      assert.equal(wParent?.parentId, 'agent1');
      assert.equal(wChild?.parentId, 'w-parent');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. actor.patch updates only specified fields without clobbering concurrent status/parent_id/budget_cents and rejects unknown actor', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    const client = new KernelClient(sock);

    await server.start();
    await client.connect();
    try {
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'root',
          kind: 'root',
          name: 'root',
        },
      });
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'proj-1',
          kind: 'worker',
          name: 'Original Name',
          parentId: 'root',
          projectId: 'proj-1',
          status: 'running',
          model: 'model-a',
          workDir: '/tmp/orig',
          budgetCents: 500,
          description: 'Original desc',
          statusLine: 'Working',
        },
      });

      // Patch ONLY description and statusLine -> status, parentId, projectId, budgetCents, model, name, workDir remain untouched
      const patchRes = await client.request<{ id: string; seq: number }>({
        op: 'actor.patch',
        actorId: 'proj-1',
        patch: {
          description: 'Patched desc',
          statusLine: 'Patched status',
        },
      });
      assert.equal(patchRes.id, 'proj-1');
      assert.ok(patchRes.seq > 0);

      const afterPatch = await client.request<ActorRecord | null>({ op: 'actor.get', actorId: 'proj-1' });
      assert.ok(afterPatch);
      assert.equal(afterPatch.description, 'Patched desc');
      assert.equal(afterPatch.statusLine, 'Patched status');
      assert.equal(afterPatch.name, 'Original Name');
      assert.equal(afterPatch.status, 'running');
      assert.equal(afterPatch.parentId, 'root');
      assert.equal(afterPatch.projectId, 'proj-1');
      assert.equal(afterPatch.budgetCents, 500);
      assert.equal(afterPatch.model, 'model-a');
      assert.equal(afterPatch.workDir, '/tmp/orig');

      // Patch budgetCents and status explicitly
      await client.request({
        op: 'actor.patch',
        actorId: 'proj-1',
        patch: {
          budgetCents: 1200,
          status: 'held',
        },
      });
      const afterSecondPatch = await client.request<ActorRecord | null>({ op: 'actor.get', actorId: 'proj-1' });
      assert.equal(afterSecondPatch?.budgetCents, 1200);
      assert.equal(afterSecondPatch?.status, 'held');
      assert.equal(afterSecondPatch?.description, 'Patched desc');

      // Unknown actor returns ACTOR_NOT_FOUND
      await assert.rejects(
        () =>
          client.request({
            op: 'actor.patch',
            actorId: 'missing-actor',
            patch: { name: 'nope' },
          }),
        (err: Error & { code?: string }) => err.code === 'ACTOR_NOT_FOUND',
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('5. inbox.drain with ownerActorId drains only target/sender rows belonging to ownerActorId and skips other actors rows', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    const client = new KernelClient(sock);

    await server.start();
    await client.connect();
    try {
      for (const actor of [
        { id: 'actor-a', kind: 'worker' as const, name: 'actor-a' },
        { id: 'actor-b', kind: 'worker' as const, name: 'actor-b' },
        { id: 'actor-c', kind: 'worker' as const, name: 'actor-c' },
      ]) {
        await client.request({ op: 'actor.upsert', actor });
      }

      // Row 1: target = actor-a, sender = actor-b (owned by actor-a as target)
      const msg1 = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'actor-a', senderId: 'actor-b', kind: 'message', payload: { text: 'for A' } },
      });
      // Row 2: target = actor-b, sender = actor-a, undelivered future timer (cancellable by sender actor-a under NB1)
      const msg2 = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-b',
          senderId: 'actor-a',
          kind: 'message',
          deliverAt: Date.now() + 60_000,
          payload: { text: 'future from A' },
        },
      });
      // Row 2b: target = actor-b, sender = actor-a, already delivered (must NOT be drained by sender actor-a under NB1)
      const msg2Delivered = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'actor-b', senderId: 'actor-a', kind: 'message', payload: { text: 'delivered from A' } },
      });
      // Row 3: target = actor-b, sender = actor-c (NOT owned by actor-a!)
      const msg3 = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'actor-b', senderId: 'actor-c', kind: 'message', payload: { text: 'B and C only' } },
      });

      const drainRes = await client.request<{ drained: number }>({
        op: 'inbox.drain',
        seqs: [msg1.inboxSeq, msg2.inboxSeq, msg2Delivered.inboxSeq, msg3.inboxSeq],
        ownerActorId: 'actor-a',
      });
      assert.equal(drainRes.drained, 2, 'must only drain target=actor-a row and sender=actor-a future timer');

      const row1 = db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(msg1.inboxSeq) as { drained_at: number | null };
      const row2 = db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(msg2.inboxSeq) as { drained_at: number | null };
      const row2Delivered = db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(msg2Delivered.inboxSeq) as { drained_at: number | null };
      const row3 = db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(msg3.inboxSeq) as { drained_at: number | null };
      assert.notEqual(row1.drained_at, null, 'target=actor-a row must be drained');
      assert.notEqual(row2.drained_at, null, 'sender=actor-a future timer must be drained');
      assert.equal(row2Delivered.drained_at, null, 'sender=actor-a already-delivered row in actor-b inbox must NOT be drained');
      assert.equal(row3.drained_at, null, 'other actors row must NOT be drained');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Lens B Kernel regressions: P0-3 (to=parent) & P1-6 (LEAF_TOOL_RETENTION_DAYS)', () => {
  it('P0-3: resolves inbox.post and outboundInbox target "parent" (case-insensitive) to sender parent_id and rejects when sender has no parent', async () => {
    const dir = makeTmpDir('leaf-lensb-parent-');
    const dbPath = path.join(dir, 'state.db');
    const sock = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();

    const client = new KernelClient(sock);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-root',
          kind: 'root',
          name: 'Master',
          parentId: null,
          status: 'idle',
        },
      });
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-parent',
          kind: 'worker',
          name: 'ParentWorker',
          parentId: 'agent-root',
          status: 'idle',
        },
      });
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-worker',
          kind: 'worker',
          name: 'WorkerA',
          parentId: 'agent-parent',
          status: 'idle',
        },
      });

      // 1. Direct inbox.post with targetActorId = 'parent'
      const res1 = await client.request<{ inboxSeq: number; targetActorId: string }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'parent',
          senderId: 'agent-worker',
          kind: 'message',
          payload: { text: 'worker status update' },
        },
      });
      assert.equal(res1.targetActorId, 'agent-parent');

      const row1 = db.raw
        .prepare('SELECT target_actor_id, sender_id FROM inbox WHERE seq = ?')
        .get(res1.inboxSeq) as { target_actor_id: string; sender_id: string };
      assert.equal(row1.target_actor_id, 'agent-parent');
      assert.equal(row1.sender_id, 'agent-worker');

      // 2. Case-insensitive 'PARENT'
      const res2 = await client.request<{ inboxSeq: number; targetActorId: string }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'PARENT',
          senderId: 'agent-parent',
          kind: 'message',
          payload: { text: 'escalate to root' },
        },
      });
      assert.equal(res2.targetActorId, 'agent-root');

      // 3. boundary.commit outboundInbox targeting 'parent'
      const acq = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'agent-worker',
        turnId: 'turn-parent-1',
      });
      assert.equal(acq.ok, true);

      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent-worker',
          turnId: 'turn-parent-1',
          leaseEpoch: acq.leaseEpoch,
          outboundInbox: [
            {
              targetActorId: 'parent',
              senderId: 'agent-worker',
              kind: 'message',
              payload: { text: 'final report to parent' },
            },
          ],
        },
      });

      const parentRows = db.raw
        .prepare('SELECT sender_id, payload FROM inbox WHERE target_actor_id = ? ORDER BY seq ASC')
        .all('agent-parent') as Array<{ sender_id: string; payload: string }>;
      assert.equal(parentRows.length, 2);
      assert.ok(parentRows[1].payload.includes('final report to parent'));

      // 4. Rejects cleanly when sender has no parent_id (root actor)
      await assert.rejects(
        () =>
          client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'parent',
              senderId: 'agent-root',
              kind: 'message',
              payload: { text: 'no parent' },
            },
          }),
        /has no parent_id/,
      );

      // 5. Rejects cleanly when sender alias 'root' resolves to root actor with no parent_id
      await assert.rejects(
        () =>
          client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'parent',
              senderId: 'root',
              kind: 'message',
              payload: { text: 'root has no parent' },
            },
          }),
        /has no parent_id/,
      );

      // 6. Rejects cleanly when sender does not exist
      await assert.rejects(
        () =>
          client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'parent',
              senderId: 'nonexistent-actor',
              kind: 'message',
              payload: { text: 'ghost sender' },
            },
          }),
        /sender actor "nonexistent-actor" not found/,
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-6: plumbs config.toolRetentionDays from startKernel -> KernelServer -> KernelHandlerContext for notes, compaction, and unpinned traces', async () => {
    const dir = makeTmpDir('leaf-lensb-retention-');
    const stateDbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const customDays = 3;
    const expectedRetentionMs = customDays * 24 * 60 * 60 * 1000;

    const kernel = await startKernel({
      stateDbPath,
      tracesDir,
      socketPath,
      toolRetentionDays: customDays,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    const client = new KernelClient(socketPath);
    await client.connect();

    try {
      assert.equal(kernel.config.toolRetentionDays, customDays);

      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-ret',
          kind: 'worker',
          name: 'RetentionWorker',
          status: 'idle',
        },
      });

      // 1. note.create uses custom toolRetentionDays (3d instead of hardcoded 14d)
      const noteRes = await client.request<{ id: string; traceId: string | null }>({
        op: 'note.create',
        note: {
          actorId: 'worker-ret',
          content: 'Checkpoint note with custom retention',
        },
      });
      assert.ok(noteRes.traceId, 'expected note traceId');
      const noteTrace = kernel.db.raw
        .prepare('SELECT created_at, expires_at FROM trace_index WHERE id = ?')
        .get(noteRes.traceId) as { created_at: number; expires_at: number | null };
      assert.equal(
        noteTrace.expires_at,
        noteTrace.created_at + expectedRetentionMs,
        'note.create trace expires_at must use configured toolRetentionDays (3d)',
      );

      // 2. boundary.commit with pinned trace (expires_at = null) -> later deactivated via compact.commit
      const acq = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'worker-ret',
        turnId: 'turn-ret-1',
      });
      assert.equal(acq.ok, true);

      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-ret',
          turnId: 'turn-ret-1',
          leaseEpoch: acq.leaseEpoch,
          traces: [
            {
              id: 'trace-tool-unpin',
              sha256: 'a'.repeat(64),
              bytes: 128,
              compressedBytes: 64,
              codec: 'zstd',
              pinned: true,
              expiresAt: null,
            },
          ],
          viewEntries: [
            {
              entryId: 'tool-entry-1',
              entryKind: 'tool',
              tokenCount: 32,
              traceId: 'trace-tool-unpin',
              active: true,
            },
          ],
        },
      });

      // Confirm trace is pinned with expires_at = null before compaction
      const beforeCompact = kernel.db.raw
        .prepare('SELECT pinned, created_at, expires_at FROM trace_index WHERE id = ?')
        .get('trace-tool-unpin') as { pinned: number; created_at: number; expires_at: number | null };
      assert.equal(beforeCompact.pinned, 1);
      assert.equal(beforeCompact.expires_at, null);

      // Compacting deactivates tool-entry-1 and unpins trace-tool-unpin with custom retention (3d)
      const compactRes = await client.request<{ compactNoteId: string }>({
        op: 'compact.commit',
        compact: {
          actorId: 'worker-ret',
          notes: [{ content: 'Compacted summary with custom retention', sources: ['tool-entry-1'] }],
        },
      });

      const afterCompactUnpinned = kernel.db.raw
        .prepare('SELECT pinned, created_at, expires_at FROM trace_index WHERE id = ?')
        .get('trace-tool-unpin') as { pinned: number; created_at: number; expires_at: number | null };
      assert.equal(afterCompactUnpinned.pinned, 0);
      assert.equal(
        afterCompactUnpinned.expires_at,
        afterCompactUnpinned.created_at + expectedRetentionMs,
        'unpinned trace expires_at must use configured toolRetentionDays (3d)',
      );

      const compactNoteTrace = kernel.db.raw
        .prepare('SELECT created_at, expires_at FROM trace_index WHERE id = ?')
        .get(compactRes.compactNoteId) as { created_at: number; expires_at: number | null };
      assert.equal(
        compactNoteTrace.expires_at,
        compactNoteTrace.created_at + expectedRetentionMs,
        'compact.commit note trace expires_at must use configured toolRetentionDays (3d)',
      );
    } finally {
      await client.close();
      await kernel.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
