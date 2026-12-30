import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { GatewayRoStore } from '../../gateway/src/ro-store.ts';
import { SCHEMA_DDL, openKernelDb, writeTraceBlobAtomic } from '../../kernel/src/index.ts';
import { createFullStoreFixture } from './helpers/db.ts';
import { MAX_CACHED_CAS_STEPS, turnStepsSql } from '../src/gateway-feed-ro.ts';
import * as overviewDirect from '../src/gateway-overview-ro.ts';
import {
  AgentsReadOnlyQueries,
  DEFAULT_SENTINEL_BUDGET_CENTS,
  DELAYED_FEED_CURSOR_TAG,
  FeedReadOnlyQueries,
  INBOX_SEQ_BASE,
  OverviewReadOnlyQueries,
  ReadOnlyStoreContext,
  buildOwnerVisibleIssueRepliesWhere,
  decodeFeedCursor,
  encodeFeedInboxCursor,
  extractFeedText,
  extractImChannel,
  isSentinelBudgetCents,
  mapInboxFeedRow,
  mapInboxReplyRow,
  ownerPendingEligibleAiInboxSqlPredicate,
  ownerVisibleAiInboxSqlPredicate,
  parseImSenderId,
  queryBootstrapRawSnapshot,
  queryNextScheduledOwnerInboxDeliverAt,
  queryOwnerLeftRail,
  type RoFeedItem,
} from '../src/index.ts';
import { FEED_HIST_CONTENT_WHERE, FEED_INBOX_SELECT, FEED_INBOX_WHERE } from '../src/watermarks.ts';
import { explainPlan } from './helpers/db.ts';
import { useTempDirs } from './helpers/tmp.ts';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function compareCursors(a: number, b: number): number {
  const da = decodeFeedCursor(a);
  const db = decodeFeedCursor(b);
  return da.seqPart !== db.seqPart ? da.seqPart - db.seqPart : da.delayedRank - db.delayedRank;
}

function createInMemorySchemaDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_DDL);
  db.prepare(
    `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', 100)`,
  ).run();
  return db;
}

describe('bootstrap & feed partial-index hits, CAS steps LRU & overview split parity', () => {
  const { makeStoreEnv } = useTempDirs('leaf-feed-ro-');

  it('joins API results in commit order by actor and turn, preferring explicit steps', (t) => {
    const db = createInMemorySchemaDb();
    t.after(() => db.close());
    db.exec(`UPDATE actors SET id = 'master' WHERE id = 'root';
      INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta) VALUES
      ('a', 'root', 'same', 'assistant', 'assistant', '', 10, '{"toolCalls":[{"tool":"read","args":"private"}],"durationMs":5}'),
      ('b', 'root', 'same', 'tool', 'tool', 'private result', 10, '{"callId":"1","tool":"read","isError":true}'),
      ('c', 'master', 'same', 'assistant', 'assistant', '', 10, '{"durationMs":25}'),
      ('d', 'master', 'same', 'tool', 'tool', '', 10, '{"callId":"2","tool":"post","outcome":"ok"}'),
      ('e', 'other', 'same', 'assistant', 'delegate', '', 10, '{"steps":["other steps"]}'),
      ('f', 'other', 'same', 'tool', 'tool', '', 10, '{"tool":"duplicate"}');
      INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at) VALUES
      ('user', 'root', 'message', '{"text":"posted","turnId":"same"}', 10, 10),
      ('user', 'other', 'message', '{"text":"other","turnId":"same"}', 10, 10),
      ('user', 'third', 'message', '{"text":"unknown actor","turnId":"same"}', 10, 10),
      ('user', 'root', 'message', '{"text":"no key"}', 10, 10)`);
    const feed = new FeedReadOnlyQueries(new ReadOnlyStoreContext({ dbPath: ':memory:', tracesDir: '', db }));
    const items = feed.readUnifiedRecentFeed(10, 'master');
    const prepare = t.mock.method(db, 'prepare');
    feed.attachTurnSteps(items);
    assert.equal(prepare.mock.calls.filter(c => c.arguments[0] === turnStepsSql(1)).length, 1);
    const [root, other, third, keyless] = items;
    assert.equal(keyless!.steps, undefined);
    assert.equal(third!.steps, undefined);
    assert.deepEqual(other!.steps, ['other steps']);
    assert.equal(root!.durationMs, 25);
    assert.deepEqual(root!.steps, [
      { id: 'b', kind: 'tool', toolName: 'read', callId: '1', status: 'error', ts: 10 },
      { id: 'd', kind: 'tool', toolName: 'post', callId: '2', status: 'done', ts: 10 },
    ]);
  });

  it('slices at every report boundary across pages, preserving snapshots and the live tail', (t) => {
    const db = createInMemorySchemaDb();
    t.after(() => db.close());
    const feed = new FeedReadOnlyQueries(new ReadOnlyStoreContext({ dbPath: ':memory:', tracesDir: '', db }));
    db.exec(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta) VALUES
      ('trace', 'root', 'split', 'assistant', 'delegate', '', 100, '{"steps":[{"ts":20},{"ts":40},{"ts":60},{"ts":95}],"durationMs":90}');
      INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at) VALUES
      ('user', 'root', 'message', '{"text":"first","turnId":"split","steps":["saved"],"durationMs":10}', 20, 20),
      ('user', 'root', 'message', '{"text":"second","turnId":"split"}', 40, 40),
      ('user', 'root', 'message', '{"text":"third","turnId":"split"}', 75, 75);
      INSERT INTO turn_attempts (actor_id, attempt_id, turn_id, lease_epoch, started_at, updated_at)
      VALUES ('root', 'a', 'split', 1, 10, 100)`);
    const read = (limit: number) => feed.getFeed({ limit }).feed.map(m => [m.steps, m.durationMs]);
    assert.deepEqual(read(3), [[['saved'], 10], [[{ ts: 40 }], 20], [[{ ts: 60 }], 35]]);
    db.exec("UPDATE turn_attempts SET status='completed', settled_at=100");
    assert.deepEqual(read(1), [[[{ ts: 60 }, { ts: 95 }], 60]]);
    assert.deepEqual(read(3), [[['saved'], 10], [[{ ts: 40 }], 20], [[{ ts: 60 }, { ts: 95 }], 60]]);
  });

  it('partitions turn steps independently across main chat and issue surfaces without starving either while slicing same-surface repeats', (t) => {
    const db = createInMemorySchemaDb();
    t.after(() => db.close());
    const ctx = new ReadOnlyStoreContext({ dbPath: ':memory:', tracesDir: '', db });
    const feed = new FeedReadOnlyQueries(ctx);
    db.exec(`
      INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
      VALUES ('I101', 101, 'Multi-surface trace test', 'doing', 1, 1000, 1000),
             ('I102', 102, 'Reverse order trace test', 'doing', 1, 2000, 2000);

      -- Turn 1: pre-delivery steps (<1600), issue_say on I101 at 1600, then main chat message at 1679, turn ends at 1700.
      INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta) VALUES
      ('m-t1', 'root', 'turn-issue-then-main', 'assistant', 'delegate', '', 1700,
        '{"steps":[{"kind":"tool","toolName":"read_file","ts":1100},{"kind":"tool","toolName":"edit_file","ts":1300},{"kind":"tool","toolName":"run_command","ts":1500},{"kind":"tool","toolName":"post","ts":1650}],"durationMs":700}');
      INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES
      ('user', 'root', 'issue_say', 'I101', '{"text":"issue update","turnId":"turn-issue-then-main"}', 1600, 1600),
      ('user', 'root', 'message', NULL, '{"text":"main summary","turnId":"turn-issue-then-main"}', 1679, 1679);

      -- Turn 2: main chat first at 2600, then issue_say on I102 at 2680, plus sequential second update on I102 at 2850.
      INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta) VALUES
      ('m-t2', 'root', 'turn-main-then-issue', 'assistant', 'delegate', '', 2900,
        '{"steps":[{"kind":"tool","toolName":"search","ts":2200},{"kind":"tool","toolName":"check","ts":2500},{"kind":"tool","toolName":"followup","ts":2750}],"durationMs":900}');
      INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES
      ('user', 'root', 'message', NULL, '{"text":"main first","turnId":"turn-main-then-issue"}', 2600, 2600),
      ('user', 'root', 'issue_say', 'I102', '{"text":"issue first","turnId":"turn-main-then-issue"}', 2680, 2680),
      ('user', 'root', 'issue_say', 'I102', '{"text":"issue second","turnId":"turn-main-then-issue"}', 2850, 2850);

      -- Turn 3: API tool rows carry boundary-commit timestamps (3500) after both mid-turn posts (3100 & 3200).
      INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta) VALUES
      ('m-t3-a', 'root', 'turn-api-multi', 'assistant', 'assistant', '', 3500, '{"durationMs":500}'),
      ('m-t3-t', 'root', 'turn-api-multi', 'tool', 'tool', '', 3500, '{"callId":"c1","tool":"read_file","outcome":"ok"}');
      INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES
      ('user', 'root', 'issue_say', 'I101', '{"text":"api issue","turnId":"turn-api-multi"}', 3100, 3100),
      ('user', 'root', 'message', NULL, '{"text":"api main","turnId":"turn-api-multi"}', 3200, 3200);
    `);

    const unified = feed.getFeed({ limit: 20, includeSteps: true }).feed;
    const t1Issue = unified.find((m) => m.text === 'issue update');
    const t1Main = unified.find((m) => m.text === 'main summary');
    assert.deepEqual((t1Issue?.steps as Array<{ ts: number }>)?.map((s) => s.ts), [1100, 1300, 1500]);
    assert.equal(t1Issue?.durationMs, 600);
    assert.deepEqual((t1Main?.steps as Array<{ ts: number }>)?.map((s) => s.ts), [1100, 1300, 1500, 1650]);
    assert.equal(t1Main?.durationMs, 700);

    // Main-scoped feed must produce identical steps for main chat reports (never starved by issue sibling).
    const mainOnly = feed.getFeed({ limit: 20, scope: 'main', includeSteps: true }).feed;
    const t1MainScoped = mainOnly.find((m) => m.text === 'main summary');
    assert.deepEqual(t1MainScoped?.steps, t1Main?.steps);
    assert.equal(t1MainScoped?.durationMs, 700);

    // Reverse order + same-surface sequential slicing within I102.
    const t2Main = unified.find((m) => m.text === 'main first');
    const t2Issue1 = unified.find((m) => m.text === 'issue first');
    const t2Issue2 = unified.find((m) => m.text === 'issue second');
    assert.deepEqual((t2Main?.steps as Array<{ ts: number }>)?.map((s) => s.ts), [2200, 2500]);
    assert.equal(t2Main?.durationMs, 600);
    assert.deepEqual((t2Issue1?.steps as Array<{ ts: number }>)?.map((s) => s.ts), [2200, 2500]);
    assert.equal(t2Issue1?.durationMs, 680);
    assert.deepEqual((t2Issue2?.steps as Array<{ ts: number }>)?.map((s) => s.ts), [2750]);
    assert.equal(t2Issue2?.durationMs, 220);

    // Issue-only reply hydration (as called by getIssueDetail) must match unified feed.
    const issueRows = db.prepare(`SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, drained_at, created_at FROM inbox WHERE ref_id = 'I102' ORDER BY seq ASC`).all() as unknown as Parameters<typeof mapInboxReplyRow>[0][];
    const issueReplies = issueRows.map((row) => mapInboxReplyRow(row, 'root'));
    feed.attachTurnSteps(issueReplies);
    assert.deepEqual((issueReplies[0]?.steps as Array<{ ts: number }>)?.map((s) => s.ts), [2200, 2500]);
    assert.deepEqual((issueReplies[1]?.steps as Array<{ ts: number }>)?.map((s) => s.ts), [2750]);

    // API tool rows committed after both reports must hydrate on both surfaces.
    const t3Issue = unified.find((m) => m.text === 'api issue');
    const t3Main = unified.find((m) => m.text === 'api main');
    assert.equal(t3Issue?.steps?.length, 1);
    assert.equal(t3Main?.steps?.length, 1);
  });

  it('verifies EXPLAIN QUERY PLAN hits idx_messages_turn_id (pre- and post-ANALYZE) and partial inbox indexes', () => {
    const { dbPath } = makeStoreEnv('i3613-eqp-');
    const db = openKernelDb(dbPath);
    const now = 1_900_000_000_000;
    try {
      db.inTransaction(() => {
        const ins = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES (?, 'w1', ?, 'assistant', ?, 's', ?, '{}')`,
        );
        for (let i = 0; i < 20_000; i += 1) {
          ins.run(`m-${i}`, `turn-${i}`, i % 2 === 0 ? 'assistant' : 'delegate', now - (20_000 - i) * 1000);
        }
      });

      const checkTurnPlan = (phase: string) => {
        const plan = explainPlan(
          db.raw,
          turnStepsSql(3),
          ['turn-10', 'turn-5000', 'turn-19999'],
        ).join('\n');
        assert.match(
          plan,
          /SEARCH messages_meta USING INDEX idx_messages_turn_id/,
          `[${phase}] expected idx_messages_turn_id, got:\n${plan}`,
        );
        assert.doesNotMatch(
          plan,
          /idx_messages_kind_created|\bSCAN messages_meta\b/,
          `[${phase}] must NOT scan via idx_messages_kind_created or full table scan, got:\n${plan}`,
        );
      };

      checkTurnPlan('pre-ANALYZE');
      db.raw.exec('ANALYZE;');
      checkTurnPlan('post-ANALYZE');

      const refPlan = explainPlan(
        db.raw,
        `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, drained_at, created_at
         FROM inbox
         WHERE ref_id IS NOT NULL AND ref_id = ? AND kind != 'issue.read'
         ORDER BY seq DESC LIMIT ?`,
        ['I100', 20],
      ).join('\n');
      assert.match(refPlan, /idx_inbox_ref_id/, `expected idx_inbox_ref_id, got:\n${refPlan}`);

      const schedPlan = explainPlan(
        db.raw,
        `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at
         FROM inbox WHERE drained_at IS NULL AND deliver_at IS NOT NULL AND deliver_at > ?
         ORDER BY deliver_at ASC LIMIT 200`,
        [now],
      ).join('\n');
      assert.match(schedPlan, /idx_inbox_scheduled/, `expected idx_inbox_scheduled, got:\n${schedPlan}`);
    } finally {
      db.close();
    }
  });

  it('enforces bounded MAX_CACHED_CAS_STEPS=256 LRU with defensive copies, purge eviction, and <15ms attachTurnStepsAndReceipts & queryBootstrapRawSnapshot on 20,000-row fixture', () => {
    assert.equal(MAX_CACHED_CAS_STEPS, 256);

    const { dbPath, tracesDir } = makeStoreEnv('i3613-cas-lru-20k-');
    const db = openKernelDb(dbPath);
    const now = Date.now();
    try {
      const recentTurnIds: string[] = [];
      const blobPaths: string[] = [];
      db.inTransaction(() => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
             VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', ?),
                    ('w1', 'worker', 'W1', 'root', 'root', 'idle', ?)`,
          )
          .run(now, now);
        for (let i = 1; i <= 25; i += 1) {
          db.raw
            .prepare(
              `INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
               VALUES (?, ?, ?, 'todo', 1, ?, ?)`,
            )
            .run(`I${i}`, i, `Issue ${i}`, now - i * 1000, now - i * 1000);
        }
        const insMsg = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES (?, 'w1', ?, 'assistant', ?, 'turn summary', ?, ?)`,
        );
        for (let i = 0; i < 19_950; i += 1) {
          insMsg.run(
            `m-hist-${i}`,
            `turn-hist-${i}`,
            i % 2 === 0 ? 'assistant' : 'delegate',
            now - (20_000 - i) * 1000,
            JSON.stringify({ usage: { inputTokens: 200, contextTokens: 3000 } }),
          );
        }
        for (let i = 0; i < 50; i += 1) {
          const turnId = `turn-cas-${i}`;
          recentTurnIds.push(turnId);
          const steps = Array.from({ length: 8 }, (_, sIdx) => ({
            toolName: 'run_command',
            detail: `cmd-${i}-${sIdx}`,
            args: { cmd: `echo ${i}-${sIdx}`, env: ['A=1', 'B=2'] },
            status: 'done',
            output: `out-${i}-${sIdx}-${'v'.repeat(400)}`,
          }));
          const blob = writeTraceBlobAtomic(tracesDir, JSON.stringify(steps), now);
          blobPaths.push(blob.blobPath);
          insMsg.run(
            `m-cas-${i}`,
            turnId,
            'delegate',
            now - (50 - i) * 1000,
            JSON.stringify({ stepsCasSha256: blob.sha256, stepsCount: steps.length }),
          );
        }
      });

      const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const feedRo = new FeedReadOnlyQueries(roCtx);

        const makeFeed = (): RoFeedItem[] =>
          recentTurnIds.map((turnId, idx) => ({
            seq: idx + 1,
            at: now - (50 - idx) * 1000,
            kind: 'report',
            from: 'w1',
            to: 'user',
            text: `report ${idx}`,
            ref: `ref-${idx}`,
            turnId,
          }));

        const feed1 = makeFeed();
        feedRo.attachTurnStepsAndReceipts(feed1);
        assert.equal(feed1.filter((f) => Array.isArray(f.steps) && f.steps.length === 8).length, 50);

        feed1[0]!.steps!.push({ injected: true });
        const step0 = feed1[0]!.steps![0] as { toolName: string; args: { cmd: string; env: string[] } };
        step0.toolName = 'MUTATED';
        step0.args.cmd = 'POISON';
        step0.args.env.push('X=1');

        db.raw.prepare(`UPDATE actors SET updated_at = ? WHERE id = 'w1'`).run(now + 5000);
        db.appendSyncAction('actor', 'w1', 'upsert', {}, now + 5000);

        const feed2 = makeFeed();
        const tAttach0 = performance.now();
        const cAttach0 = process.cpuUsage();
        feedRo.attachTurnStepsAndReceipts(feed2);
        const cAttach = process.cpuUsage(cAttach0);
        const attachCpuMs = (cAttach.user + cAttach.system) / 1000;
        const attachMs = performance.now() - tAttach0;

        assert.equal(feed2[0]!.steps!.length, 8, 'caller push must not mutate cached steps');
        const step0Fresh = feed2[0]!.steps![0] as { toolName: string; args: { cmd: string; env: string[] } };
        assert.equal(step0Fresh.toolName, 'run_command', 'caller object mutation must not corrupt cached steps');
        assert.equal(step0Fresh.args.cmd, 'echo 0-0', 'deep nested object mutation must not corrupt cached steps');
        assert.deepEqual(step0Fresh.args.env, ['A=1', 'B=2'], 'deep nested array mutation must not corrupt cached steps');
        assert.ok(attachCpuMs < 15, `expected warm attachTurnStepsAndReceipts (50 CAS turns on 20k table) < 15ms, got cpu=${attachCpuMs.toFixed(2)}ms wall=${attachMs.toFixed(2)}ms`);

        const tBoot0 = performance.now();
        const cBoot0 = process.cpuUsage();
        const boot = queryBootstrapRawSnapshot(roCtx.db, { actorSelectCols: roCtx.actorSelectCols });
        const cBoot = process.cpuUsage(cBoot0);
        const bootCpuMs = (cBoot.user + cBoot.system) / 1000;
        const bootMs = performance.now() - tBoot0;
        assert.equal(boot.issueRows.length, 25);
        assert.ok(bootCpuMs < 15, `expected queryBootstrapRawSnapshot < 15ms, got cpu=${bootCpuMs.toFixed(2)}ms wall=${bootMs.toFixed(2)}ms`);

        fs.unlinkSync(blobPaths[0]!);
        const feed3 = makeFeed().slice(0, 1);
        feedRo.attachTurnStepsAndReceipts(feed3);
        assert.equal(feed3[0]!.steps, undefined, 'unlinked CAS blob must be evicted cleanly');

        const overflowTurnIds: string[] = [];
        db.inTransaction(() => {
          const ins = db.raw.prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
             VALUES (?, 'w1', ?, 'assistant', 'assistant', 'lru', ?, ?)`,
          );
          for (let i = 0; i < 300; i += 1) {
            const tid = `turn-lru-${i}`;
            overflowTurnIds.push(tid);
            const blob = writeTraceBlobAtomic(tracesDir, JSON.stringify([{ step: i }]), now);
            ins.run(`m-lru-${i}`, tid, now + i, JSON.stringify({ stepsCasSha256: blob.sha256, stepsCount: 1 }));
          }
        });
        const lruFeed: RoFeedItem[] = overflowTurnIds.map((turnId, idx) => ({
          seq: 1000 + idx,
          at: now + idx,
          kind: 'report',
          from: 'w1',
          to: 'user',
          text: 'r',
          ref: `lru-${idx}`,
          turnId,
        }));
        feedRo.attachTurnStepsAndReceipts(lruFeed);
        assert.equal(lruFeed.filter((f) => Array.isArray(f.steps) && f.steps.length === 1).length, 300);

        const relTracesDir = path.relative(process.cwd(), tracesDir);
        const relCtx = new ReadOnlyStoreContext({ dbPath, tracesDir: relTracesDir });
        try {
          const relFeedRo = new FeedReadOnlyQueries(relCtx);
          const relFeedA = makeFeed().slice(1, 3);
          const relFeedB = makeFeed().slice(1, 3);
          relFeedRo.attachTurnStepsAndReceipts(relFeedA);
          relFeedRo.attachTurnStepsAndReceipts(relFeedB);
          assert.equal(relFeedA[0]!.steps?.length, 8);
          assert.equal(relFeedB[0]!.steps?.length, 8);
        } finally {
          relCtx.close();
        }
      } finally {
        roCtx.close();
      }
    } finally {
      db.close();
    }
  });

  it('maintains 100% export parity for gateway-overview-ro.ts', () => {
    assert.equal(overviewDirect.DEFAULT_SENTINEL_BUDGET_CENTS, DEFAULT_SENTINEL_BUDGET_CENTS);
    assert.equal(overviewDirect.isSentinelBudgetCents, isSentinelBudgetCents);
    assert.equal(overviewDirect.OverviewReadOnlyQueries, OverviewReadOnlyQueries);
    assert.equal(isSentinelBudgetCents(DEFAULT_SENTINEL_BUDGET_CENTS), true);
    assert.equal(isSentinelBudgetCents(500), false);
  });
});

describe('FeedReadOnlyQueries issue.closed feed mapping', () => {
  const { makeStoreEnv } = useTempDirs('leaf-i713-');

  it('preserves Owner-authored issue.closed with inboxKind in readUnifiedRecentFeed', () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-store-i713-replies-');
    const writer = openKernelDb(dbPath);
    try {
      const now = Date.now() - 10_000;
      writer.inTransaction(() => {
        const insActor = writer.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
        );
        insActor.run('agent1', 'root', 'Master', null, null, now);
        insActor.run('del-sim-w1', 'worker', 'Worker 1', 'agent1', 'proj1', now);
        insActor.run('del-sim-w2', 'worker', 'Worker 2', 'agent1', 'proj1', now);
        insActor.run('del-sim-w3', 'worker', 'Worker 3', 'agent1', 'proj1', now);

        writer.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
             VALUES ('I713', 713, 'Audit visibility', 'Body', 'doing', 1, 'agent1', NULL, ?, ?, '{}')`,
          )
          .run(now, now);

        const insInbox = writer.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, created_at)
           VALUES (?, ?, ?, 'I713', ?, 'normal', ?, ?, ?, ?)`,
        );

        let ts = now;
        const post = (
          target: string,
          sender: string,
          kind: string,
          payload: Record<string, unknown>,
          opts?: { seenAt?: number | null; deliverAt?: number },
        ) => {
          ts += 100;
          insInbox.run(
            target,
            sender,
            kind,
            JSON.stringify(payload),
            opts?.deliverAt ?? ts,
            ts,
            opts?.seenAt ?? null,
            ts,
          );
        };

        post('del-sim-w1', 'agent1', 'message', { text: 'LEAK_DISPATCH: agent1 -> worker' });
        post('del-sim-w1', 'agent1', 'delegate', { text: 'LEAK_DELEGATE: agent1 -> worker' });
        post('agent1', 'del-sim-w1', 'issue_say', { text: 'LEAK_WORKER_REPORT: worker -> agent1' });
        post('del-sim-w2', 'del-sim-w1', 'message', { text: 'LEAK_PEER: worker1 -> worker2' });
        post('del-sim-w1', 'del-sim-w3', 'issue_say', { text: 'LEAK_WORKER_SAY: worker3 -> worker1' });
        post('user', 'harness', 'alarm', { text: 'LEAK_ALARM' });
        post('user', 'harness', 'idle_sweep', { text: 'LEAK_IDLE_SWEEP' });
        post('user', 'harness', 'wait.satisfied', { text: 'LEAK_WAIT_SATISFIED' });
        post('user', 'system', 'settings.update', { text: 'LEAK_SETTINGS' });
        post('user', 'agent1', 'dream', { text: 'LEAK_DREAM' });
        post('user', 'agent1', 'compact', { text: 'LEAK_COMPACT' });
        post('user', 'system', 'memory.changed', { text: 'LEAK_MEM' });
        post('user', 'system', 'drain', { text: 'LEAK_DRAIN' });
        post('user', 'system', 'seen', { text: 'LEAK_SEEN' });
        post('agent1', 'user', 'issue.read', { text: 'LEAK_READ_ACK' });
        post('agent1', 'user', 'issue_say', { text: 'LEAK_CC', cc: 1 });
        post('user', 'agent1', 'message', { text: 'LEAK_FUTURE' }, { deliverAt: Date.now() + 3600_000 });

        post('agent1', 'user', 'issue_say', { text: 'KEEP_OWNER_CONSOLE' }, { seenAt: ts });
        post('agent1', 'im:feishu:ou_123', 'issue_say', { text: 'KEEP_OWNER_IM' });
        post('user', 'agent1', 'issue_say', { text: 'KEEP_AGENT_REPLY' });
        post('user', 'agent1', 'message', { text: 'KEEP_AGENT_QUIET', signal: 'quiet' });
        post('user', 'user', 'issue.closed', { status: 'done', summary: '' }, { seenAt: ts });
        post('user', 'agent1', 'issue.closed', { status: 'cancelled', summary: 'Cancelled by agent', text: 'Cancelled by agent' });
      });

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const feedRo = new FeedReadOnlyQueries(ctx);
        const feed = feedRo.readUnifiedRecentFeed(50, 'agent1');
        const ownerClose = feed.find((f) => f.inboxKind === 'issue.closed' && f.from === 'user');
        assert.ok(ownerClose, 'readUnifiedRecentFeed must preserve Owner-authored issue.closed with inboxKind');
        assert.equal(ownerClose.kind, 'event');
        assert.equal(ownerClose.status, 'done');
        assert.equal(ownerClose.text, '');
      } finally {
        ctx.close();
      }
    } finally {
      writer.close();
    }
  });

  it('mapInboxFeedRow preserves inboxKind and status for Owner-closed issue.closed rows instead of kind="user"', () => {
    const mapped = mapInboxFeedRow(
      {
        seq: 42,
        target_actor_id: 'user',
        sender_id: 'user',
        kind: 'issue.closed',
        ref_id: 'I713',
        feed_text: '',
        feed_about: null,
        feed_reply_to: null,
        feed_status: 'done',
        created_at: 1_765_000_000_000,
      },
      'agent1',
    );
    assert.equal(mapped.kind, 'event');
    assert.equal(mapped.inboxKind, 'issue.closed');
    assert.equal(mapped.status, 'done');
    assert.equal(mapped.from, 'user');
    assert.equal(mapped.about, 'I713');
  });

  it('P2-2 & P2-3: extractFeedText/mapInboxReplyRow fallback payload.summary and buildOwnerVisibleIssueRepliesWhere filters cancelled Owner rows', () => {
    assert.equal(extractFeedText({ status: 'done', summary: 'Summary-only close' }), 'Summary-only close');
    assert.equal(extractFeedText({ text: '', summary: 'Fallback summary' }), 'Fallback summary');
    assert.equal(extractFeedText({ text: '   ', summary: 'REAL_SUMMARY' }), 'REAL_SUMMARY');
    assert.equal(extractFeedText({ text: '\n\t ', body: ' ', message: '\t', summary: 'REAL_SUMMARY' }), 'REAL_SUMMARY');
    assert.equal(extractFeedText({ text: 'Primary text', summary: 'Secondary summary' }), 'Primary text');

    const reply = mapInboxReplyRow(
      {
        seq: 88,
        target_actor_id: 'user',
        sender_id: 'agent1',
        kind: 'issue.closed',
        ref_id: 'I713',
        payload: JSON.stringify({ status: 'done', summary: 'Summary-only close' }),
        read_urgency: 'normal',
        drained_at: 1_765_000_000_000,
        created_at: 1_765_000_000_000,
      },
      'agent1',
    );
    assert.equal(reply.id, 'inbox:88');
    assert.equal(reply.ref, 'inbox:88');
    assert.equal(reply.seq, 88);
    assert.equal(reply.text, 'Summary-only close');
    assert.equal(reply.kind, 'issue.closed');

    const { dbPath } = makeStoreEnv('leaf-store-i713-cancel-');
    const writer = openKernelDb(dbPath);
    try {
      const now = Date.now() - 5_000;
      writer.inTransaction(() => {
        const ins = writer.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES (?, ?, ?, 'I713', ?, 'normal', ?, ?, ?)`,
        );
        ins.run('agent1', 'user', 'issue_say', JSON.stringify({ text: 'ACTIVE_OWNER' }), now, now, now);
        ins.run('agent1', 'user', 'issue_say', JSON.stringify({ text: 'PENDING_OWNER' }), now + 60_000, null, now);
        ins.run('agent1', 'user', 'issue_say', JSON.stringify({ text: 'CANCELLED_OWNER_FLAG', cancelled: 1 }), now, now, now);
        ins.run('agent1', 'user', 'issue_say', JSON.stringify({ text: 'CANCELLED_OWNER_PRE_DUE' }), now + 60_000, now, now);
      });
      const whereParam = buildOwnerVisibleIssueRepliesWhere({ includeDeliverAtGate: true });
      const rows = writer.raw
        .prepare(`SELECT payload FROM inbox WHERE ${whereParam}`)
        .all('I713', Date.now()) as Array<{ payload: string }>;
      assert.equal(rows.length, 1);
      assert.equal(JSON.parse(rows[0]!.payload).text, 'ACTIVE_OWNER');
      writer.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
        VALUES ('user','root','issue.closed','I713',?, 'normal',?,?)`).run(
          JSON.stringify({ text: '', body: '', message: '', summary: 'Fallback summary' }), now, now);
      writer.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
        VALUES ('user','root','issue.closed','I713',?, 'normal',?,?)`).run(
          JSON.stringify({ text: '   ', body: '\t\n', message: ' ', summary: 'REAL_SUMMARY' }), now, now);
      const feed = writer.raw.prepare(`SELECT ${FEED_INBOX_SELECT} FROM inbox WHERE ${FEED_INBOX_WHERE} ORDER BY seq`).all();
      assert.deepEqual(feed.map((row) => row.feed_text), ['ACTIVE_OWNER', 'Fallback summary', 'REAL_SUMMARY']);
    } finally {
      writer.close();
    }
  });

  it('queryNextScheduledOwnerInboxDeliverAt covers future Owner issue messages and main-thread messages while ignoring internal/cancelled rows', () => {
    const { dbPath } = makeStoreEnv('leaf-store-i713-ttl-');
    const writer = openKernelDb(dbPath);
    try {
      const now = 1_765_000_000_000;
      const ins = writer.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?)`,
      );
      writer.inTransaction(() => {
        ins.run('agent1', 'del-sim-w1', 'message', 'I713', JSON.stringify({ text: 'INTERNAL' }), now + 1000, null, now);
        ins.run('agent1', 'user', 'issue_say', 'I713', JSON.stringify({ text: 'CANCELLED', cancelled: 1 }), now + 1500, null, now);
        ins.run('agent1', 'user', 'issue_say', 'I713', JSON.stringify({ text: 'PRE_DUE_CANCELLED' }), now + 1600, now + 500, now);
        ins.run('agent1', 'user', 'issue_say', 'I713', JSON.stringify({ text: 'FUTURE_OWNER_ISSUE' }), now + 5000, null, now);
        ins.run('user', 'agent1', 'message', null, JSON.stringify({ text: 'FUTURE_MAIN_AI' }), now + 3000, null, now);
      });

      assert.equal(queryNextScheduledOwnerInboxDeliverAt(writer.raw, now, 'I713'), now + 5000);
      assert.equal(queryNextScheduledOwnerInboxDeliverAt(writer.raw, now), now + 3000);
      assert.equal(queryNextScheduledOwnerInboxDeliverAt(writer.raw, now + 3000), now + 5000);
      assert.equal(queryNextScheduledOwnerInboxDeliverAt(writer.raw, now + 5000, 'I713'), null);
      assert.equal(queryNextScheduledOwnerInboxDeliverAt(writer.raw, now + 5000), null);

      ins.run('agent1', 'im:feishu:ou_1', 'message', null, JSON.stringify({ text: 'FUTURE_MAIN_OWNER' }), now + 8000, null, now);
      assert.equal(queryNextScheduledOwnerInboxDeliverAt(writer.raw, now + 5000), now + 8000);
      assert.equal(queryNextScheduledOwnerInboxDeliverAt(writer.raw, now + 5000, 'I713'), null);
    } finally {
      writer.close();
    }
  });

  it('Astra P2 #4: queryOwnerLeftRail separates timeline activity from pending eligibility (closed issues & issue.closed stay in recent; legacy DB without console_seen_at works cleanly)', () => {
    const { dir, dbPath } = makeStoreEnv('leaf-store-p2-rail-');
    const legacyDbPath = path.join(dir, 'legacy.db');
    const writer = openKernelDb(dbPath);
    try {
      const now = 1_765_100_000_000;
      writer.inTransaction(() => {
        const insIssue = writer.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, owner_exposed_at, meta)
           VALUES (?, ?, ?, '', ?, 2, 'agent1', ?, ?, ?, ?, '{}')`,
        );
        insIssue.run('I9001', 9001, 'Closed done with unseen issue.closed', 'done', 'user', now, now, now);
        insIssue.run('I9002', 9002, 'Reopened after issue.closed', 'doing', 'user', now, now, now);
        insIssue.run('I9003', 9003, 'Open with real AI reply', 'doing', 'user', now, now, now);

        writer.raw
          .prepare(
            `INSERT INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, tab_seen_json, updated_at, starred)
             VALUES ('I9001', 0, 0, 1, '{}', ?, 0)`,
          )
          .run(now);
        const insInbox = writer.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, created_at)
           VALUES ('user', 'agent1', ?, ?, ?, 'normal', ?, ?, NULL, ?)`,
        );
        const close9001 = insInbox.run('issue.closed', 'I9001', JSON.stringify({ status: 'done', summary: 'Done' }), now + 5000, now + 5000, now + 5000);
        insInbox.run('issue.closed', 'I9002', JSON.stringify({ status: 'cancelled', summary: 'Old cancel' }), now + 2000, now + 2000, now + 2000);
        insInbox.run('issue_say', 'I9003', JSON.stringify({ text: 'Real open update' }), now + 1000, now + 1000, now + 1000);

        writer.raw
          .prepare(
            `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
             VALUES (?, 'I9001', 1, 'agent1', 'Stale open req on closed issue', ?)`,
          )
          .run(Number(close9001.lastInsertRowid), now + 5000);
      });

      assert.notEqual(ownerVisibleAiInboxSqlPredicate('ib'), ownerPendingEligibleAiInboxSqlPredicate('ib'));
      const rail = queryOwnerLeftRail(writer.raw, { nowMs: now + 10_000 });

      assert.deepEqual(rail.pending.map((i) => i.id), ['I9003']);
      assert.equal(rail.counts.pending, 1);
      assert.equal(rail.counts.pendingUnread, 1);
      assert.equal(rail.counts.unread, 1);

      assert.deepEqual(rail.recent.map((i) => i.id), ['I9001', 'I9002']);
      const item9001 = rail.recent[0]!;
      assert.equal(item9001.section, 'recent');
      assert.equal(item9001.attentionKind, null);
      assert.equal(item9001.isUnread, false);
      assert.equal(item9001.manualUnread, false);
      assert.equal(item9001.openRequestCount, 0);
      assert.equal(item9001.lastActivityAt, now + 5000, 'issue.closed remains timeline-visible for recent ordering');

      const item9002 = rail.recent[1]!;
      assert.equal(item9002.latestVisibleSeq, 0, 'historical issue.closed must not inflate latestVisibleSeq on reopened issue');
      assert.equal(item9002.isUnread, false);
      assert.equal(item9002.lastActivityAt, now + 2000);

      const legacy = new DatabaseSync(legacyDbPath);
      try {
        legacy.exec(`
          CREATE TABLE issues (id TEXT PRIMARY KEY, num INTEGER NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, priority INTEGER NOT NULL, project_id TEXT, assignee_id TEXT, defer_until INTEGER, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, owner_exposed_at INTEGER, meta TEXT NOT NULL DEFAULT '{}');
          CREATE TABLE inbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, target_actor_id TEXT NOT NULL, sender_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT, payload TEXT NOT NULL DEFAULT '{}', deliver_at INTEGER NOT NULL, drained_at INTEGER, created_at INTEGER NOT NULL);
        `);
        legacy.prepare(`INSERT INTO issues VALUES ('I1', 1, 'Legacy open', 'doing', 2, NULL, 'agent1', NULL, 'user', ?, ?, ?, '{}')`).run(now, now, now);
        legacy.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at) VALUES ('user', 'agent1', 'issue_say', 'I1', '{"text":"hi"}', ?, NULL, ?)`).run(now + 1000, now);
        const legacyRail = queryOwnerLeftRail(legacy, { nowMs: now + 2000 });
        assert.deepEqual(legacyRail.pending.map((i) => i.id), ['I1']);
        assert.equal(legacyRail.pending[0]!.isUnread, true);
      } finally {
        legacy.close();
      }
    } finally {
      writer.close();
    }
  });

  it('retains read plain-text AI->user posted issues in recent while excluding pure internal, quiet/cc, and 0-msg exposed closes', () => {
    const { dbPath } = makeStoreEnv('leaf-store-plain-user-post-recent-');
    const writer = openKernelDb(dbPath);
    try {
      const now = 1_765_200_000_000;
      let plainSeq = 0;
      writer.inTransaction(() => {
        const insIssue = writer.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, owner_exposed_at, meta)
           VALUES (?, ?, ?, '', ?, 2, 'agent1', ?, ?, ?, ?, ?)`,
        );
        const insInbox = writer.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, created_at)
           VALUES (?, 'agent1', ?, ?, ?, 'normal', ?, ?, ?, ?)`,
        );
        const insClose = writer.raw.prepare(
          `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, created_at)
           VALUES (?, 'done', '', 'agent1', ?)`,
        );

        // 1. AI-created closed issue with plain-text `issue_say` posted to `user` (no deliverable, no owner_requests, no owner reply)
        insIssue.run('I9101', 9101, 'Plain-text posted delivery', 'done', 'agent1', now, now + 2000, now + 1000, JSON.stringify({ closedUnread: true }));
        plainSeq = Number(
          insInbox.run('user', 'issue_say', 'I9101', JSON.stringify({ text: '纯文字交付结果已就绪' }), now + 1000, now + 1000, null, now + 1000).lastInsertRowid,
        );
        insInbox.run('user', 'issue.closed', 'I9101', JSON.stringify({ status: 'done', summary: '' }), now + 2000, now + 2000, null, now + 2000);
        insClose.run('I9101', now + 2000);

        // 2. Pure internal issue (owner_exposed_at NULL, worker-only comment, closed)
        insIssue.run('I9102', 9102, 'Pure internal task', 'done', 'agent1', now, now + 2500, null, '{}');
        insInbox.run('worker1', 'issue_say', 'I9102', JSON.stringify({ text: 'Internal handoff' }), now + 1500, now + 1500, null, now + 1500);
        insClose.run('I9102', now + 2500);

        // 3. Exposed AI issue with only quiet/cc user rows (no normal user post)
        insIssue.run('I9103', 9103, 'Quiet and CC only', 'done', 'agent1', now, now + 3000, now + 500, '{}');
        insInbox.run('user', 'issue_say', 'I9103', JSON.stringify({ text: 'Quiet note', signal: 'quiet' }), now + 1200, now + 1200, null, now + 1200);
        insInbox.run('user', 'issue_say', 'I9103', JSON.stringify({ text: 'CC note', cc: true }), now + 1300, now + 1300, null, now + 1300);
        insClose.run('I9103', now + 3000);

        // 4. Exposed 0-message AI issue closed with synthetic issue.closed only
        insIssue.run('I9104', 9104, 'Zero-msg exposed close', 'done', 'agent1', now, now + 3500, now + 600, '{}');
        insInbox.run('user', 'issue.closed', 'I9104', JSON.stringify({ status: 'done', summary: '' }), now + 3500, now + 3500, null, now + 3500);
        insClose.run('I9104', now + 3500);
      });

      // Before read: only I9101 surfaces in pending; none of the excluded cases appear
      const before = queryOwnerLeftRail(writer.raw, { nowMs: now + 5000 });
      assert.deepEqual(before.pending.map((i) => i.id), ['I9101']);
      assert.equal(before.pending[0]!.attentionKind, 'unread');
      assert.deepEqual(before.recent.map((i) => i.id), []);

      // Simulate Owner reading I9101 (clearing closedUnread and advancing last_read_seq)
      writer.inTransaction(() => {
        writer.raw.prepare(`UPDATE issues SET meta = '{}' WHERE id = 'I9101'`).run();
        writer.raw
          .prepare(
            `INSERT INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, starred, tab_seen_json, updated_at)
             VALUES ('I9101', ?, ?, 0, 0, '{}', ?)`,
          )
          .run(plainSeq, now + 4000, now + 4000);
      });

      const after = queryOwnerLeftRail(writer.raw, { nowMs: now + 6000 });
      assert.deepEqual(after.pending.map((i) => i.id), []);
      assert.deepEqual(after.recent.map((i) => i.id), ['I9101']);
      assert.equal(after.recent[0]!.isUnread, false);
      assert.equal(after.recent[0]!.attentionKind, null);
      assert.equal(after.recent[0]!.lastActivityAt, now + 2000, 'recent ordering reflects delivery/close timestamp');
    } finally {
      writer.close();
    }
  });
});

describe('Feed ordering, delayed delivery cursor & filtered history pagination', () => {
  it('skips the internal tail and rechecks actor and inbox visibility on every history projection', (t) => {
    const db = createInMemorySchemaDb();
    t.after(() => db.close());
    db.exec(`
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<25000)
      INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta)
      SELECT 'm'||x, 'root', 'user',
        CASE x%6 WHEN 0 THEN 'assistant' WHEN 1 THEN 'user' WHEN 2 THEN 'tool'
          WHEN 3 THEN 'delegate' WHEN 4 THEN 'message' ELSE 'note' END,
        'internal', x, '{"senderId":"worker","inboxKind":"user_message","to":"root"}' FROM n;
      INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES
        ('bad','root','user','user','malformed',1,'{'),
        ('system','root','user','user','synthetic',1,'{"senderId":"owner","inboxKind":"alarm"}');
    `);
    const ctx = new ReadOnlyStoreContext({ dbPath: ':memory:', tracesDir: '', db });
    const feed = new FeedReadOnlyQueries(ctx);
    const slim = { scope: 'main' as const, includeSteps: false };
    const recent = () => feed.readUnifiedRecentFeed(50, 'root').map(item => item.ref);
    const plan = explainPlan(db, ctx.stmtMaxHistFeedRowid.sourceSQL).join('\n');
    assert.match(plan, /SEARCH messages_meta USING INDEX idx_messages_feed_rowid/);
    assert.doesNotMatch(plan, /SCAN messages_meta|TEMP B-TREE/i);
    assert.equal(db.prepare(`SELECT count(*) AS n FROM messages_meta INDEXED BY idx_messages_feed_rowid
      WHERE ${FEED_HIST_CONTENT_WHERE}`).get()!.n, 0);
    assert.equal(ctx.getLatestFeedSeq(), 0);
    assert.deepEqual(recent(), []);
    assert.deepEqual(feed.readFeedBefore(INBOX_SEQ_BASE, 50, 'root', slim), { feed: [], more: false });

    // Backfill low rowids with regressing timestamps without advancing the
    // messages_meta watermark. The direct report also carries inline steps.
    db.exec(`
      UPDATE messages_meta SET kind='say', summary='first', created_at=20 WHERE rowid=1;
      UPDATE messages_meta SET kind='message', meta='{"kind":"report","steps":["one"]}' WHERE rowid=2;
      UPDATE messages_meta SET kind='input', meta='{"about":"I1"}' WHERE rowid=3;
      UPDATE messages_meta SET kind='user', actor_id='root-2',
        meta='{"senderId":" IM:Owner ","inboxKind":"user_message","inboxSeq":1}' WHERE rowid=4;
    `);
    assert.equal(ctx.getLatestFeedSeq(), 3);
    assert.deepEqual(recent(), ['m1', 'm2', 'm3']);
    db.exec("INSERT INTO actors(id,kind,name,status,updated_at) VALUES ('root-2','worker','Worker','idle',1)");
    assert.equal(ctx.getLatestFeedSeq(), 3);
    db.exec("UPDATE actors SET kind='root', name='Root 2' WHERE id='root-2'");
    assert.equal(ctx.getLatestFeedSeq(), 4);
    assert.deepEqual(recent(), ['m1', 'm2', 'm3', 'm4']);
    const page = feed.readUnifiedRecentFeed(50, 'root', undefined, slim);
    assert.deepEqual(page.map(item => item.seq), [1, 2, 4]);
    assert.equal(page[1]!.steps, undefined);
    assert.deepEqual(feed.readUnifiedRecentFeed(50, 'root')[1]!.steps, ['one']);

    db.exec(`INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at)
      VALUES ('root-2','user','user_message','{"text":"original"}',1,1)`);
    assert.deepEqual(recent(), ['m1', 'm2', 'm3', 'inbox:1']);
    const before = feed.readFeedBefore(INBOX_SEQ_BASE + 1, 1, 'root', slim);
    assert.deepEqual(before.feed.map(item => item.seq), [2]);
    assert.equal(before.more, true);
    const after = feed.readFeedAfter(1, 2, 'root', slim);
    assert.deepEqual(after.feed.map(item => item.seq), [2, INBOX_SEQ_BASE + 1]);
    assert.equal(after.at, INBOX_SEQ_BASE + 1);
    assert.equal(after.more, false);
    db.exec('DELETE FROM inbox WHERE seq=1');
    assert.deepEqual(recent(), ['m1', 'm2', 'm3', 'm4']);
  });

  it('omits inline steps and skips turn queries while preserving receipts and cursors', (t) => {
    const db = createInMemorySchemaDb();
    t.after(() => db.close());
    db.exec(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta) VALUES
      ('old', 'root', NULL, 'user', 'input', 'older', 1, '{}'),
      ('inline', 'root', NULL, 'assistant', 'message', 'legacy', 2, '{"to":"user","steps":["inline"]}'),
      ('trace', 'root', 't1', 'assistant', 'assistant', 'internal', 3, '{"steps":["joined"]}');
      INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at) VALUES
      ('root', 'user', 'message', '{"text":"request"}', 4, 4),
      ('user', 'root', 'message', '{"text":"answer","turnId":"t1"}', 5, 5)`);
    const feed = new FeedReadOnlyQueries(new ReadOnlyStoreContext({ dbPath: ':memory:', tracesDir: '', db }));
    const prepare = t.mock.method(db, 'prepare');
    const turnReads = () => prepare.mock.calls.filter(c => c.arguments[0] === turnStepsSql(1)).length;
    const opts = { scope: 'main' as const, includeSteps: false };
    const before = feed.readFeedBefore(INBOX_SEQ_BASE + 3, 3, 'root', opts);
    const after = feed.readFeedAfter(1, 3, 'root', opts);
    assert.equal(turnReads(), 0);
    assert.equal(before.more, true);
    assert.deepEqual(before.feed.map(item => item.ref), ['inline', 'inbox:1', 'inbox:2']);
    assert.equal(before.feed[1]!.receipt?.readerName, 'Master');
    assert.equal(before.feed[2]!.turnId, 't1');
    assert.ok(before.feed.every(item => !('steps' in item)));
    assert.deepEqual(after.feed, before.feed);
    const full = feed.readFeedAfter(1, 3, 'root');
    assert.equal(turnReads(), 1);
    assert.deepEqual(full.feed.map(item => item.steps), [['inline'], undefined, ['joined']]);
    assert.deepEqual(after, { ...full, feed: full.feed.map(({ steps, ...rest }) => rest) });
  });

  it('keeps strictly ascending seq order across same-ms, regressed timestamps, and mixed inbox (< limit)', () => {
    const db = createInMemorySchemaDb();
    try {
      const insMsg = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'root', 'user', 'input', ?, ?, '{}')`,
      );
      for (let i = 1; i <= 4; i += 1) {
        insMsg.run(`same-ms-${i}`, `msg ${i}`, 100);
      }

      const ctx = new ReadOnlyStoreContext({ dbPath: ':memory:', tracesDir: '', db });
      const feedRo = new FeedReadOnlyQueries(ctx);

      const recent2 = feedRo.readUnifiedRecentFeed(2, 'root');
      assert.deepEqual(
        recent2.map((i) => i.seq),
        [3, 4],
        'same-ms initial page must return newest rowids in ascending seq order',
      );
      assert.equal(feedRo.resolveFeedCursorAt(recent2), 4);

      const before3 = feedRo.readFeedBefore(3, 2, 'root');
      assert.deepEqual(before3.feed.map((i) => i.seq), [1, 2]);
      assert.equal(before3.more, false);

      const after4Empty = feedRo.readFeedAfter(4, 2, 'root');
      assert.deepEqual(after4Empty.feed, []);
      assert.equal(after4Empty.at, 4);

      insMsg.run('regressed-5', 'msg 5 (earlier ts)', 50);
      db.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
         VALUES ('user', 'root', 'issue_say', 'I1', ?, 80, 80)`,
      ).run(JSON.stringify({ text: 'inbox reply 1' }));

      const mixed = feedRo.readUnifiedRecentFeed(3, 'root');
      assert.deepEqual(mixed.map((i) => i.seq), [4, 5, INBOX_SEQ_BASE + 1]);
      assert.equal(feedRo.resolveFeedCursorAt(mixed), INBOX_SEQ_BASE + 1);

      const back1 = feedRo.readFeedBefore(mixed[0]!.seq, 2, 'root');
      assert.deepEqual(back1.feed.map((i) => i.seq), [2, 3]);
      assert.equal(back1.more, true);
      const back2 = feedRo.readFeedBefore(back1.feed[0]!.seq, 2, 'root');
      assert.deepEqual(back2.feed.map((i) => i.seq), [1]);
      assert.equal(back2.more, false);

      const visited: number[] = [];
      let cursor = 0;
      for (let guard = 0; guard < 10; guard += 1) {
        const page = feedRo.readFeedAfter(cursor, 2, 'root');
        for (const item of page.feed) visited.push(item.seq);
        cursor = page.at;
        if (!page.more) break;
      }
      assert.deepEqual(visited, [1, 2, 3, 4, 5, INBOX_SEQ_BASE + 1]);
    } finally {
      db.close();
    }
  });

  for (const start of [0, INBOX_SEQ_BASE + 1, 'recent'] as const) {
    it(`catches up exactly once when a reply falls due during mapping (start=${start})`, (t) => {
      const db = createInMemorySchemaDb();
      try {
        const created = 1_700_000_000_000;
        let now = created;
        t.mock.method(Date, 'now', () => now);
        db.function('unixepoch', (_mode) => now / 1000);
        const insert = db.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
           VALUES ('user', 'root', 'issue_say', ?, ?, ?)`,
        );
        const prior = start === INBOX_SEQ_BASE + 1 ? 1 : 0;
        if (prior) insert.run('{"text":"previous"}', created, created);
        insert.run('{"text":"scheduled"}', created + 50, created);
        insert.run('{"text":"immediate"}', created, created);
        const ctx = new ReadOnlyStoreContext({ dbPath: ':memory:', tracesDir: '', db });
        const feedRo = new FeedReadOnlyQueries(ctx, () => {
          now = created + 100;
          return [];
        });

        const page = start === 'recent' ? null : feedRo.readFeedAfter(start, 10, 'root');
        const feed = page?.feed ?? feedRo.readUnifiedRecentFeed(10, 'root');
        assert.deepEqual(feed.map((item) => item.seq), [INBOX_SEQ_BASE + prior + 2]);
        const at = page?.at ?? feedRo.resolveFeedCursorAt(feed);
        const next = feedRo.readFeedAfter(at, 10, 'root');
        assert.deepEqual(next.feed.map((item) => item.seq), [INBOX_SEQ_BASE + prior + 1]);
        assert.deepEqual(feedRo.readFeedAfter(next.at, 10, 'root').feed, []);
      } finally {
        db.close();
      }
    });
  }

  it('delivers shadowed scheduled replies exactly once on after catch-up without leaking pre-due or cancelled items', async () => {
    const db = createInMemorySchemaDb();
    try {
      const cPlain2 = encodeFeedInboxCursor(2, 0);
      const cDelayed2_1 = encodeFeedInboxCursor(2, 1);
      const cDelayed2_2 = encodeFeedInboxCursor(2, 2);
      const cPlain3 = encodeFeedInboxCursor(3, 0);
      assert.equal(cPlain2, INBOX_SEQ_BASE + 2);
      assert.ok(cDelayed2_1 >= DELAYED_FEED_CURSOR_TAG);
      assert.deepEqual(decodeFeedCursor(cDelayed2_1), {
        kind: 'inbox',
        rowid: INBOX_SEQ_BASE,
        inboxSeq: 2,
        delayedRank: 1,
        seqPart: INBOX_SEQ_BASE + 2,
      });
      assert.ok(compareCursors(cPlain2, cDelayed2_1) < 0);
      assert.ok(compareCursors(cDelayed2_1, cDelayed2_2) < 0);
      assert.ok(compareCursors(cDelayed2_2, cPlain3) < 0);

      const now = Date.now();
      const insInbox = db.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
         VALUES ('user', 'root', 'issue_say', 'I1', ?, ?, ?, ?)`,
      );
      insInbox.run(JSON.stringify({ text: 'scheduled reply 1' }), now + 90, null, now);
      insInbox.run(JSON.stringify({ text: 'cancelled drained reply' }), now + 90, now + 10, now);
      insInbox.run(JSON.stringify({ text: 'cancelled payload reply', cancelled: true }), now + 90, null, now);
      insInbox.run(JSON.stringify({ text: 'immediate reply 4' }), now, null, now);

      const ctx = new ReadOnlyStoreContext({ dbPath: ':memory:', tracesDir: '', db });
      const feedRo = new FeedReadOnlyQueries(ctx);

      const boot = feedRo.readUnifiedRecentFeed(20, 'root');
      assert.deepEqual(boot.map((i) => i.seq), [INBOX_SEQ_BASE + 4]);
      const bootAt = feedRo.resolveFeedCursorAt(boot);
      assert.equal(bootAt, INBOX_SEQ_BASE + 4);
      assert.equal(ctx.getLatestFeedSeq(), INBOX_SEQ_BASE + 4);
      const beforeDueDelta = feedRo.readFeedAfter(bootAt, 20, 'root');
      assert.deepEqual(beforeDueDelta.feed, []);
      assert.equal(beforeDueDelta.at, bootAt);

      await sleep(120);
      db.prepare(`UPDATE inbox SET delivered_at = ? WHERE seq = 1`).run(Date.now());

      const latestAfterDue = ctx.getLatestFeedSeq();
      assert.ok(
        compareCursors(bootAt, latestAfterDue) < 0,
        'getLatestFeedSeq must advance when shadowed scheduled reply becomes due',
      );

      const dueDelta = feedRo.readFeedAfter(bootAt, 20, 'root');
      assert.deepEqual(dueDelta.feed.map((i) => i.seq), [INBOX_SEQ_BASE + 1]);
      assert.equal(dueDelta.more, false);
      assert.ok(compareCursors(bootAt, dueDelta.at) < 0);

      const secondRead = feedRo.readFeedAfter(dueDelta.at, 20, 'root');
      assert.deepEqual(secondRead.feed, []);
      assert.equal(secondRead.at, dueDelta.at);

      const now2 = Date.now();
      insInbox.run(JSON.stringify({ text: 'immediate reply 5' }), now2, null, now2);
      const nextDelta = feedRo.readFeedAfter(dueDelta.at, 20, 'root');
      assert.deepEqual(nextDelta.feed.map((i) => i.seq), [INBOX_SEQ_BASE + 5]);
      assert.equal(nextDelta.at, INBOX_SEQ_BASE + 5);
    } finally {
      db.close();
    }
  });

  it('crosses >10,000 filtered context: and JS-filtered inputs without false more=false or skipping visible history into inbox', () => {
    const db = createInMemorySchemaDb();
    try {
      const insMsg = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'root', 'user', 'input', ?, ?, '{}')`,
      );
      db.exec('BEGIN');
      insMsg.run('vis-1', 'first visible message', 1000);
      for (let i = 1; i <= 10_000; i += 1) {
        insMsg.run(`ctx-${i}`, 'context: test', 1000 + i);
      }
      insMsg.run('vis-2', 'second visible message', 20_000);
      for (let i = 1; i <= 10_001; i += 1) {
        insMsg.run(`agent-exit-${i}`, `agent${i} exited cleanly`, 20_000 + i);
      }
      insMsg.run('vis-3', 'third visible message', 40_000);
      db.exec('COMMIT');

      db.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
         VALUES ('user', 'root', 'issue_say', 'I1', ?, 50000, 50000)`,
      ).run(JSON.stringify({ text: 'visible inbox message' }));

      const ctx = new ReadOnlyStoreContext({ dbPath: ':memory:', tracesDir: '', db });
      const feedRo = new FeedReadOnlyQueries(ctx);

      const bCtx = feedRo.readFeedBefore(10_002, 10, 'root');
      assert.deepEqual(bCtx.feed.map((i) => i.seq), [1]);
      assert.equal(bCtx.more, false);

      const bJs = feedRo.readFeedBefore(20_004, 1, 'root');
      assert.deepEqual(bJs.feed.map((i) => i.seq), [10_002]);
      assert.equal(bJs.more, true);

      const a1 = feedRo.readFeedAfter(1, 1, 'root');
      assert.deepEqual(a1.feed.map((i) => i.seq), [10_002]);
      assert.equal(a1.at, 10_002);
      assert.equal(a1.more, true);

      const a2 = feedRo.readFeedAfter(10_002, 1, 'root');
      assert.deepEqual(a2.feed.map((i) => i.seq), [20_004]);
      assert.equal(a2.at, 20_004);
      assert.equal(a2.more, true);

      const a3 = feedRo.readFeedAfter(20_004, 10, 'root');
      assert.deepEqual(a3.feed.map((i) => i.seq), [INBOX_SEQ_BASE + 1]);
      assert.equal(a3.at, INBOX_SEQ_BASE + 1);
      assert.equal(a3.more, false);

      const allForward = feedRo.readFeedAfter(0, 50, 'root');
      assert.deepEqual(allForward.feed.map((i) => i.seq), [1, 10_002, 20_004, INBOX_SEQ_BASE + 1]);
      assert.equal(
        allForward.feed.some((i) => i.text.startsWith('context:') || i.text.includes('exited cleanly')),
        false,
      );
    } finally {
      db.close();
    }
  });

  it('reads past 200, rechecks changed history, and paginates past noise bursts on a legacy schema', () => {
    const { dir, dbPath, tracesDir, rw } = createFullStoreFixture('leaf-feed-p2-9-');
    try {
      const now = 1_776_000_000_000;
      rw.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`).run(now);
      rw.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES ('w1', 'worker', 'Worker', 'root', 'idle', ?)`).run(now);

      const insMsg = rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      // 1. Insert 250 valid historical feed items
      rw.exec('BEGIN');
      for (let i = 1; i <= 250; i += 1) {
        insMsg.run(`say-${i}`, 'root', 'assistant', 'say', `Say #${i}`, now + i, '{}');
      }
      rw.exec('COMMIT');

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const feedRo = new FeedReadOnlyQueries(ctx);
        // Request a larger page than the former 200-row cache.
        const first50 = feedRo.readUnifiedRecentFeed(50, 'root');
        assert.equal(first50.length, 50);
        const next240 = feedRo.readUnifiedRecentFeed(240, 'root');
        assert.equal(next240.length, 240);
        assert.equal(next240[0]?.ref, 'say-11');
        assert.equal(next240[239]?.ref, 'say-250');

        // 2. Insert a worker input + internal message (not matching FEED_HIST_WHERE) and emit sync_actions
        insMsg.run('worker-input-leak', 'w1', 'user', 'input', 'Secret worker input', now + 50, '{}');
        insMsg.run('internal-msg-leak', 'w1', 'assistant', 'message', 'Internal peer msg', now + 51, JSON.stringify({ to: 'w2' }));
        // Put rowid <= lastRowid via sync_actions referencing an existing non-feed row:
        rw.prepare(`UPDATE messages_meta SET actor_id = 'w1', kind = 'input' WHERE id = 'say-249'`).run();
        rw.prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'message', 'say-249', 'upsert', '{}')`).run(now + 300);
        rw.prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'message', 'worker-input-leak', 'upsert', '{}')`).run(now + 301);
        rw.prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'message', 'internal-msg-leak', 'upsert', '{}')`).run(now + 302);

        const afterSync = feedRo.readUnifiedRecentFeed(240, 'root');
        const refs = new Set(afterSync.map((i) => i.ref));
        assert.equal(refs.has('say-249'), false, 'mutated row no longer matching FEED_HIST_WHERE must be evicted');
        assert.equal(refs.has('worker-input-leak'), false);
        assert.equal(refs.has('internal-msg-leak'), false);

        // 3. Noise burst between valid feed items: readFeedBefore & readFeedAfter must advance cursorRowid past noise
        rw.exec('BEGIN');
        for (let i = 1; i <= 150; i += 1) {
          insMsg.run(`noise-${i}`, 'root', 'user', 'input', `[harness] heartbeat #${i}`, now + 1000 + i, '{}');
        }
        insMsg.run('say-after-noise-1', 'root', 'assistant', 'say', 'After noise 1', now + 2001, '{}');
        insMsg.run('say-after-noise-2', 'root', 'assistant', 'say', 'After noise 2', now + 2002, '{}');
        rw.exec('COMMIT');

        const afterNoise2Rowid = Number(
          (rw.prepare(`SELECT rowid FROM messages_meta WHERE id = 'say-after-noise-2'`).get() as { rowid: number }).rowid,
        );
        const beforeRes = feedRo.readFeedBefore(afterNoise2Rowid, 4, 'root');
        assert.equal(beforeRes.feed.length, 4);
        assert.equal(beforeRes.more, true);
        assert.equal(beforeRes.feed[3]?.ref, 'say-after-noise-1');
        assert.equal(beforeRes.feed[2]?.ref, 'say-250');

        const say250Rowid = Number(
          (rw.prepare(`SELECT rowid FROM messages_meta WHERE id = 'say-250'`).get() as { rowid: number }).rowid,
        );
        const afterRes = feedRo.readFeedAfter(say250Rowid, 2, 'root');
        assert.equal(afterRes.feed.length, 2);
        assert.equal(afterRes.more, false);
        assert.deepEqual(afterRes.feed.map((i) => i.ref), ['say-after-noise-1', 'say-after-noise-2']);

        // 4. User inbox rows carry clientMutationId across recent and paginated before-feed reads
        rw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, created_at) VALUES ('root', 'user', 'user_message', ?, 'now', ?)`)
          .run(JSON.stringify({ text: '幂等历史测试', clientMutationId: 'cmid-i5130-hist-1' }), now + 3000);
        rw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, created_at) VALUES ('root', 'user', 'user_message', ?, 'now', ?)`)
          .run(JSON.stringify({ text: '更新一条', clientMutationId: 'cmid-i5130-hist-2' }), now + 3001);
        const recentWithCmid = feedRo.readUnifiedRecentFeed(10, 'root');
        const newerItem = recentWithCmid.find((i) => i.text === '更新一条');
        assert.equal(newerItem?.clientMutationId, 'cmid-i5130-hist-2');
        const olderPage = feedRo.readFeedBefore(newerItem!.seq, 5, 'root');
        assert.equal(olderPage.feed.find((i) => i.text === '幂等历史测试')?.clientMutationId, 'cmid-i5130-hist-1');
      } finally {
        ctx.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('agents batch cache invalidation', () => {
  const { makeStoreEnv } = useTempDirs('leaf-agents-batch-cache-');

  it('invalidates a changed actor across disjoint groups and the full list', () => {
    const { dbPath, tracesDir } = makeStoreEnv();
    const kernelDb = openKernelDb(dbPath);
    const now = 1_800_000_000_000;
    const insertActor = kernelDb.raw.prepare(
      `INSERT INTO actors
         (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, 'worker', ?, NULL, NULL, 'idle', 'test-model', '/tmp', 0, 0, ?)`,
    );
    const insertMessage = kernelDb.raw.prepare(
      `INSERT INTO messages_meta
         (id, actor_id, role, kind, summary, created_at, meta)
       VALUES (?, ?, 'assistant', 'assistant', ?, ?, '{}')`,
    );

    try {
      kernelDb.inTransaction(() => {
        for (const group of ['alpha', 'beta']) {
          for (let i = 1; i <= 17; i += 1) {
            const actorId = `${group}${i}`;
            insertActor.run(actorId, actorId, now + i);
            insertMessage.run(`m-${actorId}`, actorId, `summary ${actorId}`, now + i);
          }
        }
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const warmed = store.listAgents({ limit: 100 });
        assert.equal(warmed.agents.length, 34);
        assert.equal(warmed.agents.find((agent) => agent.id === 'beta1')?.requests, 1);

        kernelDb.raw
          .prepare(
            `INSERT INTO messages_meta
               (id, actor_id, role, kind, summary, created_at, meta)
             VALUES ('m-beta1-new', 'beta1', 'assistant', 'assistant', 'new summary', ?, '{}')`,
          )
          .run(now + 10_000);

        const alpha = store.listAgents({ q: 'alpha', limit: 100 });
        assert.equal(alpha.agents.length, 17);

        const beta = store.listAgents({ q: 'beta', limit: 100 });
        const beta1 = beta.agents.find((agent) => agent.id === 'beta1');
        assert.ok(beta1);
        assert.equal(beta1.requests, 2);
        assert.equal((beta1.final as { name: string }).name, 'm-beta1-new');

        const full = store.listAgents({ limit: 100 });
        const fullBeta1 = full.agents.find((agent) => agent.id === 'beta1');
        assert.ok(fullBeta1);
        assert.equal(fullBeta1.requests, 2);
        assert.equal((fullBeta1.final as { name: string }).name, 'm-beta1-new');
      } finally {
        store.close();
      }
    } finally {
      kernelDb.close();
    }
  });

  it('parses 4-segment and legacy 3-segment IM sender IDs consistently across getLatestInboundConversation and feed author.kind', () => {
    assert.deepEqual(parseImSenderId('im:local:feishu:ou_owner_1'), {
      connectorInstanceId: 'local',
      channel: 'feishu',
      sender: 'ou_owner_1',
    });
    assert.deepEqual(parseImSenderId('im:partner-dt:dingtalk:staff:sub_1'), {
      connectorInstanceId: 'partner-dt',
      channel: 'dingtalk',
      sender: 'staff:sub_1',
    });
    assert.deepEqual(parseImSenderId('im:feishu:ou_legacy'), {
      connectorInstanceId: null,
      channel: 'feishu',
      sender: 'ou_legacy',
    });
    assert.equal(parseImSenderId('user'), null);
    assert.equal(parseImSenderId('im:'), null);
    assert.equal(parseImSenderId('im:local::ou_1'), null);
    assert.equal(extractImChannel('im:local:feishu:ou_1'), 'feishu');
    assert.equal(extractImChannel('im:partner-dt:dingtalk:staff_1'), 'dingtalk');
    assert.equal(extractImChannel(' IM:Feishu:ou_1 '), 'feishu');

    // Direct mapInboxFeedRow checks without feed_channel rely on extractImChannel (never 'local').
    const mapped4SegFeishu = mapInboxFeedRow(
      {
        seq: 1,
        target_actor_id: 'root',
        sender_id: 'im:local:feishu:ou_owner_1',
        kind: 'user_message',
        ref_id: null,
        feed_text: 'Feishu 4-seg',
        feed_about: null,
        feed_reply_to: null,
        created_at: 1_765_000_000_000,
      },
      'agent1',
    );
    assert.deepEqual(mapped4SegFeishu.author, { kind: 'feishu', human: true });

    const mapped4SegDingtalk = mapInboxFeedRow(
      {
        seq: 2,
        target_actor_id: 'root',
        sender_id: 'im:partner-dt:dingtalk:staff_1',
        kind: 'user_message',
        ref_id: null,
        feed_text: 'DingTalk 4-seg',
        feed_about: null,
        feed_reply_to: null,
        created_at: 1_765_000_001_000,
      },
      'agent1',
    );
    assert.deepEqual(mapped4SegDingtalk.author, { kind: 'dingtalk', human: true });

    const mappedLegacy3Seg = mapInboxFeedRow(
      {
        seq: 3,
        target_actor_id: 'root',
        sender_id: 'im:feishu:ou_legacy',
        kind: 'user_message',
        ref_id: null,
        feed_text: 'Feishu 3-seg',
        feed_about: null,
        feed_reply_to: null,
        created_at: 1_765_000_002_000,
      },
      'agent1',
    );
    assert.deepEqual(mappedLegacy3Seg.author, { kind: 'feishu', human: true });

    // Full SQLite verification for getLatestInboundConversation, wildcard safety, false-positive immunity, and unified feed.
    const { dbPath, tracesDir } = makeStoreEnv('leaf-store-im-4seg-');
    const writer = openKernelDb(dbPath);
    try {
      const now = Date.now() - 10_000;
      const ins = writer.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES ('root', ?, 'user_message', NULL, ?, 'now', ?, NULL, ?)`,
      );
      writer.inTransaction(() => {
        // Legacy 3-segment Feishu & Slack rows
        ins.run('im:feishu:ou_legacy', JSON.stringify({ text: 'legacy feishu', conversationId: 'oc_legacy_fs' }), now, now);
        ins.run('im:slack:u_legacy', JSON.stringify({ text: 'legacy slack', conversationId: 'C_legacy_slack' }), now + 10, now + 10);
        // Newer 4-segment Feishu & DingTalk rows (like real GatewayServer)
        ins.run(
          'im:local:feishu:ou_owner_feishu',
          JSON.stringify({ text: 'scoped feishu', channel: 'feishu', conversationId: 'oc_scoped_fs' }),
          now + 20,
          now + 20,
        );
        ins.run(
          'im:partner-dt:dingtalk:staff_owner_1',
          JSON.stringify({ text: 'scoped dingtalk', channel: 'dingtalk', conversationId: 'cid_scoped_dt' }),
          now + 30,
          now + 30,
        );
        // Newer decoy rows: connectorInstanceId='feishu' on channel='dingtalk' AND user containing ':feishu:'
        // (more than 16 decoys to also exercise pagination past the first SQL page).
        for (let i = 0; i < 18; i += 1) {
          ins.run(
            i % 2 === 0 ? `im:feishu:dingtalk:staff_decoy_${i}` : `im:local:dingtalk:user:feishu:${i}`,
            JSON.stringify({ text: `decoy ${i}`, conversationId: `cid_decoy_${i}` }),
            now + 40 + i,
            now + 40 + i,
          );
        }
      });

      const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const agentsRo = new AgentsReadOnlyQueries(ro);
        assert.equal(agentsRo.getLatestInboundConversation('feishu'), 'oc_scoped_fs');
        assert.equal(agentsRo.getLatestInboundConversation('slack'), 'C_legacy_slack');
        assert.equal(agentsRo.getLatestInboundConversation('dingtalk'), 'cid_decoy_17');
        // Wildcard characters in channel must be escaped literally and never match unrelated channels.
        assert.equal(agentsRo.getLatestInboundConversation('%'), null);
        assert.equal(agentsRo.getLatestInboundConversation('feish_'), null);
        assert.equal(agentsRo.getLatestInboundConversation('feishu%'), null);

        const feedRo = new FeedReadOnlyQueries(ro);
        const feed = feedRo.readUnifiedRecentFeed(50, 'root');
        const byText = new Map(feed.map((item) => [item.text, item]));
        assert.deepEqual(byText.get('legacy feishu')?.author, { kind: 'feishu', human: true });
        assert.deepEqual(byText.get('legacy slack')?.author, { kind: 'slack', human: true });
        assert.deepEqual(byText.get('scoped feishu')?.author, { kind: 'feishu', human: true });
        assert.deepEqual(byText.get('scoped dingtalk')?.author, { kind: 'dingtalk', human: true });
        assert.deepEqual(byText.get('decoy 0')?.author, { kind: 'dingtalk', human: true });
        assert.deepEqual(byText.get('decoy 1')?.author, { kind: 'dingtalk', human: true });
      } finally {
        ro.close();
      }
    } finally {
      writer.close();
    }
  });
});
