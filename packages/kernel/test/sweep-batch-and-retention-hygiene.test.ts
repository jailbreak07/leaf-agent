import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../src/index.ts';
import {
  DISCOVERY_HINT_STATE_META_KEY,
  IdleProjectSweeper,
} from '../src/scheduler/idle-sweep.ts';
import { prepareIdleSweepStatements } from '../src/scheduler/idle-sweep-sql.ts';
import { TurnScheduler } from '../src/scheduler/turn-scheduler.ts';
import { GroupCommitQueue, SpendLedgerMap } from '../src/store/group-commit.ts';
import { RetentionGc } from '../src/store/retention-gc.ts';
import { indexDeliverableInTx } from '../src/store/search-index-writer.ts';
import { createTempEnv, makeTmpDir, seedAutopilot, seedRootActor } from './helpers.ts';

describe('batched pending-inbox sweep, discovery-shadow write-skip cache, and lock-outside RetentionGc work_dir probes', () => {
  it('F-08a: batches pending-inbox checks across all idle workers/roots into <=1 indexed SQL query per snapshot with exact busy-state parity', async () => {
    const dir = makeTmpDir('leaf-i5225-f08a-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    const scheduler = new TurnScheduler(db, new SpendLedgerMap());
    const now = 2_600_000_000_000;
    const soonWindowMs = scheduler.getSoonWakeupMs();

    try {
      // 1. Verify EXPLAIN QUERY PLAN uses idx_inbox_pending EXISTS lookup with zero SCAN inbox or TEMP B-TREE
      //    both before and after ANALYZE.
      const eqpSql = `
        EXPLAIN QUERY PLAN
        SELECT a.value AS actor_id
        FROM json_each(?) a
        WHERE EXISTS (
          SELECT 1 FROM inbox INDEXED BY idx_inbox_pending
          WHERE target_actor_id = a.value
            AND drained_at IS NULL
            AND read_urgency != 'next'
            AND kind != 'discovery_hint'
            AND (deliver_at <= ? OR deliver_at <= created_at)
        )
      `;
      for (const phase of ['pre-analyze', 'post-analyze'] as const) {
        if (phase === 'post-analyze') db.raw.exec('ANALYZE');
        const planRows = db.raw
          .prepare(eqpSql)
          .all(JSON.stringify(['w-1', 'w-2', 'w-3']), now) as Array<{ detail: string }>;
        const details = planRows.map((r) => r.detail).join(' | ');
        assert.match(details, /idx_inbox_pending/, `${phase} plan must use idx_inbox_pending: ${details}`);
        assert.equal(details.includes('SCAN inbox'), false, `${phase} plan must not SCAN inbox: ${details}`);
        assert.equal(details.includes('TEMP B-TREE'), false, `${phase} plan must not build TEMP B-TREE: ${details}`);
      }

      seedAutopilot(db.raw);
      const insActor = db.raw.prepare(`
        INSERT INTO actors (id, kind, name, parent_id, issue_id, status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const insInbox = db.raw.prepare(`
        INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
        VALUES (?, 'agent1', ?, NULL, ?, ?, ?, ?, ?)
      `);
      const insIssue = db.raw.prepare(`
        INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
        VALUES (?, ?, ?, 'todo', 1, NULL, ?, ?)
      `);

      insActor.run('agent1', 'root', 'Master', null, null, 'idle', now);

      // Seed 60 plain idle workers with empty inbox + edge-case idle workers
      for (let i = 1; i <= 60; i += 1) {
        const id = `w-empty-${i}`;
        insActor.run(id, 'worker', id, 'agent1', null, 'idle', now);
      }

      // Busy idle workers (must prevent their bound issues from appearing as idle root ready work):
      // (a) undrained read_urgency='now'
      insIssue.run('I-busy-now', 101, 'Busy now issue', now, now);
      insActor.run('w-busy-now', 'worker', 'w-busy-now', 'agent1', 'I-busy-now', 'idle', now);
      insInbox.run('w-busy-now', 'message', '{"text":"go"}', 'now', now, null, now);

      // (b) undrained read_urgency='soon' older than soonWindowMs
      insIssue.run('I-busy-soon-due', 102, 'Busy soon due issue', now, now);
      insActor.run('w-busy-soon-due', 'worker', 'w-busy-soon-due', 'agent1', 'I-busy-soon-due', 'idle', now);
      insInbox.run(
        'w-busy-soon-due',
        'message',
        '{"text":"batched"}',
        'soon',
        now - soonWindowMs - 1_000,
        null,
        now - soonWindowMs - 1_000,
      );

      // (c) undrained read_urgency='soon' explicitly flushed via _soonFlushedAt
      insIssue.run('I-busy-soon-flushed', 103, 'Busy soon flushed issue', now, now);
      insActor.run('w-busy-soon-flushed', 'worker', 'w-busy-soon-flushed', 'agent1', 'I-busy-soon-flushed', 'idle', now);
      insInbox.run(
        'w-busy-soon-flushed',
        'message',
        JSON.stringify({ text: 'flushed', _soonFlushedAt: now }),
        'soon',
        now,
        null,
        now,
      );

      // Non-busy idle workers (their bound issues are NOT held by an active worker):
      // (d) fresh unready 'soon' message
      insIssue.run('I-idle-soon-fresh', 201, 'Fresh soon issue', now, now);
      insActor.run('w-idle-soon-fresh', 'worker', 'w-idle-soon-fresh', 'agent1', 'I-idle-soon-fresh', 'idle', now);
      insInbox.run('w-idle-soon-fresh', 'message', '{"text":"wait"}', 'soon', now, null, now);

      // (e) passive 'next' message
      insIssue.run('I-idle-next', 202, 'Passive next issue', now, now);
      insActor.run('w-idle-next', 'worker', 'w-idle-next', 'agent1', 'I-idle-next', 'idle', now);
      insInbox.run('w-idle-next', 'message', '{"text":"passive"}', 'next', now, null, now);

      // (f) 'discovery_hint' row
      insIssue.run('I-idle-hint', 203, 'Hint-only issue', now, now);
      insActor.run('w-idle-hint', 'worker', 'w-idle-hint', 'agent1', 'I-idle-hint', 'idle', now);
      insInbox.run('w-idle-hint', 'discovery_hint', '{"text":"hint"}', 'now', now, null, now);

      // (g) future scheduled timer (deliver_at > now && deliver_at > created_at)
      insIssue.run('I-idle-future', 204, 'Future timer issue', now, now);
      insActor.run('w-idle-future', 'worker', 'w-idle-future', 'agent1', 'I-idle-future', 'idle', now);
      insInbox.run('w-idle-future', 'message', '{"text":"later"}', 'now', now + 60_000, null, now);

      // (h) already-drained 'now' message
      insIssue.run('I-idle-drained', 205, 'Drained issue', now, now);
      insActor.run('w-idle-drained', 'worker', 'w-idle-drained', 'agent1', 'I-idle-drained', 'idle', now);
      insInbox.run('w-idle-drained', 'message', '{"text":"done"}', 'now', now - 5_000, now - 1_000, now - 5_000);

      // Verify statement helper directly first
      const rawStmts = prepareIdleSweepStatements(db);
      assert.equal('stmtWorkerHasPendingInbox' in rawStmts, false);
      const pendingRows = rawStmts.stmtActorsWithPendingInbox.all(
        JSON.stringify([
          'w-busy-now',
          'w-busy-soon-due',
          'w-busy-soon-flushed',
          'w-idle-soon-fresh',
          'w-idle-next',
          'w-idle-hint',
          'w-idle-future',
          'w-idle-drained',
          'w-empty-1',
        ]),
        now,
        now - soonWindowMs,
      ) as Array<{ actor_id: string }>;
      assert.deepEqual(
        pendingRows.map((r) => r.actor_id).sort(),
        ['w-busy-now', 'w-busy-soon-due', 'w-busy-soon-flushed'],
      );

      const posted: Array<{ kind: string; payload: Record<string, unknown> }> = [];
      let nextSeq = 1;
      const sweeper = new IdleProjectSweeper(
        db,
        scheduler,
        {
          enqueueWrite: (fn) => gq.enqueue((_db, tx) => fn(tx)),
          postInboxInTx: (msg) => {
            posted.push({ kind: msg.kind, payload: (msg.payload ?? {}) as Record<string, unknown> });
            const seq = nextSeq++;
            return { inboxSeq: seq, syncSeq: seq };
          },
        },
        0,
        { intervalMs: 0 },
      );

      // Instrument internal batched statement to count SQL executions across 68 idle workers + 1 idle root
      const internalStmts = (sweeper as unknown as { stmts: ReturnType<typeof prepareIdleSweepStatements> }).stmts;
      let batchCalls = 0;
      const origAll = internalStmts.stmtActorsWithPendingInbox.all.bind(internalStmts.stmtActorsWithPendingInbox);
      internalStmts.stmtActorsWithPendingInbox.all = ((...args: Parameters<typeof origAll>) => {
        batchCalls += 1;
        return origAll(...args);
      }) as typeof internalStmts.stmtActorsWithPendingInbox.all;

      sweeper.observeActiveWorkers(now);
      await sweeper.flushDiscoveryShadowPersist();
      assert.equal(batchCalls, 1, 'observeActiveWorkers across 69 idle actors must execute exactly 1 batched inbox query');

      // Drain the 3 busy workers and sweep: wave drops 3 -> 0 and wakes root with ONLY the 5 non-busy issues
      // (while first testing at active=1 when 2 of 3 busy workers are drained -> wave_drop 3 -> 1)
      db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id IN ('w-busy-now', 'w-busy-soon-due')`).run(now + 100);
      batchCalls = 0;
      await sweeper.sweepIdleProjects(now + 200);
      assert.equal(batchCalls, 1, 'sweepIdleProjects across 69 idle actors must execute exactly 1 batched inbox query');
      assert.equal(posted.length, 1);
      assert.equal(posted[0]!.kind, 'idle_sweep');
      assert.equal(posted[0]!.payload.activeWorkers, 1);
      assert.equal(posted[0]!.payload.previousPeakWorkers, 3);
      assert.deepEqual(
        [...(posted[0]!.payload.readyIssueIds as string[])].sort(),
        [
          'I-busy-now',
          'I-busy-soon-due',
          'I-idle-drained',
          'I-idle-future',
          'I-idle-hint',
          'I-idle-next',
          'I-idle-soon-fresh',
        ],
        'I-busy-soon-flushed must remain excluded while w-busy-soon-flushed still has a ready flushed soon item',
      );

      // When 0 actors are idle without an active turn (all live actors running), 0 inbox queries execute.
      db.raw.prepare(`UPDATE actors SET status = 'running'`).run();
      batchCalls = 0;
      sweeper.observeActiveWorkers(now + 300);
      await sweeper.flushDiscoveryShadowPersist();
      assert.equal(batchCalls, 0, '0 idle actors must execute 0 pending-inbox SQL queries');

      sweeper.close();
      await gq.close();
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-08b: DiscoveryShadowTracker caches (peak, phase, lastSeq) in memory to skip redundant enqueueWrite on steady worker starts/releases while staying coherent across external deletes, rollbacks, and async bursts', async () => {
    const dir = makeTmpDir('leaf-i5225-f08b-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const gq = new GroupCommitQueue(db, { windowMs: 2, maxBatchSize: 64 });
    const scheduler = new TurnScheduler(db, new SpendLedgerMap());
    const t0 = 2_700_000_000_000;

    let enqueueWriteCalls = 0;
    const postedHints: Array<Record<string, unknown>> = [];
    let nextSeq = 1;

    try {
      seedAutopilot(db.raw, true);
      const upsertActor = (
        id: string,
        kind: 'root' | 'worker',
        status: string,
        ts: number,
        parentId: string | null = null,
      ) => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET status = excluded.status, parent_id = excluded.parent_id, updated_at = excluded.updated_at`,
          )
          .run(id, kind, id, parentId, status, ts);
      };

      const sweeper = new IdleProjectSweeper(
        db,
        scheduler,
        {
          enqueueWrite: (fn) => {
            enqueueWriteCalls += 1;
            return gq.enqueue((_db, tx) => fn(tx));
          },
          postInboxInTx: (msg) => {
            if (msg.kind === 'discovery_hint') {
              postedHints.push((msg.payload ?? {}) as Record<string, unknown>);
            }
            const seq = nextSeq++;
            db.raw
              .prepare(
                `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
                 VALUES (?, ?, ?, ?, ?, 'now', ?, NULL, ?)`,
              )
              .run(seq, msg.targetActorId, msg.senderId, msg.kind, JSON.stringify(msg.payload ?? {}), t0, t0);
            return { inboxSeq: seq, syncSeq: seq };
          },
        },
        0,
        { intervalMs: 0, discoveryShadowEvalThrottleMs: 60_000 },
      );

      upsertActor('agent1', 'root', 'running', t0);

      // 0. Empty workspace start observation (0 active workers, no prior state): wave unchanged -> 0 writes!
      enqueueWriteCalls = 0;
      sweeper.observeActiveWorkers(t0);
      await sweeper.flushDiscoveryShadowPersist();
      assert.equal(enqueueWriteCalls, 0, 'empty workspace start must enqueue 0 writes');

      // 1. Climb wave 1 -> 2 -> 3 -> 4: each new peak enqueues 1 write
      for (const [idx, id] of ['w1', 'w2', 'w3', 'w4'].entries()) {
        upsertActor(id, 'worker', 'running', t0 + (idx + 1) * 100, 'agent1');
        enqueueWriteCalls = 0;
        sweeper.observeActiveWorkers(t0 + (idx + 1) * 100);
        await sweeper.flushDiscoveryShadowPersist();
        assert.equal(enqueueWriteCalls, 1, `climbing peak to ${idx + 1} must persist wave peak`);
      }

      // 2. Repeated mode='start' while peak is already 4 (both at active=4 and at active=3): 0 writes!
      enqueueWriteCalls = 0;
      sweeper.observeActiveWorkers(t0 + 500);
      sweeper.observeActiveWorkers(t0 + 600);
      await sweeper.flushDiscoveryShadowPersist();
      assert.equal(enqueueWriteCalls, 0, 'steady mode=start at peak=4 must skip enqueueWrite');

      // Prime lastTurnReleaseShadowEvalAt via a throttled release window:
      // Let's set lastTurnReleaseShadowEvalAt by doing a sweep at active=4 (0 shadow events fire at active=4!)
      enqueueWriteCalls = 0;
      await sweeper.sweepIdleProjects(t0 + 1_000);
      assert.equal(enqueueWriteCalls, 0, 'sweep at steady peak=4 with 0 fired events and busy root skips enqueueWrite');

      // Now release w4 (active drops 4 -> 3 > floor(4/2)=2). Even with diagnostics=true on first release
      // (since Rule A & B both evaluate false when readyTodoCount >= 4, let's seed 4 ready issues first, then clean up),
      // inside the 60s throttle window diagnostics=false so events.length === 0:
      upsertActor('w4', 'worker', 'exited', t0 + 2_000, 'agent1');
      sweeper.onWorkerTurnReleased('w4', t0 + 2_000); // sets lastTurnReleaseShadowEvalAt = t0 + 2_000
      await sweeper.flushDiscoveryShadowPersist();

      // Another worker w5 starts while active goes 3 -> 4 (still <= peak 4!) -> mode='start' skips enqueueWrite!
      upsertActor('w5', 'worker', 'running', t0 + 3_000, 'agent1');
      enqueueWriteCalls = 0;
      sweeper.observeActiveWorkers(t0 + 3_000);
      await sweeper.flushDiscoveryShadowPersist();
      assert.equal(enqueueWriteCalls, 0, 'replacement worker start within existing peak=4 must skip enqueueWrite');

      // w5 exits (active drops 4 -> 3 > floor(4/2)=2, inside 60s throttle window -> events.length === 0) -> 0 writes!
      upsertActor('w5', 'worker', 'exited', t0 + 4_000, 'agent1');
      enqueueWriteCalls = 0;
      sweeper.onWorkerTurnReleased('w5', t0 + 4_000);
      await sweeper.flushDiscoveryShadowPersist();
      assert.equal(enqueueWriteCalls, 0, 'non-threshold worker release (4 -> 3) inside throttle must skip enqueueWrite');

      // w3 exits (active drops 3 -> 2) and w2 exits (active drops 2 -> 1): active > 0 skips enqueueWrite & mid-wave hints
      upsertActor('w3', 'worker', 'exited', t0 + 5_000, 'agent1');
      enqueueWriteCalls = 0;
      sweeper.onWorkerTurnReleased('w3', t0 + 5_000);
      await sweeper.flushDiscoveryShadowPersist();
      assert.equal(enqueueWriteCalls, 0, 'mid-wave drop (3 -> 2) must skip enqueueWrite and mid-wave hint');
      assert.equal(postedHints.length, 0);

      upsertActor('w2', 'worker', 'exited', t0 + 6_000, 'agent1');
      enqueueWriteCalls = 0;
      sweeper.onWorkerTurnReleased('w2', t0 + 6_000);
      await sweeper.flushDiscoveryShadowPersist();
      assert.equal(enqueueWriteCalls, 0, 'mid-wave drop (2 -> 1) must skip enqueueWrite and mid-wave hint');

      // w1 exits (active drops 1 -> 0): final drain MUST enqueueWrite, emit drained_to_zero hint, and latch { peak: 0, phase: 'drained' }
      upsertActor('w1', 'worker', 'exited', t0 + 7_000, 'agent1');
      enqueueWriteCalls = 0;
      sweeper.onWorkerTurnReleased('w1', t0 + 7_000);
      await sweeper.flushDiscoveryShadowPersist();
      assert.equal(enqueueWriteCalls, 1, 'final drain (1 -> 0) must enqueueWrite to emit drained_to_zero and persist drained state');
      assert.equal(postedHints.length, 1);
      assert.equal(postedHints[0]!.triggerReason, 'drained_to_zero');
      const stateAfterDrain = JSON.parse(
        (
          db.raw
            .prepare(`SELECT val FROM kernel_meta WHERE key = ?`)
            .get(DISCOVERY_HINT_STATE_META_KEY) as { val: string }
        ).val,
      ) as { roots: Record<string, { peak: number; phase: string }> };
      assert.deepEqual(stateAfterDrain.roots.agent1, { peak: 0, phase: 'drained', baselineMaxIssueNum: 0, consecutiveEmptyDiscoveryRounds: 0 });

      // 3. External DELETE of discovery_hint_state (simulating closeAutopilotInTx / workspace.reset)
      //    must invalidate in-memory cache immediately so a fresh wave persists cleanly.
      upsertActor('w-ext-1', 'worker', 'running', t0 + 8_000, 'agent1');
      upsertActor('w-ext-2', 'worker', 'running', t0 + 8_000, 'agent1');
      sweeper.observeActiveWorkers(t0 + 8_000);
      await sweeper.flushDiscoveryShadowPersist();
      db.raw.prepare(`DELETE FROM kernel_meta WHERE key = ?`).run(DISCOVERY_HINT_STATE_META_KEY);

      enqueueWriteCalls = 0;
      sweeper.observeActiveWorkers(t0 + 8_500);
      await sweeper.flushDiscoveryShadowPersist();
      assert.equal(
        enqueueWriteCalls,
        1,
        'external DELETE of discovery_hint_state must invalidate cache and re-persist active wave',
      );

      // 4. Rapid synchronous burst while GroupCommitQueue write is still in-flight (inFlightTransitions > 0)
      //    must serialize in FIFO without skipping the trailing drain!
      upsertActor('w-ext-1', 'worker', 'exited', t0 + 9_000, 'agent1');
      upsertActor('w-ext-2', 'worker', 'exited', t0 + 9_000, 'agent1');
      upsertActor('w-burst-1', 'worker', 'running', t0 + 9_100, 'agent1');
      upsertActor('w-burst-2', 'worker', 'running', t0 + 9_100, 'agent1');
      upsertActor('w-burst-3', 'worker', 'running', t0 + 9_100, 'agent1');
      // Queue peak=3 start AND immediate drain to 0 in the SAME tick before GroupCommitQueue flushes:
      sweeper.observeActiveWorkers(t0 + 9_100);
      upsertActor('w-burst-1', 'worker', 'exited', t0 + 9_200, 'agent1');
      upsertActor('w-burst-2', 'worker', 'exited', t0 + 9_200, 'agent1');
      upsertActor('w-burst-3', 'worker', 'exited', t0 + 9_200, 'agent1');
      sweeper.observeActiveWorkers(t0 + 9_200);
      await sweeper.flushDiscoveryShadowPersist();

      const stateAfterBurst = JSON.parse(
        (
          db.raw
            .prepare(`SELECT val FROM kernel_meta WHERE key = ?`)
            .get(DISCOVERY_HINT_STATE_META_KEY) as { val: string }
        ).val,
      ) as { roots: Record<string, { peak: number; phase: string }> };
      assert.deepEqual(stateAfterBurst.roots.agent1, { peak: 3, phase: 'drained', consecutiveEmptyDiscoveryRounds: 0 });

      sweeper.close();
      await gq.close();
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-10: RetentionGc.runCycle pre-probes candidate held worker work_dirs outside BEGIN IMMEDIATE with 0 fs.statSync calls inside the write lock', async () => {
    const dir = makeTmpDir('leaf-i5225-f10-');
    const validSharedDir = path.join(dir, 'valid-shared-wt');
    const expiredValidDir = path.join(dir, 'expired-valid-wt');
    const missingDirA = path.join(dir, 'missing-wt-a');
    const missingDirB = path.join(dir, 'missing-wt-b');
    const regularFilePath = path.join(dir, 'not-a-dir.txt');
    const inaccessibleDir = path.join(dir, 'inaccessible-eio-wt');

    fs.mkdirSync(validSharedDir, { recursive: true });
    fs.mkdirSync(expiredValidDir, { recursive: true });
    fs.writeFileSync(regularFilePath, 'not a dir', 'utf8');

    const db = openKernelDb(path.join(dir, 'state.db'));
    const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    const now = 2_800_000_000_000;
    const hourMs = 3_600_000;

    try {
      const insActor = db.raw.prepare(`
        INSERT INTO actors (id, kind, name, parent_id, status, hold_reason, work_dir, updated_at)
        VALUES (?, 'worker', ?, 'agent1', 'held', 'user', ?, ?)
      `);
      const insInbox = db.raw.prepare(`
        INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
        VALUES (?, 'agent1', 'message', '{"text":"pending"}', ?, NULL, ?)
      `);

      // Two held workers sharing the same valid work_dir (2h old < 24h TTL -> must survive, probed once!)
      insActor.run('w-valid-1', 'w-valid-1', validSharedDir, now - 2 * hourMs);
      insActor.run('w-valid-2', 'w-valid-2', validSharedDir, now - 2 * hourMs);

      // Two held workers sharing missingDirA + one on missingDirB + one on regularFilePath (2h old > 1h missing-dir TTL -> reaped!)
      insActor.run('w-missing-a1', 'w-missing-a1', missingDirA, now - 2 * hourMs);
      insActor.run('w-missing-a2', 'w-missing-a2', missingDirA, now - 2 * hourMs);
      insActor.run('w-missing-b', 'w-missing-b', missingDirB, now - 2 * hourMs);
      insActor.run('w-not-dir', 'w-not-dir', regularFilePath, now - 2 * hourMs);
      insInbox.run('w-missing-a1', now - 2 * hourMs, now - 2 * hourMs);

      // Held worker >24h old with valid work_dir -> reaped with 'held_ttl_expired'
      insActor.run('w-ttl-expired', 'w-ttl-expired', expiredValidDir, now - 30 * hourMs);

      // Held worker >24h old with missing work_dir -> reaped with 'held_missing_work_dir' priority preserved
      insActor.run('w-ttl-and-missing', 'w-ttl-and-missing', missingDirB, now - 30 * hourMs);

      // Held worker with transient EIO error (2h old < 24h TTL -> must stay held!)
      insActor.run('w-eio', 'w-eio', inaccessibleDir, now - 2 * hourMs);

      // Fresh held worker with missing work_dir (10m old < 1h missing-dir TTL -> excluded by SQL cutoff, not even probed)
      insActor.run('w-fresh-missing', 'w-fresh-missing', path.join(dir, 'fresh-missing'), now - 10 * 60_000);

      const gc = new RetentionGc(db);

      let insideWriteTx = false;
      const statsDuringWriteTx: string[] = [];
      const statsOutsideWriteTx: string[] = [];

      const origStatSync = fs.statSync;
      fs.statSync = ((targetPath: fs.PathLike, options?: fs.StatSyncOptions) => {
        const p = String(targetPath);
        if (insideWriteTx || db.raw.isTransaction) {
          statsDuringWriteTx.push(p);
        } else {
          statsOutsideWriteTx.push(p);
        }
        if (p === inaccessibleDir) {
          const err = new Error(`EIO: i/o error, stat '${p}'`) as NodeJS.ErrnoException;
          err.code = 'EIO';
          throw err;
        }
        return origStatSync(targetPath, options as never);
      }) as typeof fs.statSync;

      let cycleRes;
      try {
        cycleRes = await gc.runCycle(
          (fn) =>
            gq.enqueue((_db, tx) => {
              insideWriteTx = true;
              try {
                return fn(tx);
              } finally {
                insideWriteTx = false;
              }
            }),
          now,
        );
      } finally {
        fs.statSync = origStatSync;
      }

      assert.deepEqual(
        statsDuringWriteTx,
        [],
        `Expected 0 fs.statSync calls inside SQLite BEGIN IMMEDIATE transaction, got: ${JSON.stringify(statsDuringWriteTx)}`,
      );
      assert.deepEqual(
        // The cycle also measures physical database and WAL sizes outside the lock.
        statsOutsideWriteTx.filter(p => p !== db.dbPath && p !== `${db.dbPath}-wal`).sort(),
        [
          expiredValidDir,
          inaccessibleDir,
          missingDirA,
          missingDirB,
          regularFilePath,
          validSharedDir,
        ].sort(),
        'prepareHeldWorkerWorkDirProbes must deduplicate shared work_dirs and run strictly outside BEGIN IMMEDIATE',
      );

      assert.deepEqual(
        cycleRes.closedHeldWorkerIds.sort(),
        ['w-missing-a1', 'w-missing-a2', 'w-missing-b', 'w-not-dir', 'w-ttl-and-missing', 'w-ttl-expired'],
      );

      const syncRows = db.raw
        .prepare(`SELECT entity_id, payload FROM sync_actions WHERE entity_type = 'actor' ORDER BY seq ASC`)
        .all() as Array<{ entity_id: string; payload: string }>;
      const reapReasonByActor = new Map(
        syncRows.map((r) => [r.entity_id, (JSON.parse(r.payload) as { reapReason?: string }).reapReason]),
      );
      assert.equal(reapReasonByActor.get('w-missing-a1'), 'held_missing_work_dir');
      assert.equal(reapReasonByActor.get('w-not-dir'), 'held_missing_work_dir');
      assert.equal(reapReasonByActor.get('w-ttl-and-missing'), 'held_missing_work_dir');
      assert.equal(reapReasonByActor.get('w-ttl-expired'), 'held_ttl_expired');

      for (const survivedId of ['w-valid-1', 'w-valid-2', 'w-eio', 'w-fresh-missing']) {
        const row = db.raw.prepare(`SELECT status FROM actors WHERE id = ?`).get(survivedId) as {
          status: string;
        };
        assert.equal(row.status, 'held', `${survivedId} must remain held`);
      }

      await gq.close();
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('RetentionGc cascade cleanup of orphan inbox refs', () => {
  it('deletes orphan deliverables (and FTS3 entries) and issue_close_events when pruning consumed inbox or reaping terminal workers', () => {
    const { dir, dbPath, tracesDir } = createTempEnv('leaf-gc-orphans-');
    const db = openKernelDb(dbPath);
    try {
      const now = 1_800_000_000_000;
      const oldTs = now - 40 * 24 * 60 * 60 * 1000;
      seedRootActor(db, 'root', dir);
      db.raw
        .prepare(
          `INSERT INTO actors(id, kind, name, parent_id, status, updated_at)
           VALUES ('w_old', 'worker', 'Old Worker', 'root', 'exited', ?)`,
        )
        .run(oldTs);
      db.raw
        .prepare(
          `INSERT INTO issues(id, num, title, body, status, priority, created_by, created_at, updated_at)
           VALUES ('I1', 1, 'Orphan test issue', 'body', 'done', 2, 'root', ?, ?)`,
        )
        .run(oldTs, oldTs);

      // inbox:1 — 40d old consumed message on root (pruned by pruneConsumedInboxInTx)
      // inbox:2 — fresh drained message on old terminal worker w_old (pruned by reapIdleWorkersInTx)
      // inbox:3 — fresh consumed message on root (retained)
      db.raw
        .prepare(
          `INSERT INTO inbox(seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
           VALUES (1, 'root', 'w_old', 'message', 'I1', '{"text":"old report"}', ?, ?, ?),
                  (2, 'w_old', 'root', 'message', 'I1', '{"text":"worker msg"}', ?, ?, ?),
                  (3, 'root', 'w_old', 'message', 'I1', '{"text":"fresh msg"}', ?, ?, ?)`,
        )
        .run(oldTs, oldTs, oldTs, now - 1000, now - 1000, now - 1000, now - 1000, now - 1000, now - 1000);

      const insDeliv = db.raw.prepare(
        `INSERT INTO deliverables(
           source_kind, source_id, file_n, file_path, file_name, file_format, file_role,
           message_id, from_actor, at, title, removed_from_source
         ) VALUES (?, ?, ?, ?, ?, 'html', 'deliverable', ?, 'w_old', ?, ?, 0)`,
      );
      const d1 = insDeliv.run('inbox', '1', 1, 'deliverables/I1/old-inbox.html', 'old-inbox.html', 'inbox:1', oldTs, 'ORPHAN_DELIV_ONE');
      const d2 = insDeliv.run('issue', 'I1', 1, 'deliverables/I1/worker-inbox.html', 'worker-inbox.html', 'inbox:2', now - 1000, 'ORPHAN_DELIV_TWO');
      const d3 = insDeliv.run('inbox', '3', 1, 'deliverables/I1/fresh-inbox.html', 'fresh-inbox.html', 'inbox:3', now - 1000, 'KEEP_DELIV_THREE');
      const d4 = insDeliv.run('issue', 'I1', 2, 'deliverables/I1/body-doc.html', 'body-doc.html', 'body:I1', oldTs, 'KEEP_BODY_FOUR');

      for (const [res, sourceKind, sourceId, fileN, filePath, fileName, title] of [
        [d1, 'inbox', '1', 1, 'deliverables/I1/old-inbox.html', 'old-inbox.html', 'ORPHAN_DELIV_ONE'],
        [d2, 'issue', 'I1', 1, 'deliverables/I1/worker-inbox.html', 'worker-inbox.html', 'ORPHAN_DELIV_TWO'],
        [d3, 'inbox', '3', 1, 'deliverables/I1/fresh-inbox.html', 'fresh-inbox.html', 'KEEP_DELIV_THREE'],
        [d4, 'issue', 'I1', 2, 'deliverables/I1/body-doc.html', 'body-doc.html', 'KEEP_BODY_FOUR'],
      ] as const) {
        indexDeliverableInTx(db.raw, {
          rowid: Number(res.lastInsertRowid),
          sourceKind,
          sourceId,
          fileN,
          filePath,
          fileName,
          fromActor: 'w_old',
          title,
          preExtractedBody: null,
        });
      }

      db.raw
        .prepare(
          `INSERT INTO issue_close_events(issue_id, status, summary, closed_by, inbox_seq, created_at)
           VALUES ('I1', 'done', 'closed via seq 1', 'root', 1, ?),
                  ('I1', 'done', 'closed via seq 2', 'root', 2, ?),
                  ('I1', 'done', 'closed via seq 3', 'root', 3, ?),
                  ('I1', 'done', 'closed without seq', 'root', NULL, ?)`,
        )
        .run(oldTs, now - 1000, now - 1000, oldTs);

      const gc = new RetentionGc(db, { tracesDir });

      // 1. Prune consumed inbox (>14d old) -> deletes inbox:1 + its deliverable & issue_close_events
      const inboxPrune = gc.pruneConsumedInboxInTx(now);
      assert.equal(inboxPrune.pruned, 1);
      assert.equal(db.raw.prepare(`SELECT 1 FROM inbox WHERE seq = 1`).get(), undefined);
      assert.equal(db.raw.prepare(`SELECT 1 FROM deliverables WHERE message_id = 'inbox:1'`).get(), undefined);
      assert.equal(db.raw.prepare(`SELECT 1 FROM deliverables_fts_v3 WHERE deliverables_fts_v3 MATCH 'ORPHAN_DELIV_ONE'`).get(), undefined);
      assert.equal(db.raw.prepare(`SELECT 1 FROM issue_close_events WHERE inbox_seq = 1`).get(), undefined);

      // 2. Reap expired terminal worker w_old -> deletes inbox:2 + its deliverable & issue_close_events
      const reapRes = gc.reapIdleWorkersInTx(now);
      assert.deepEqual(reapRes.deletedWorkerIds, ['w_old']);
      assert.equal(db.raw.prepare(`SELECT 1 FROM inbox WHERE seq = 2`).get(), undefined);
      assert.equal(db.raw.prepare(`SELECT 1 FROM deliverables WHERE message_id = 'inbox:2'`).get(), undefined);
      assert.equal(db.raw.prepare(`SELECT 1 FROM deliverables_fts_v3 WHERE deliverables_fts_v3 MATCH 'ORPHAN_DELIV_TWO'`).get(), undefined);
      assert.equal(db.raw.prepare(`SELECT 1 FROM issue_close_events WHERE inbox_seq = 2`).get(), undefined);

      // 3. Retained inbox:3, body:I1 deliverable, and non-pruned issue_close_events remain intact
      assert.ok(db.raw.prepare(`SELECT 1 FROM inbox WHERE seq = 3`).get());
      assert.ok(db.raw.prepare(`SELECT 1 FROM deliverables WHERE message_id = 'inbox:3'`).get());
      assert.ok(db.raw.prepare(`SELECT 1 FROM deliverables WHERE message_id = 'body:I1'`).get());
      assert.ok(db.raw.prepare(`SELECT 1 FROM issue_close_events WHERE inbox_seq = 3`).get());
      assert.ok(db.raw.prepare(`SELECT 1 FROM issue_close_events WHERE inbox_seq IS NULL`).get());
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
