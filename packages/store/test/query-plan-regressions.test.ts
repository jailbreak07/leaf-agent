import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { GatewayRoStore } from '../../gateway/src/ro-store.ts';
import { buildCompatBootstrap } from '../../gateway/src/routes/sync-vnext-compat.ts';
import {
  indexDeliverableInTx,
  openKernelDb,
  queryRootCapacitySnapshot,
  RetentionGc,
  SpendLedgerMap,
  TimerScheduler,
  TurnScheduler,
} from '../../kernel/src/index.ts';
import { buildWorldSnapshotWithDigest } from '../../runner/src/world-snapshot.ts';
import { buildAgentMessagesFingerprintSql } from '../src/gateway-agents-ro.ts';
import {
  ACTIVE_DELIVERABLES_TOP_GROUPS_SQL,
  buildActiveDeliverablesBySourcePairsSql,
  queryActiveDeliverables,
} from '../src/deliverables-projection.ts';
import { HIST_FEED_MAIN_AFTER_SQL, HIST_FEED_MAIN_BEFORE_SQL } from '../src/gateway-feed-ro.ts';
import { prepareHistFeedQuery } from '../src/watermarks.ts';
import {
  FeedReadOnlyQueries,
  HIST_FEED_AFTER_SQL,
  HIST_FEED_BEFORE_SQL,
  ReadOnlyLocalStore,
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  batchLoadAgentStats,
  buildActiveViewPosByEntrySql,
  buildDelayedUserInboxDeltaSql,
  buildInactiveViewEntriesForActorSql,
  buildLatestCompactBoundarySql,
  buildLatestInboundByPrefixParams,
  buildLatestInboundByPrefixSql,
  buildLatestUnreadSeqByIssueSql,
  buildNextScheduledOwnerInboxSql,
  buildPostCompactCandidatesSql,
  buildPreCompactSessionIdsForActorSql,
  listConsoleConsumedSeqs,
  openReadOnlyDb,
  queryActorContextWatermark,
  queryActorPostCompactMetricsLight,
  queryOwnerLeftRail,
  queryIssueListPage,
  queryLatestIssueReceipts,
  queryNextScheduledOwnerInboxDeliverAt,
  WORKSPACE_BUDGET_SPEND_SQL,
} from '../src/index.ts';
import { explainPlan } from './helpers/db.ts';
import { useTempDirs } from './helpers/tmp.ts';

describe('SQLite hot-path EXPLAIN QUERY PLAN gates & index regressions (@leaf/store)', () => {
  const { makeStoreEnv } = useTempDirs('leaf-query-plan-');

  it('queryNextScheduledOwnerInboxDeliverAt uses partial index idx_inbox_scheduled and preserves exact semantics', () => {
    const { dbPath } = makeStoreEnv('leaf-i3756-owner-inbox-');
    const kernelDb = openKernelDb(dbPath);
    try {
      const now = 1_700_000_000_000;
      const insertInbox = kernelDb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
         VALUES (?, 'agent1', 'message', ?, '{}', ?, ?, ?)`,
      );
      kernelDb.inTransaction(() => {
        for (let i = 0; i < 600; i += 1) {
          insertInbox.run('user', i % 5 === 0 ? 'I1' : 'I2', now - 10_000 - i, now - 5_000, now - 20_000);
        }
        insertInbox.run('user', 'I1', now - 100, null, now - 1000);
        insertInbox.run('user', 'I1', now + 500, now, now - 1000);
        insertInbox.run('agent1', 'I1', now + 200, null, now - 1000);
        insertInbox.run('user', 'I2', now + 3_000, null, now);
        insertInbox.run('user', 'I1', now + 7_000, null, now);
        insertInbox.run('user', 'I1', now + 9_000, null, now);
      });
      kernelDb.raw.exec('ANALYZE');

      const globalPlan = explainPlan(kernelDb.raw, buildNextScheduledOwnerInboxSql(false), [now]);
      assert.ok(globalPlan.some((d) => d.includes('idx_inbox_scheduled')), `Expected idx_inbox_scheduled:\n${globalPlan.join('\n')}`);
      assert.equal(globalPlan.some((d) => /\bSCAN\b/i.test(d)), false, `Unexpected SCAN:\n${globalPlan.join('\n')}`);

      const issuePlan = explainPlan(kernelDb.raw, buildNextScheduledOwnerInboxSql(true), [now, 'I1']);
      assert.ok(issuePlan.some((d) => d.includes('idx_inbox_scheduled')), `Expected idx_inbox_scheduled:\n${issuePlan.join('\n')}`);
      assert.equal(issuePlan.some((d) => /\bSCAN\b/i.test(d)), false, `Unexpected SCAN:\n${issuePlan.join('\n')}`);

      assert.equal(queryNextScheduledOwnerInboxDeliverAt(kernelDb.raw, now), now + 3_000);
      assert.equal(queryNextScheduledOwnerInboxDeliverAt(kernelDb.raw, now), now + 3_000);
      assert.equal(queryNextScheduledOwnerInboxDeliverAt(kernelDb.raw, now, 'I1'), now + 7_000);
      assert.equal(queryNextScheduledOwnerInboxDeliverAt(kernelDb.raw, now, 'I999'), null);

      const emptyDb = new DatabaseSync(':memory:');
      try {
        assert.equal(queryNextScheduledOwnerInboxDeliverAt(emptyDb, now), null);
      } finally {
        emptyDb.close();
      }
    } finally {
      kernelDb.close();
    }
  });

  it('history seeks by rowid in the partial index, with a primary-key fallback on old schemas', () => {
    const { dir, dbPath } = makeStoreEnv('leaf-i3756-hist-feed-');
    const kernelDb = openKernelDb(dbPath);
    try {
      const baseTs = 1_700_000_000_000;
      const insertMsg = kernelDb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, cost_cents, created_at, meta)
         VALUES (?, 'agent1', 'assistant', ?, ?, 0, ?, '{"to":"user"}')`,
      );
      kernelDb.inTransaction(() => {
        for (let i = 1; i <= 3_500; i += 1) {
          const kind = i % 10 === 0 ? 'tool_result' : i % 2 === 0 ? 'say' : 'reply';
          insertMsg.run(`msg_${i}`, kind, `summary ${i}`, baseTs + i * 100);
        }
      });
      const checkPlans = (expected: string) => {
        for (const [sql, range] of [[HIST_FEED_AFTER_SQL, 'rowid>?'], [HIST_FEED_BEFORE_SQL, 'rowid<?']] as const) {
          const stmt = prepareHistFeedQuery(kernelDb.raw, sql);
          const plan = explainPlan(kernelDb.raw, stmt.sourceSQL, [3_000, 100]);
          assert.ok(plan.some(d => d.startsWith(`SEARCH messages_meta USING ${expected}`) && d.includes(range)), plan.join('\n'));
          assert.doesNotMatch(plan.join('\n'), /SCAN messages_meta|idx_messages_kind_created|TEMP B-TREE/i);
        }
      };
      checkPlans('INDEX idx_messages_feed_rowid');
      kernelDb.raw.exec('ANALYZE');
      checkPlans('INDEX idx_messages_feed_rowid');

      const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir: path.join(dir, 'traces') });
      try {
        const feedStore = new FeedReadOnlyQueries(roCtx);
        const afterPage = feedStore.readFeedAfter(2_900, 20, 'agent1');
        assert.equal(afterPage.feed.length, 20);
        for (let i = 1; i < afterPage.feed.length; i += 1) {
          assert.ok(afterPage.feed[i]!.seq > afterPage.feed[i - 1]!.seq, 'readFeedAfter events must be strictly ascending by seq');
        }
        const beforePage = feedStore.readFeedBefore(2_900, 20, 'agent1');
        assert.equal(beforePage.feed.length, 20);
        for (let i = 1; i < beforePage.feed.length; i += 1) {
          assert.ok(beforePage.feed[i]!.seq > beforePage.feed[i - 1]!.seq, 'readFeedBefore events must be strictly ascending by seq');
        }
      } finally {
        roCtx.close();
      }
      kernelDb.raw.exec('DROP INDEX idx_messages_feed_rowid');
      checkPlans('INTEGER PRIMARY KEY');
    } finally {
      kernelDb.close();
    }
  });

  it('(actor-watermark): eliminates O(N^2) correlated subqueries & TEMP B-TREE pre- and post-ANALYZE while preserving exact semantics', () => {
    const { dbPath } = makeStoreEnv('leaf-i4158-aw-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        const insActor = kdb.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, ?, ?, 'idle', ?)`,
        );
        insActor.run('agent1', 'root', 'Master', now);
        insActor.run('worker-1', 'worker', 'Worker 1', now);
        const insMsg = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, 100, 0, ?, ?)`,
        );
        const insVe = kdb.raw.prepare(
          `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 100, ?, ?)`,
        );
        for (let i = 1; i <= 2_000; i += 1) {
          const ts = now - 5_000_000 + i * 1_000;
          const actor = i % 5 === 0 ? 'worker-1' : 'agent1';
          const id = `${actor}:m:${i}`;
          const isCompact = actor === 'agent1' && i === 1_901;
          const sid = i < 1_901 ? `sid-pre-${i % 8}` : 'sid-post-fresh';
          insMsg.run(
            id, actor, `t-${i}`, isCompact ? 'system' : 'assistant', isCompact ? 'compact' : 'assistant', 'msg', ts,
            JSON.stringify(isCompact ? { compact: true } : { agySessionId: sid, contextTokens: 10_000 + i }),
          );
          insVe.run(actor, id, isCompact ? 'compact' : 'assistant', i, i >= 1_901 ? 1 : 0, ts, ts);
        }
      });

      const assertAllWatermarkPlans = (phase: string) => {
        const compactPlan = explainPlan(kdb.raw, buildLatestCompactBoundarySql(), ['agent1']);
        assert.ok(compactPlan.some((d) => d.includes('idx_messages_actor_kind_created')), `${phase}:\n${compactPlan.join('\n')}`);
        assert.equal(compactPlan.some((d) => /CORRELATED|TEMP B-TREE|\bSCAN\b/i.test(d)), false, `${phase}:\n${compactPlan.join('\n')}`);

        const activeVePlan = explainPlan(kdb.raw, buildActiveViewPosByEntrySql(), ['agent1:m:2000', 'agent1']);
        assert.ok(activeVePlan.some((d) => d.includes('idx_view_entries_active_entry')), `${phase}:\n${activeVePlan.join('\n')}`);
        assert.equal(activeVePlan.some((d) => /CORRELATED|\bSCAN\b/i.test(d)), false, `${phase}:\n${activeVePlan.join('\n')}`);

        const postCompactPlan = explainPlan(kdb.raw, buildPostCompactCandidatesSql(true), [
          'agent1', 1_901, now - 5_000_000 + 1_901 * 1_000, 'agent1:m:1901',
        ]);
        assert.ok(postCompactPlan.some((d) => d.includes('idx_messages_actor_created') && d.includes('created_at>')), `${phase}:\n${postCompactPlan.join('\n')}`);
        assert.equal(postCompactPlan.some((d) => /CORRELATED|TEMP B-TREE|\bSCAN\b/i.test(d)), false, `${phase}:\n${postCompactPlan.join('\n')}`);

        const noCompactPlan = explainPlan(kdb.raw, buildPostCompactCandidatesSql(false), ['worker-1']);
        assert.ok(noCompactPlan.some((d) => d.includes('idx_messages_actor_created')), `${phase}:\n${noCompactPlan.join('\n')}`);
        assert.equal(noCompactPlan.some((d) => /CORRELATED|TEMP B-TREE|\bSCAN\b/i.test(d)), false, `${phase}:\n${noCompactPlan.join('\n')}`);

        const inactiveVePlan = explainPlan(kdb.raw, buildInactiveViewEntriesForActorSql(), ['agent1']);
        assert.ok(inactiveVePlan.some((d) => d.includes('idx_view_entries_actor_active') && d.includes('active=?')), `${phase}:\n${inactiveVePlan.join('\n')}`);
        assert.equal(inactiveVePlan.some((d) => /\bSCAN\b/i.test(d)), false, `${phase}:\n${inactiveVePlan.join('\n')}`);

        const preSidsPlan = explainPlan(kdb.raw, buildPreCompactSessionIdsForActorSql(), ['worker-1', 1_901]);
        assert.ok(preSidsPlan.some((d) => d.includes('idx_messages_actor_created')), `${phase}:\n${preSidsPlan.join('\n')}`);
        assert.equal(preSidsPlan.some((d) => d.includes('INTEGER PRIMARY KEY') || /\bSCAN\b/i.test(d)), false, `${phase}:\n${preSidsPlan.join('\n')}`);
      };

      assertAllWatermarkPlans('pre-ANALYZE');
      kdb.raw.exec('ANALYZE');
      assertAllWatermarkPlans('post-ANALYZE');

      const light1 = queryActorPostCompactMetricsLight(kdb.raw, 'agent1');
      assert.equal(light1.compactCount, 1);
      assert.equal(light1.contextWindowTokens, 11_999);
      assert.equal(light1.latestPostCompactSessionId, 'sid-post-fresh');

      const insMsg = kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES (?, 'agent1', ?, 'assistant', 'assistant', 'new', 50, 0, ?, ?)`,
      );
      insMsg.run('agent1:m:split-ctx', 't-split', now + 10_000, JSON.stringify({ contextTokens: 22_222 }));
      insMsg.run('agent1:m:reused-pre-sid', 't-reuse', now + 20_000, JSON.stringify({ agySessionId: 'sid-pre-1', contextTokens: 99_999 }));

      const light2 = queryActorPostCompactMetricsLight(kdb.raw, 'agent1');
      assert.equal(light2.contextWindowTokens, 22_222);
      assert.equal(light2.latestPostCompactSessionId, 'sid-post-fresh');

      kdb.raw
        .prepare(
          `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
           VALUES ('agent1', 'agent1:m:split-ctx', 'assistant', 1, 0, 50, ?, ?)`,
        )
        .run(now + 10_000, now + 10_000);
      const wm = queryActorContextWatermark(kdb.raw, 'agent1');
      assert.equal(wm.contextWindowTokens, 11_999);
      assert.equal(wm.latestPostCompactSessionId, 'sid-post-fresh');
    } finally {
      kdb.close();
    }
  });

  it('& Item 4 (watermarks unread aggregation & outbound prefix): eliminates OR-predicate index busting, TEMP B-TREE, and full inbox scans', () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4158-wm-');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`)
          .run(now);
        const insInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, console_seen_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (let i = 1; i <= 5_000; i += 1) {
          const ts = now - 6_000_000 + i * 500;
          const isUser = i % 10 === 0;
          const target = isUser ? 'user' : `worker-${i % 20}`;
          const sender = i % 34 === 0 ? `im:local:feishu:u${i % 5}` : i % 17 === 0 ? `im:feishu:u${i % 5}` : 'root';
          const seen = isUser && i < 4_980 ? ts + 100 : null;
          insInbox.run(
            target, sender, 'issue_say', `I${(i % 50) + 1}`,
            JSON.stringify({ text: `msg ${i}`, conversationId: `chat-${i}` }),
            ts, isUser ? null : ts + 50, seen, ts,
          );
        }
      });

      const assertUnreadAndOutboundPlans = (phase: string) => {
        const seenPlan = explainPlan(kdb.raw, buildLatestUnreadSeqByIssueSql('console_seen_at'), [0]);
        assert.ok(seenPlan.some((d) => d.includes('idx_inbox_console_unseen') && d.includes('target_actor_id=?') && d.includes('console_seen_at=?')), `${phase}:\n${seenPlan.join('\n')}`);
        assert.equal(seenPlan.some((d) => /TEMP B-TREE|\bSCAN\s+inbox\b/i.test(d)), false, `${phase}:\n${seenPlan.join('\n')}`);

        const drainedPlan = explainPlan(kdb.raw, buildLatestUnreadSeqByIssueSql('drained_at'), [0]);
        assert.ok(drainedPlan.some((d) => d.includes('idx_inbox_pending') && d.includes('target_actor_id=?') && d.includes('drained_at=?')), `${phase}:\n${drainedPlan.join('\n')}`);
        assert.equal(drainedPlan.some((d) => /TEMP B-TREE|\bSCAN\s+inbox\b/i.test(d)), false, `${phase}:\n${drainedPlan.join('\n')}`);

        const deltaPlan = explainPlan(kdb.raw, buildDelayedUserInboxDeltaSql(), [5_000]);
        assert.ok(deltaPlan.some((d) => d.includes('INTEGER PRIMARY KEY') && d.includes('rowid>?')), `${phase}:\n${deltaPlan.join('\n')}`);

        const outboundPlan = explainPlan(kdb.raw, buildLatestInboundByPrefixSql(true), buildLatestInboundByPrefixParams('feishu'));
        assert.ok(outboundPlan.some((d) => d.includes('idx_inbox_sender_created_seq_desc') && d.includes('sender_id>?')), `${phase}:\n${outboundPlan.join('\n')}`);
        assert.equal(outboundPlan.some((d) => /\bSCAN\s+inbox\b/i.test(d)), false, `${phase}:\n${outboundPlan.join('\n')}`);
      };

      assertUnreadAndOutboundPlans('pre-ANALYZE');
      kdb.raw.exec('ANALYZE');
      assertUnreadAndOutboundPlans('post-ANALYZE');

      kdb.raw
        .prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('i3573_unread_cutover_at', ?, ?)`)
        .run(String(now - 60_000), now);
      const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const before = ro.queryUnreadInfoByIssue();
        assert.equal(before.latestUnreadSeqs.has('I900'), false);

        const ins = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, console_seen_at, created_at)
           VALUES ('user', 'root', 'issue_say', ?, ?, ?, NULL, ?, ?)`,
        );
        const prematureSeq = Number(
          ins.run('I900', JSON.stringify({ text: 'delayed due' }), now - 5_000, now - 8_000, now - 10_000).lastInsertRowid,
        );
        ins.run('I901', JSON.stringify({ text: 'future delayed' }), now + 60_000, null, now - 1_000);
        ins.run('I902', JSON.stringify({ text: 'delayed seen after due' }), now - 5_000, now - 1_000, now - 10_000);
        ins.run('I903', JSON.stringify({ text: 'quiet', signal: 'quiet' }), now - 1_000, null, now - 1_000);
        ins.run('I904', JSON.stringify({ text: 'cc', cc: 1 }), now - 1_000, null, now - 1_000);

        const after = ro.queryUnreadInfoByIssue();
        assert.equal(after.latestUnreadSeqs.get('I900'), prematureSeq);
        assert.equal(after.unseenDelayedIssues.has('I900'), true);
        assert.equal(after.latestUnreadSeqs.has('I901'), false);
        assert.equal(after.latestUnreadSeqs.has('I902'), false);
        assert.equal(after.latestUnreadSeqs.has('I903'), false);
        assert.equal(after.latestUnreadSeqs.has('I904'), false);

        kdb.raw.prepare(`UPDATE inbox SET console_seen_at = ? WHERE seq = ?`).run(now - 1_000, prematureSeq);
        const cleared = ro.queryUnreadInfoByIssue();
        assert.equal(cleared.latestUnreadSeqs.has('I900'), false);
        assert.equal(cleared.unseenDelayedIssues.has('I900'), false);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
    }
  });

  it('agents-batch-ro uses COVERING INDEX idx_messages_actor_created for fingerprint probe and preserves 100% RYOW exactness across mutations', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE actors (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        kind TEXT NOT NULL DEFAULT 'worker',
        status TEXT NOT NULL DEFAULT 'idle'
      ) STRICT;
      CREATE INDEX idx_actors_parent ON actors(parent_id);
      CREATE TABLE messages_meta (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        turn_id TEXT,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        trace_id TEXT,
        token_count INTEGER NOT NULL DEFAULT 0,
        cost_cents INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        meta TEXT NOT NULL DEFAULT '{}'
      ) STRICT;
      CREATE INDEX idx_messages_actor_created ON messages_meta(actor_id, created_at);
      CREATE INDEX idx_messages_actor_kind_created ON messages_meta(actor_id, kind, created_at);
    `);
    try {
      const planText = explainPlan(db, buildAgentMessagesFingerprintSql('?, ?, ?'), ['a1', 'a2', 'a3']).join('\n');
      assert.ok(
        planText.includes('USING COVERING INDEX idx_messages_actor_created'),
        `expected USING COVERING INDEX idx_messages_actor_created, got:\n${planText}`,
      );

      db.prepare(`INSERT INTO actors (id, parent_id, kind, status) VALUES ('a1', NULL, 'root', 'idle')`).run();
      db.prepare(`INSERT INTO actors (id, parent_id, kind, status) VALUES ('a2', NULL, 'worker', 'idle')`).run();
      db.prepare(`INSERT INTO actors (id, parent_id, kind, status) VALUES ('a-empty', NULL, 'worker', 'idle')`).run();
      db.prepare(`INSERT INTO actors (id, parent_id, kind, status) VALUES ('c1', 'a1', 'worker', 'running')`).run();
      db.prepare(`INSERT INTO actors (id, parent_id, kind, status) VALUES ('c2', 'a1', 'worker', 'exited')`).run();

      const insMsg = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
      );
      insMsg.run('m1', 'a1', 'user', 'input', 'first task for a1', 1000, JSON.stringify({ source: 'user' }));
      insMsg.run('m2', 'a1', 'assistant', 'assistant', 'reply 1', 1100, '{}');
      insMsg.run('m3', 'a1', 'assistant', 'message', 'sent report', 1200, '{}');
      insMsg.run('m4', 'a1', 'assistant', 'assistant', 'retry attempt', 1300, JSON.stringify({ turnRetry: { attempt: 1, maxAttempts: 3 } }));
      insMsg.run('m5', 'a1', 'system', 'turn_interrupted', 'interrupted', 1400, '{}');
      insMsg.run('m6', 'a2', 'user', 'say', 'hello a2', 2000, '{}');
      insMsg.run('m7', 'a2', 'assistant', 'delegate', 'failed delegate', 2100, JSON.stringify({ failed: true }));

      const cold = batchLoadAgentStats(db, ['a1', 'a2', 'a-empty']);
      const warm = batchLoadAgentStats(db, ['a1', 'a2', 'a-empty']);
      assert.deepEqual(warm, cold);

      assert.deepEqual(cold.msgStatsMap.get('a1'), { total: 5, reqs: 2, sent: 1, started: 1000 });
      assert.deepEqual(cold.firstInputMap.get('a1'), { summary: 'first task for a1', meta: JSON.stringify({ source: 'user' }) });
      assert.deepEqual(cold.lastMsgMap.get('a1'), { id: 'm3', kind: 'message', created_at: 1200 });
      assert.deepEqual(cold.kidsStatsMap.get('a1'), { kids: 2, ended: 1 });
      assert.equal(cold.msgStatsMap.has('a-empty'), false);

      assert.deepEqual(cold.msgStatsMap.get('a2'), { total: 2, reqs: 0, sent: 0, started: 2000 });
      assert.deepEqual(cold.lastMsgMap.get('a2'), { id: 'm6', kind: 'say', created_at: 2000 });

      // make historical JSON reads observable on this isolated, valid-JSON fixture.
      let jsonChecks = 0;
      db.function('json_valid', (_meta) => { jsonChecks++; return 1; });
      insMsg.run('m8', 'a1', 'assistant', 'assistant', 'reply 2', 1500, '{}');
      const afterAppend = batchLoadAgentStats(db, ['a1', 'a2']);
      assert.equal(jsonChecks, 1, 'only the appended assistant should be parsed');
      assert.deepEqual(afterAppend.msgStatsMap.get('a1'), { total: 6, reqs: 3, sent: 1, started: 1000 });
      assert.deepEqual(afterAppend.lastMsgMap.get('a1'), { id: 'm8', kind: 'assistant', created_at: 1500 });

      insMsg.run('m9', 'a1', 'assistant', 'assistant', 'retry 2', 1600, JSON.stringify({ turnRetry: { attempt: 2 } }));
      insMsg.run('m10', 'a1', 'system', 'turn_interrupted', 'interrupted 2', 1700, '{}');
      const afterFailed = batchLoadAgentStats(db, ['a1']);
      assert.deepEqual(afterFailed.msgStatsMap.get('a1'), { total: 8, reqs: 3, sent: 1, started: 1000 });
      assert.deepEqual(afterFailed.lastMsgMap.get('a1'), { id: 'm8', kind: 'assistant', created_at: 1500 });

      db.prepare(`DELETE FROM messages_meta WHERE id = 'm8'`).run();
      const afterDelete = batchLoadAgentStats(db, ['a1']);
      assert.deepEqual(afterDelete.msgStatsMap.get('a1'), { total: 7, reqs: 2, sent: 1, started: 1000 });
      assert.deepEqual(afterDelete.lastMsgMap.get('a1'), { id: 'm3', kind: 'message', created_at: 1200 });

      db.prepare(`DELETE FROM messages_meta WHERE actor_id = 'a2'`).run();
      const afterDeleteAll = batchLoadAgentStats(db, ['a2']);
      assert.equal(afterDeleteAll.msgStatsMap.has('a2'), false);
      assert.equal(afterDeleteAll.firstInputMap.has('a2'), false);
      assert.equal(afterDeleteAll.lastMsgMap.has('a2'), false);

      insMsg.run('m11', 'a2', 'user', 'input', 'reborn a2', 3000, '{}');
      const afterReborn = batchLoadAgentStats(db, ['a2']);
      assert.deepEqual(afterReborn.msgStatsMap.get('a2'), { total: 1, reqs: 0, sent: 0, started: 3000 });
      assert.deepEqual(afterReborn.firstInputMap.get('a2'), { summary: 'reborn a2', meta: '{}' });

      // Reused tail rowid plus a new row still increases count by one.
      db.prepare("DELETE FROM messages_meta WHERE id='m11'").run();
      insMsg.run('m12', 'a2', 'user', 'input', 'replacement', 3000, '{}');
      insMsg.run('m13', 'a2', 'assistant', 'message', 'sent', 3000, '{}');
      const replaced = batchLoadAgentStats(db, ['a2']);
      assert.equal(replaced.firstInputMap.get('a2')?.summary, 'replacement');
      assert.deepEqual(replaced.msgStatsMap.get('a2'), { total: 2, reqs: 1, sent: 1, started: 3000 });
      insMsg.run('m14', 'a2', 'assistant', 'assistant', 'tie', 3000, '{}');
      assert.equal(batchLoadAgentStats(db, ['a2']).lastMsgMap.get('a2')?.id, 'm14');
      insMsg.run('m15', 'a2', 'user', 'say', 'backdated', 2500, '{}');
      const backdated = batchLoadAgentStats(db, ['a2']);
      assert.equal(backdated.firstInputMap.get('a2')?.summary, 'backdated');
      assert.equal(backdated.lastMsgMap.get('a2')?.id, 'm14');

      db.prepare(`UPDATE actors SET status = 'exited' WHERE id = 'c1'`).run();
      const afterKidChange = batchLoadAgentStats(db, ['a1']);
      assert.deepEqual(afterKidChange.kidsStatsMap.get('a1'), { kids: 2, ended: 2 });

      // on a pre-upgrade DB too, only this actor's rows count toward the cap.
      // Tool rows need no JSON checks, so any check here means we reread history.
      for (const count of [512, 513]) {
        insMsg.run(`other-${count}`, 'a2', 'tool', 'tool', '', 4000, '{}');
        for (let i = 1; i <= count; i++) insMsg.run(`tool-${count}-${i}`, 'a1', 'tool', 'tool', '', 4000, '{}');
        jsonChecks = 0;
        const result = batchLoadAgentStats(db, ['a1']);
        assert.equal(result.lastMsgMap.get('a1')?.id, `tool-${count}-${count}`);
        assert.equal(jsonChecks > 0, count > 512);
      }
    } finally {
      db.close();
    }
  });

  it('a single root append stays incremental across 600 unrelated worker writes', (t) => {
    const { dbPath } = makeStoreEnv();
    const kdb = openKernelDb(dbPath);
    t.after(() => kdb.close());
    const db = kdb.raw;
    db.exec(`
      INSERT INTO actors(id, kind, name, parent_id, status, updated_at) VALUES
        ('agent1', 'root', 'Root', NULL, 'running', 1),
        ('worker', 'worker', 'Worker', 'agent1', 'running', 1);
      INSERT INTO messages_meta(id, actor_id, role, kind, summary, created_at)
        VALUES ('goal', 'agent1', 'user', 'input', 'Root task', 1);
      WITH RECURSIVE seq(n) AS (VALUES(2) UNION ALL SELECT n+1 FROM seq WHERE n<100000)
      INSERT INTO messages_meta(id, actor_id, role, kind, created_at)
        SELECT 'root-'||n, 'agent1', 'assistant', 'assistant', n FROM seq;
    `);
    const reader = openReadOnlyDb(dbPath);
    t.after(() => reader.close());
    const readRoot = () => batchLoadAgentStats(reader, ['agent1']);
    assert.equal(readRoot().msgStatsMap.get('agent1')?.total, 100_000);
    const prepare = t.mock.method(reader, 'prepare');
    const samples: number[] = [];
    for (let i = 1; i <= 5; i++) {
      db.exec(`
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<600)
        INSERT INTO messages_meta(id, actor_id, role, kind, created_at)
          SELECT 'worker-${i}-'||n, 'worker', 'tool', 'tool', n FROM seq;
        INSERT INTO messages_meta(id, actor_id, role, kind, created_at)
          VALUES ('sent-${i}', 'agent1', 'assistant', 'message', 100000+${i});
      `);
      const c0 = process.cpuUsage();
      const result = readRoot();
      const cpu = process.cpuUsage(c0);
      samples.push((cpu.user + cpu.system) / 1000);
      // The writer has its own cold cache, independent of the Gateway reader.
      if (i === 1) assert.deepEqual(result, batchLoadAgentStats(db, ['agent1']));
      assert.equal(result.msgStatsMap.get('agent1')?.sent, i);
      assert.equal(result.lastMsgMap.get('agent1')?.id, `sent-${i}`);
    }
    t.diagnostic(`root append (ms): ${samples.map(ms => ms.toFixed(2)).join(', ')}`);
    const queries = prepare.mock.calls.map(call => call.arguments[0]);
    assert.ok(!queries.some(sql => sql.includes('AS first_input_ts')), 'must skip full-history aggregation');
    const suffix = queries.find(sql => sql.includes('rowid > ?'));
    assert.ok(suffix, 'expected a bounded append query');
    const checkPlan = () => {
      const fingerprint = explainPlan(db, buildAgentMessagesFingerprintSql('?, ?'), ['agent1', 'worker']).join('\n');
      assert.match(fingerprint, /COVERING INDEX idx_messages_actor_rowid/);
      assert.match(fingerprint, /COVERING INDEX idx_messages_actor_created/);
      assert.doesNotMatch(fingerprint, /TEMP B-TREE|SCAN (?:messages_meta|tail)\b/);
      const plan = explainPlan(db, suffix).join('\n');
      assert.match(plan, /idx_messages_actor_rowid \(actor_id=\? AND rowid>\? AND rowid<\?\)/, plan);
      assert.doesNotMatch(plan, /TEMP B-TREE|SCAN messages_meta/);
    };
    checkPlan();
    db.exec('ANALYZE messages_meta');
    checkPlan();
    assert.ok(samples.sort((a, b) => a - b)[2]! < 10, 'median incremental read should take <10 ms');
  });

  it('[NB3]: deliverables watermark stays safely below Number.MAX_SAFE_INTEGER across 10,000 realistic ms timestamps', async () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-nb3-deliv-wm-');
    const kdb = openKernelDb(dbPath);
    try {
      const db = kdb.raw;
      const baseMtime = 1_800_000_000_000;
      const ins = db.prepare(
        `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, content_mtime)
         VALUES ('issue', ?, 0, ?, 'report.html', 'html', 'link', ?, 'agent1', ?, 0, 'Report', ?)`,
      );
      kdb.inTransaction(() => {
        for (let i = 0; i < 10_000; i += 1) {
          const res = ins.run(`I${i}`, `/docs/r-${i}.html`, `body:I${i}`, baseMtime + i, baseMtime + i);
          if (i === 42) {
            indexDeliverableInTx(db, {
              rowid: Number(res.lastInsertRowid),
              sourceKind: 'issue',
              sourceId: 'I42',
              fileN: 0,
              filePath: '/docs/r-42.html',
              fileName: 'report.html',
              fromActor: 'agent1',
              title: 'Report',
              preExtractedBody: null,
            });
          }
        }
      });

      const wmRow = db
        .prepare(
          `SELECT COALESCE(MAX(at), 0) AS max_at, COUNT(*) AS cnt, COALESCE(MAX(COALESCE(content_mtime, 0)), 0) AS max_mtime, COALESCE(SUM(COALESCE(content_mtime, 0) % 1000000007), 0) AS sum_mtime, COALESCE(SUM(removed_from_source), 0) AS sum_rem FROM deliverables`,
        )
        .get() as { max_at: number; cnt: number; max_mtime: number; sum_mtime: number; sum_rem: number };

      assert.equal(wmRow.cnt, 10_000);
      assert.equal(wmRow.max_mtime, baseMtime + 9_999);
      assert.ok(Number.isSafeInteger(wmRow.max_mtime), 'max_mtime must be a safe integer');
      assert.ok(Number.isSafeInteger(wmRow.sum_mtime), 'sum_mtime must be a safe integer');
      assert.ok(wmRow.sum_mtime < Number.MAX_SAFE_INTEGER, 'sum_mtime must stay well below MAX_SAFE_INTEGER');

      const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      const roSearch = new SearchReadOnlyQueries(roCtx);
      try {
        const beforeHits = await roSearch.searchAsync('I42', 10, 'deliverables');
        assert.equal(beforeHits.hits.length, 1);
        assert.equal(beforeHits.hits[0]!.title, 'Report');

        db.prepare(`UPDATE deliverables SET content_mtime = ?, title = 'Report Updated' WHERE source_id = 'I42'`).run(
          baseMtime + 42 + 123,
        );
        const wmRowAfter = db
          .prepare(
            `SELECT COALESCE(MAX(COALESCE(content_mtime, 0)), 0) AS max_mtime, COALESCE(SUM(COALESCE(content_mtime, 0) % 1000000007), 0) AS sum_mtime FROM deliverables`,
          )
          .get() as { max_mtime: number; sum_mtime: number };
        assert.notEqual(wmRowAfter.sum_mtime, wmRow.sum_mtime);
        assert.ok(Number.isSafeInteger(wmRowAfter.sum_mtime));

        const afterHits = await roSearch.searchAsync('I42', 10, 'deliverables');
        assert.equal(afterHits.hits.length, 1);
        assert.equal(afterHits.hits[0]!.title, 'Report Updated');
      } finally {
        roCtx.close();
      }
    } finally {
      kdb.close();
    }
  });

  it('R70: 10× cold reads avoid historical inbox scans before ANALYZE', (t) => {
    const env = makeStoreEnv('r70-');
    const k = openKernelDb(env.dbPath);
    t.after(() => k.close());
    const now = Date.now();
    const base = now - 200_000;
    k.inTransaction(() => k.raw.exec(`
      DELETE FROM kernel_meta WHERE key = 'i3573_unread_cutover_at';
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<500)
      INSERT INTO actors(id, kind, name, status, updated_at)
        SELECT 'a'||x, iif(x=1,'root','worker'), 'A'||x, iif(x<=30,'idle','exited'), ${base} FROM n;
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<5000)
      INSERT INTO issues(id,num,title,status,created_at,updated_at,owner_exposed_at)
        SELECT 'I'||x,x,'Issue '||x,iif(x<=500,'todo','done'),${base},${base}+x,iif(x>4900,${base},NULL) FROM n;
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000)
      INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,payload,deliver_at,created_at,drained_at,delivered_at)
        SELECT iif(x<=30000,'user','a2'),iif(x>30000 AND x<=40000 AND x%7=0,'user','a1'),'issue_say',
          'I'||(1+x%5000),'{"text":"test"}',${base}+x,${base}+x,iif(x<=30000,NULL,${base}+x),${base}+x FROM n;
      INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at)
        SELECT 'm'||seq,'a1','assistant','tool_result','test',created_at FROM inbox;
    `));
    const queries = new Map<string, Set<string>>();
    const original = DatabaseSync.prototype.prepare;
    let stage = '';
    t.mock.method(DatabaseSync.prototype, 'prepare', function(this: DatabaseSync, sql: string) {
      const stmt = original.call(this, sql);
      if (/DELETE FROM inbox\s+WHERE seq IN/.test(sql)) queries.set('gc', new Set([sql]));
      if (!/^\s*(SELECT|WITH)\b/i.test(sql) || !/\b(?:inbox|issues)\b/i.test(sql)) return stmt;
      return new Proxy(stmt, {
        get(target, key) {
          const fn = Reflect.get(target, key, target);
          if (key !== 'all' && key !== 'get' && key !== 'iterate') return fn;
          return (...args: unknown[]) => {
            if (!queries.has(stage)) queries.set(stage, new Set());
            queries.get(stage)!.add(sql);
            const result = fn.apply(target, args);
            if (stage === 'timers' && key === 'all' && /FROM inbox WHERE drained_at/.test(sql)) {
              assert.equal(result.length, 0, 'timer startup materialized historical messages');
            }
            return result;
          };
        },
      });
    });
    const ro = new ReadOnlyStoreContext(env);
    const local = new ReadOnlyLocalStore(env);
    t.after(() => { ro.close(); local.close(); });
    const ids = Array.from({ length: 500 }, (_, i) => `I${i + 1}`);
    function time<T>(name: string, run: () => T): T {
      stage = name;
      const start = performance.now();
      const out = run();
      t.diagnostic(`${name} ${(performance.now() - start).toFixed(2)} ms`);
      return out;
    }
    const unread = time('unread', () => ro.queryUnreadInfoByIssue(ids));
    assert.equal(unread.latestUnreadSeqs.size, 500);
    const latest = time('receipts', () => queryLatestIssueReceipts(ro.db, ids));
    assert.equal(latest.hasLiveInbox.size, 500);
    const page = time('handled', () => queryIssueListPage(ro, { state: 'handled', limit: 50 }));
    assert.equal(page.total, 1500);
    const feed = new FeedReadOnlyQueries(ro);
    assert.equal(time('feed', () => feed.readUnifiedRecentFeed(50, 'a1')).length, 50);
    time('capacity', () => queryRootCapacitySnapshot(ro.db, { nowMs: now }));
    assert.deepEqual(time('candidates', () => local.findCandidateActors(now)), []);
    assert.deepEqual(time('console', () => listConsoleConsumedSeqs(ro.db, now, 32)), []);
    const timers = new TimerScheduler(k, new TurnScheduler(k, new SpendLedgerMap()), {
      enqueueWrite: () => { throw new Error('unexpected write'); },
      postInboxInTx: () => { throw new Error('unexpected post'); },
      upsertCommandActorInTx: () => {}, updateActorStatusInTx: () => {},
    });
    try { time('timers', () => timers.start()); } finally { timers.close(); }
    const gc = new RetentionGc(k);
    assert.equal(time('gc', () => gc.pruneConsumedInboxInTx(now + 30 * 86400_000)).pruned, 0);
    // After GC, mark two older rows as assignments. Later replies must not mask the latest assignment.
    k.raw.exec(`
      UPDATE actors SET parent_id='a1', issue_id='I1' WHERE id='a2';
      UPDATE inbox SET kind='delegate' WHERE ref_id='I1' AND created_at IN (${base + 50_000}, ${base + 55_000});
    `);
    const gw = new GatewayRoStore(env);
    t.after(() => gw.close());
    const bootstrap = time('bootstrap', () => buildCompatBootstrap(gw));
    assert.ok(Array.isArray(bootstrap.openIssues) && bootstrap.openIssues.length === 500);
    assert.ok(Array.isArray(bootstrap.actors));
    assert.equal(bootstrap.actors.find((a) => a.id === 'a2')?.delegatedAt, base + 55_000);
    const root = { kind: 'root' as const, id: 'a1', issueId: null, projectId: null };
    const world = time('world', () => buildWorldSnapshotWithDigest(ro, root, { nowMs: now }));
    assert.ok(world.block);
    t.mock.restoreAll();
    const plans = new Map<string, string>();
    for (const [name, statements] of queries) {
      const details = [];
      for (const sql of statements) {
        const plan = explainPlan(k.raw, sql).join(' | ');
        // Ordered walks over the timer subset and LIMIT-bounded feed are intentional.
        assert.doesNotMatch(plan, /SCAN (?:inbox|ib)\b(?! USING INDEX idx_inbox_(?:timer|feed|feed_main)\b)/, sql);
        if (name === 'bootstrap' && /\bAS delegatedAt\b/i.test(sql)) {
          assert.match(plan, /SEARCH (?:inbox|ib) USING (?:COVERING )?INDEX \S+ \(ref_id=\?/, sql);
        }
        details.push(plan);
      }
      plans.set(name, details.join('\n'));
    }
    for (const [stage, index] of Object.entries({
      unread: 'unseen_ref', receipts: 'ref_id_feed', handled: 'ref_id_handled',
      feed: 'feed', timers: 'timer', candidates: 'actor_due', console: 'console_consumed',
      gc: 'gc_due', world: 'sender_due', bootstrap: 'pending',
    })) {
      assert.ok(plans.get(stage)?.includes('idx_inbox_' + index), stage + plans.get(stage));
    }
    assert.match(plans.get('unread')!, /idx_inbox_delayed_user/);
    assert.match(plans.get('bootstrap')!, /idx_inbox_unseen_ref/);
    assert.match(plans.get('bootstrap')!, /idx_inbox_ref_id_feed/);
    assert.match(plans.get('bootstrap')!, /idx_inbox_scheduled/);
    assert.match(plans.get('bootstrap')!, /idx_issues_open_sort/);
    assert.doesNotMatch(plans.get('bootstrap')!, /SCAN (?:issues|i)\b(?! USING INDEX idx_issues_open_sort\b)/);
    assert.match(plans.get('capacity')!, /SEARCH inbox .*target_actor_id=\?/);
    assert.doesNotMatch(plans.get('handled')!, /SCAN i\b/);

    // Replacing an AI reply must surface the new Owner receipt immediately.
    k.raw.exec(`DELETE FROM inbox WHERE ref_id='I1' AND target_actor_id='user';
      INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,deliver_at,created_at)
      VALUES ('a1','owner','issue_say','I1',${base},${base})`);
    assert.equal(ro.queryUnreadInfoByIssue(ids).latestUnreadSeqs.has('I1'), false);
    assert.equal(queryLatestIssueReceipts(ro.db, ids).receipts.has('I1'), true);
  });

  it('R86: short-circuits repeated idle iterateCandidateActors calls with zero extra SQLite scans until data_version changes', () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-store-idle-dv-');
    const kdb = openKernelDb(dbPath);
    const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      const now = Date.now();
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at)
           VALUES ('actor-idle', 'worker', 'actor-idle', 'idle', ?)`,
        )
        .run(now);

      // First scan populates the empty-candidate cache for the current data_version.
      assert.deepEqual([...ro.iterateCandidateActors(now, new Set(), 30 * 60_000)], []);
      assert.equal(ro.getEmptyCandidatesNextDueAt(), null);
      const readsAfterFirstScan = ro.stats().sqliteReads;
      const dvBefore = ro.getDataVersion();

      // 50 consecutive idle polls with unchanged data_version must execute 0 extra candidate scans.
      for (let i = 0; i < 50; i += 1) {
        assert.deepEqual([...ro.iterateCandidateActors(now + i * 50, new Set(), 30 * 60_000)], []);
      }
      assert.equal(ro.stats().sqliteReads, readsAfterFirstScan);

      // External write bumps PRAGMA data_version -> immediately invalidates cache and yields candidate.
      kdb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
           VALUES ('actor-idle', 'user', 'user_message', '{"text":"wake"}', 'now', ?, ?)`,
        )
        .run(now + 100, now + 100);

      assert.notEqual(ro.getDataVersion(), dvBefore);
      assert.deepEqual([...ro.iterateCandidateActors(now + 100, new Set(), 30 * 60_000)], ['actor-idle']);
      assert.equal(ro.stats().sqliteReads, readsAfterFirstScan + 1);
    } finally {
      ro.close();
      kdb.close();
    }
  });

  it('R86: respects future-scheduled deliver_at deadlines without any data_version change', () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-store-idle-due-');
    const kdb = openKernelDb(dbPath);
    const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      const baseNow = 1_700_000_000_000;
      const deliverAt = baseNow + 500;
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at)
           VALUES ('actor-timer', 'worker', 'actor-timer', 'idle', ?)`,
        )
        .run(baseNow);
      kdb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
           VALUES ('actor-timer', 'system', 'timer', '{"text":"tick"}', 'now', ?, ?)`,
        )
        .run(deliverAt, baseNow);

      // Before deliverAt: empty result, nextDueAt recorded.
      assert.deepEqual([...ro.iterateCandidateActors(baseNow + 100, new Set(), 30 * 60_000)], []);
      assert.equal(ro.getEmptyCandidatesNextDueAt(), deliverAt);
      const readsBeforeDue = ro.stats().sqliteReads;

      // Still before deliverAt: short-circuits with 0 SQLite scans.
      assert.deepEqual([...ro.iterateCandidateActors(baseNow + 499, new Set(), 30 * 60_000)], []);
      assert.equal(ro.stats().sqliteReads, readsBeforeDue);

      // At deliverAt (no DB write, same data_version): automatically expires short-circuit and yields actor.
      assert.deepEqual([...ro.iterateCandidateActors(deliverAt, new Set(), 30 * 60_000)], ['actor-timer']);
      assert.equal(ro.stats().sqliteReads, readsBeforeDue + 1);
    } finally {
      ro.close();
      kdb.close();
    }
  });

  it('WORKSPACE_BUDGET_SPEND_SQL uses COVERING INDEX idx_api_spend_created_cost and idx_messages_budget with zero table SCAN', () => {
    const { dbPath } = makeStoreEnv('leaf-i5022-budget-plan-');
    const kdb = openKernelDb(dbPath);
    try {
      const now = Date.UTC(2026, 11, 20, 12, 0, 0);
      const month = Date.UTC(2026, 11, 1, -8);
      const day = Date.UTC(2026, 11, 20, -8);
      const insMsg = kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, cost_cents, created_at, meta)
         VALUES (?, 'agent1', 'assistant', 'assistant', 'reply', ?, ?, ?)`,
      );
      const insSpend = kdb.raw.prepare(
        `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
         VALUES (?, 'agent1', 100000, 0, 0, ?, '{"billingMode":"billed"}')`,
      );
      kdb.inTransaction(() => {
        for (let i = 0; i < 1_000; i += 1) {
          insMsg.run(`msg-${i}`, i % 5 === 0 ? 3 : 0, month + i * 1_000, i % 2 === 0 ? '{"apiSpend":1}' : '{}');
          insSpend.run(`spend-${i}`, month + i * 1_000);
        }
      });
      kdb.raw.exec('ANALYZE');

      const plan = explainPlan(kdb.raw, WORKSPACE_BUDGET_SPEND_SQL, [day, month, now, day, month, now, now, now, now]);
      assert.ok(
        plan.some((d) => d.includes('COVERING INDEX idx_api_spend_created_cost')),
        `Expected COVERING INDEX idx_api_spend_created_cost:\n${plan.join('\n')}`,
      );
      assert.ok(
        plan.some((d) => d.includes('INDEX idx_messages_budget')),
        `Expected INDEX idx_messages_budget:\n${plan.join('\n')}`,
      );
      assert.equal(
        plan.some((d) => /\bSCAN (messages_meta|api_spend)\b/i.test(d)),
        false,
        `Unexpected table SCAN:\n${plan.join('\n')}`,
      );
    } finally {
      kdb.close();
    }
  });

  it('main-chat feed uses idx_inbox_feed_main + SQL $.about pushdown (zero 100k JS JSON.parse scan) and caches paginated issue COUNT(*)', () => {
    const { dir, dbPath } = makeStoreEnv('leaf-i5206-main-feed-');
    const kdb = openKernelDb(dbPath);
    try {
      const now = 1_775_000_000_000;
      kdb.raw.exec(`
        INSERT INTO actors (id, kind, name, status, updated_at)
        VALUES ('agent1', 'root', 'Master', 'idle', ${now});
      `);

      const insIssue = kdb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at)
         VALUES (?, ?, ?, '', 'done', 2, ?, ?)`,
      );
      const insMsg = kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, cost_cents, created_at, meta)
         VALUES (?, 'agent1', 'assistant', 'message', ?, 0, ?, ?)`,
      );
      const insInbox = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      kdb.inTransaction(() => {
        for (let i = 1; i <= 150; i += 1) {
          insIssue.run(`I${i}`, i, `Closed issue ${i}`, now + i, now + i);
        }
        // Seed main-chat edge cases at the oldest rowids, followed by 4,000 issue-scoped messages_meta rows
        const edgeMetas: Array<[string, string]> = [
          ['m_no_about', JSON.stringify({ to: 'user' })],
          ['m_null_about', JSON.stringify({ to: 'user', about: null })],
          ['m_empty_about', JSON.stringify({ to: 'user', about: '' })],
          ['m_ws_about', JSON.stringify({ to: 'user', about: '  \t\n\u3000 ' })],
          ['m_num_about', JSON.stringify({ to: 'user', about: 42 })],
          ['m_issue_about', JSON.stringify({ to: 'user', about: 'I1' })],
        ];
        edgeMetas.forEach(([id, meta], idx) => {
          insMsg.run(id, `Edge message ${id}`, now + idx, meta);
        });
        for (let i = 1; i <= 4_000; i += 1) {
          insMsg.run(
            `issue_msg_${i}`,
            `Issue report ${i}`,
            now + 100 + i,
            JSON.stringify({ to: 'user', about: `I${(i % 150) + 1}` }),
          );
        }
        // 2,000 issue-scoped inbox rows + 2 main-chat inbox rows
        insInbox.run('agent1', 'user', 'user_message', null, '{"text":"main-inbox-1"}', now + 5_000, now + 5_000);
        for (let i = 1; i <= 2_000; i += 1) {
          insInbox.run('user', 'agent1', 'issue_say', `I${(i % 150) + 1}`, `{"text":"issue-reply-${i}"}`, now + 5_000 + i, now + 5_000 + i);
        }
        insInbox.run('user', 'agent1', 'report', null, '{"text":"main-inbox-2"}', now + 8_000, now + 8_000);
      });

      const verifyMainHistPlans = (phase: string) => {
        for (const [sql, range] of [
          [HIST_FEED_MAIN_AFTER_SQL, 'rowid>?'],
          [HIST_FEED_MAIN_BEFORE_SQL, 'rowid<?'],
        ] as const) {
          const stmt = prepareHistFeedQuery(kdb.raw, sql);
          const plan = explainPlan(kdb.raw, stmt.sourceSQL, [5_000, 50]);
          assert.ok(
            plan.some((d) => d.startsWith('SEARCH messages_meta USING INDEX idx_messages_feed_rowid') && d.includes(range)),
            `[${phase}] expected idx_messages_feed_rowid range seek (${range}), got:\n${plan.join('\n')}`,
          );
          assert.doesNotMatch(plan.join('\n'), /SCAN messages_meta|TEMP B-TREE/i);
        }
      };

      verifyMainHistPlans('pre-ANALYZE');
      kdb.raw.exec('ANALYZE');
      verifyMainHistPlans('post-ANALYZE');

      const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir: path.join(dir, 'traces') });
      try {
        const feedStore = new FeedReadOnlyQueries(roCtx);

        // Count JSON.parse calls during main-chat historical pagination:
        // SQL pushdown must skip all 4,000 issue-scoped messages_meta rows in SQLite!
        const origParse = JSON.parse;
        let jsonParseCalls = 0;
        JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
          jsonParseCalls += 1;
          return origParse(...args);
        }) as typeof JSON.parse;
        let recentMain;
        try {
          recentMain = feedStore.readUnifiedRecentFeed(20, 'agent1', undefined, { scope: 'main' });
        } finally {
          JSON.parse = origParse;
        }

        assert.deepEqual(
          recentMain.map((it) => it.ref),
          ['m_no_about', 'm_null_about', 'm_empty_about', 'm_ws_about', 'm_num_about', 'inbox:1', 'inbox:2002'],
        );
        assert.ok(
          jsonParseCalls < 25,
          `Expected SQL pushdown to avoid JS JSON.parse over 4,000 issue messages, got ${jsonParseCalls} calls`,
        );

        const beforeHist = feedStore.readFeedBefore(4_010, 20, 'agent1', { scope: 'main' });
        assert.deepEqual(
          beforeHist.feed.map((it) => it.ref),
          ['m_no_about', 'm_null_about', 'm_empty_about', 'm_ws_about', 'm_num_about'],
        );
        assert.equal(beforeHist.more, false);

        const afterHist = feedStore.readFeedAfter(0, 20, 'agent1', { scope: 'main' });
        assert.deepEqual(
          afterHist.feed.map((it) => it.ref),
          ['m_no_about', 'm_null_about', 'm_empty_about', 'm_ws_about', 'm_num_about', 'inbox:1', 'inbox:2002'],
        );
        assert.equal(afterHist.more, false);

        // Verify paginated issue list COUNT(*) cache on page 1 and later pages, then invalidation on DB write
        let countExecs = 0;
        const origPrepare = roCtx.db.prepare.bind(roCtx.db);
        (roCtx.db as unknown as { prepare: typeof origPrepare }).prepare = ((sql: string) => {
          const stmt = origPrepare(sql);
          if (/^SELECT COUNT\(\*\) AS cnt FROM issues i\b/i.test(sql.trim())) {
            const origGet = stmt.get.bind(stmt);
            (stmt as unknown as { get: typeof origGet }).get = ((...params: Parameters<typeof origGet>) => {
              countExecs += 1;
              return origGet(...params);
            }) as typeof origGet;
          }
          return stmt;
        }) as typeof origPrepare;

        try {
          const p1 = queryIssueListPage(roCtx, { state: 'closed', limit: 30, cursor: 0 });
          assert.equal(p1.total, 150);
          assert.equal(countExecs, 1);

          const p1Again = queryIssueListPage(roCtx, { state: 'closed', limit: 30, cursor: 0 });
          assert.equal(p1Again.total, 150);
          assert.equal(countExecs, 1, 'Page 1 must reuse cached COUNT(*) on unchanged data_version');

          const p2 = queryIssueListPage(roCtx, { state: 'closed', limit: 30, cursor: 30 });
          const p3 = queryIssueListPage(roCtx, { state: 'closed', limit: 30, cursor: 60 });
          assert.equal(p2.total, 150);
          assert.equal(p3.total, 150);
          assert.equal(countExecs, 1, 'Paginated offset > 0 reads with unchanged data_version must reuse cached COUNT(*)');

          // External write bumps PRAGMA data_version -> invalidates cached COUNT(*)
          insIssue.run('I151', 151, 'Closed issue 151', now + 9999, now + 9999);
          const p2AfterWrite = queryIssueListPage(roCtx, { state: 'closed', limit: 30, cursor: 30 });
          assert.equal(p2AfterWrite.total, 151);
          assert.equal(countExecs, 2, 'DB write must invalidate cached COUNT(*)');
        } finally {
          (roCtx.db as unknown as { prepare: typeof origPrepare }).prepare = origPrepare;
        }
      } finally {
        roCtx.close();
      }
    } finally {
      kdb.close();
    }
  });

  it('eliminates TEMP B-TREE on queryActiveDeliverables, shields getOwnerLeftRail from unrelated writes, and uses idx_messages_actor_reqs on cold batchLoadAgentStats', () => {
    const { dir, dbPath } = makeStoreEnv('leaf-i5269-store-regressions-');
    const kdb = openKernelDb(dbPath);
    try {
      const now = Date.now();
      kdb.inTransaction(() => {
        const insActor = kdb.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'openai/gpt-5', 10000, 0, ?)`,
        );
        insActor.run('agent1', 'root', 'Master', null, null, 'idle', now);
        insActor.run('w1', 'worker', 'Worker 1', 'agent1', null, 'running', now);
        insActor.run('w2', 'worker', 'Worker 2', 'agent1', null, 'exited', now);

        const insIssue = kdb.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, owner_exposed_at, meta)
           VALUES (?, ?, ?, 'Body', ?, 1, 'agent1', 'user', ?, ?, ?, '{}')`,
        );
        for (let i = 1; i <= 20; i += 1) {
          insIssue.run(`I${i}`, i, `Exposed Issue ${i}`, i <= 10 ? 'doing' : 'done', now - 10_000 + i, now - 5_000 + i, now - 9_000 + i);
        }

        const insInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, console_seen_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (let i = 1; i <= 120; i += 1) {
          insInbox.run(
            'user',
            i % 10 === 0 ? 'user' : 'agent1',
            i % 10 === 0 ? 'issue.read' : 'issue_say',
            `I${((i - 1) % 20) + 1}`,
            JSON.stringify({ text: `Reply #${i}` }),
            now - 2_000 + i,
            now - 2_000 + i,
            null,
            now - 2_000 + i,
          );
        }
        // Future scheduled reply must remain hidden until deliver_at
        insInbox.run('user', 'agent1', 'report', 'I1', '{"text":"future"}', now + 60_000, null, null, now);

        const insDeliv = kdb.raw.prepare(
          `INSERT INTO deliverables
            (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source, content_excerpt)
           VALUES ('issue', ?, ?, ?, 'report.html', 'html', ?, ?, 'w1', ?, ?, ?, ?, ?, ?)`,
        );
        for (let i = 1; i <= 80; i += 1) {
          const ts = now - 5_000 + (i === 79 ? 80 : i); // I79 and I80 tie on maxAt
          insDeliv.run(`I${i}`, 0, `deliverables/I${i}/report.html`, 'link', `body:I${i}`, ts - 100, 0, `Body Report ${i}`, ts - 50, 0, `Body excerpt ${i}`);
          insDeliv.run(`I${i}`, 1, `deliverables/I${i}/report.html`, i % 2 === 0 ? 'embed' : 'link', `inbox:${i}`, ts, 1, `Comment Report ${i}`, ts, 0, `Comment excerpt ${i}`);
        }
        insDeliv.run('I999', 0, 'deliverables/I999/retired.html', 'link', 'body:I999', now + 500, 0, 'Retired', now + 500, 1, 'Retired excerpt');

        const insMsg = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES (?, ?, 't1', ?, ?, ?, ?, ?)`,
        );
        insMsg.run('m1', 'w1', 'user', 'input', 'First w1 task', now - 900, '{"src":"u"}');
        insMsg.run('m2', 'w1', 'assistant', 'assistant', 'Valid reply', now - 800, '{}');
        insMsg.run('m3', 'w1', 'assistant', 'message', 'Sent post', now - 700, '{}');
        insMsg.run('m4', 'w1', 'assistant', 'assistant', 'Retry', now - 600, '{"turnRetry":{"attempt":1}}');
        insMsg.run('m5', 'w1', 'assistant', 'delegate', 'Failed del', now - 500, '{"failed":true}');
        insMsg.run('m6', 'w1', 'system', 'turn_interrupted', 'Interrupted', now - 400, '{}');
      });

      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      try {
        const verifyPlans = (phase: string) => {
          const topGroupsPlan = explainPlan(store.db, ACTIVE_DELIVERABLES_TOP_GROUPS_SQL, []).join('\n');
          assert.match(
            topGroupsPlan,
            /USING COVERING INDEX idx_deliverables_active_group/,
            `[${phase}] ACTIVE_DELIVERABLES_TOP_GROUPS_SQL must use covering idx_deliverables_active_group:\n${topGroupsPlan}`,
          );
          assert.doesNotMatch(topGroupsPlan, /TEMP B-TREE/i, `[${phase}] ACTIVE_DELIVERABLES_TOP_GROUPS_SQL must have zero TEMP B-TREE:\n${topGroupsPlan}`);

          const hydratePairsPlan = explainPlan(store.db, buildActiveDeliverablesBySourcePairsSql(2), ['issue', 'I80', 'issue', 'I79']).join('\n');
          assert.match(
            hydratePairsPlan,
            /SEARCH d USING INDEX sqlite_autoindex_deliverables_1 \(source_kind=\? AND source_id=\?\)/,
            `[${phase}] deliverables pair hydration must use PK sqlite_autoindex_deliverables_1:\n${hydratePairsPlan}`,
          );
          assert.doesNotMatch(hydratePairsPlan, /TEMP B-TREE|SCAN (?:TABLE )?(?:deliverables|d)\b/i);
        };

        verifyPlans('pre-ANALYZE');
        kdb.raw.exec('ANALYZE');
        verifyPlans('post-ANALYZE');

        // 2. queryActiveDeliverables top-K early-stop parity vs full scan + immediate RYOW invalidation
        const top15 = queryActiveDeliverables(store.db, { limit: 15 });
        const allActive = queryActiveDeliverables(store.db);
        assert.equal(allActive.length, 80);
        assert.deepEqual(top15, allActive.slice(0, 15), '2-stage covering early-stop must match full dedup slice');
        const i80 = top15.find((r) => r.source_id === 'I80')!;
        assert.equal(i80.message_id, 'body:I80', 'must prefer front-stage body:* winner despite older body timestamp');
        assert.equal(i80.file_role, 'embed', 'must merge embed role from newer comment row onto body winner');
        assert.equal(i80.from_feed, 1);
        assert.equal(i80.content_excerpt, 'Body excerpt 80');

        kdb.raw.prepare(`UPDATE deliverables SET removed_from_source = 1 WHERE source_id = 'I80'`).run();
        const afterRetire = queryActiveDeliverables(store.db, { limit: 15 });
        assert.equal(afterRetire.some((r) => r.source_id === 'I80'), false, 'retired deliverable must disappear immediately');

        // 3. getOwnerLeftRail immunity to unrelated writes + immediate visibility on rail writes
        let railExposedScans = 0;
        const origStorePrep = store.db.prepare.bind(store.db);
        (store.db as unknown as { prepare: typeof origStorePrep }).prepare = ((sql: string) => {
          const stmt = origStorePrep(sql);
          if (/FROM issues\b.*owner_exposed_at IS NOT NULL/is.test(sql) && /\bSELECT id, num, title\b/i.test(sql)) {
            const origAll = stmt.all.bind(stmt);
            (stmt as unknown as { all: typeof origAll }).all = ((...params: Parameters<typeof origAll>) => {
              railExposedScans += 1;
              return origAll(...params);
            }) as typeof origAll;
          }
          return stmt;
        }) as typeof origStorePrep;

        try {
          const railInitial = store.getOwnerLeftRail({ nowMs: now });
          assert.equal(railInitial.counts.totalExposed, 20);
          assert.equal(railExposedScans, 1, 'cold getOwnerLeftRail must scan exposed issues once');

          for (let i = 1; i <= 5; i += 1) {
            kdb.raw
              .prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'message', ?, 'upsert', '{}')`)
              .run(now + i, `bg-msg-${i}`);
            kdb.raw
              .prepare(`INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta) VALUES (?, 'w1', 1000000, 1, 0, ?, '{}')`)
              .run(`acc-bg-${i}`, now + i);
          }
          const railAfterUnrelated = store.getOwnerLeftRail({ nowMs: now + 10 });
          assert.deepEqual(railAfterUnrelated, railInitial, 'unrelated writes must preserve projected rail');
          assert.equal(railExposedScans, 1, 'unrelated non-rail writes must execute zero exposed-issues rescans');

          // Mutating an exposed issue immediately updates getOwnerLeftRail with zero stale read
          kdb.raw.prepare(`UPDATE issues SET title = 'Updated Exposed I1', updated_at = ? WHERE id = 'I1'`).run(now + 50);
          kdb.raw
            .prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'issue', 'I1', 'upsert', '{}')`)
            .run(now + 50);
          const railAfterIssueEdit = store.getOwnerLeftRail({ nowMs: now + 60 });
          const updatedI1 = [...railAfterIssueEdit.pending, ...railAfterIssueEdit.recent].find((it) => it.id === 'I1');
          assert.equal(updatedI1?.title, 'Updated Exposed I1');
          assert.equal(railExposedScans, 2, 'rail-domain issue mutation must invalidate and rescan exposed issues');
        } finally {
          (store.db as unknown as { prepare: typeof origStorePrep }).prepare = origStorePrep;
        }

        // 4. Cold batchLoadAgentStats covering-index path (idx_messages_actor_reqs)
        const coldRo = openReadOnlyDb(dbPath);
        try {
          const capturedSqls: string[] = [];
          const origPrep = coldRo.prepare.bind(coldRo);
          (coldRo as unknown as { prepare: typeof origPrep }).prepare = ((sql: string) => {
            capturedSqls.push(sql);
            return origPrep(sql);
          }) as typeof origPrep;
          const coldStats = batchLoadAgentStats(coldRo, ['agent1', 'w1', 'w2']);
          assert.ok(
            capturedSqls.some((s) => s.includes('INDEXED BY idx_messages_actor_reqs')),
            `Expected cold batchLoadAgentStats to use idx_messages_actor_reqs, got:\n${capturedSqls.join('\n---\n')}`,
          );
          assert.equal(
            capturedSqls.some((s) => s.includes('SELECT MAX(rowid) FROM messages_meta WHERE actor_id = ids.column1') && s.includes('AS min_ts')),
            false,
            'Cold misses must skip redundant fingerprint scan',
          );
          const coldCoverSql = capturedSqls.find((s) => s.includes('INDEXED BY idx_messages_actor_reqs'))!;
          const coldCoverPlan = explainPlan(kdb.raw, coldCoverSql, ['agent1', 'w1', 'w2']).join('\n');
          assert.match(coldCoverPlan, /SEARCH messages_meta USING (?:COVERING )?INDEX idx_messages_actor_reqs \(actor_id=\?\)/);
          assert.match(coldCoverPlan, /USING COVERING INDEX idx_messages_actor_rowid/);
          assert.match(coldCoverPlan, /USING COVERING INDEX idx_messages_actor_kind_created/);
          assert.match(coldCoverPlan, /USING COVERING INDEX idx_messages_actor_created/);
          assert.doesNotMatch(coldCoverPlan, /TEMP B-TREE/);
          assert.deepEqual(coldStats.msgStatsMap.get('w1'), { total: 6, reqs: 2, sent: 1, started: now - 900 });
          assert.deepEqual(coldStats.firstInputMap.get('w1'), { summary: 'First w1 task', meta: '{"src":"u"}' });
          assert.deepEqual(coldStats.lastMsgMap.get('w1'), { id: 'm3', kind: 'message', created_at: now - 700 });
          assert.deepEqual(coldStats.kidsStatsMap.get('agent1'), { kids: 2, ended: 1 });
        } finally {
          coldRo.close();
        }
      } finally {
        store.close();
      }
    } finally {
      kdb.close();
    }
  });

  it('owner-rail batches MAX(deliverables.at) across closedUnread issues in a single PK-indexed GROUP BY query (no per-issue loop or table scan)', () => {
    const { dbPath } = makeStoreEnv('leaf-owner-rail-deliv-batch-');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      kdb.inTransaction(() => {
        const insIssue = kdb.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, meta, owner_exposed_at)
           VALUES (?, ?, ?, '', 'done', 2, 'agent1', 'agent1', ?, ?, '{"closedUnread":true}', ?)`,
        );
        const insDeliv = kdb.raw.prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
           VALUES ('issue', ?, ?, ?, ?, 'html', 'embed', ?, 'agent1', ?, 0, 'Report', ?, 0)`,
        );
        for (let i = 1; i <= 5; i += 1) {
          const id = `I${500 + i}`;
          insIssue.run(id, 500 + i, `Closed Unread ${i}`, now - 10_000, now - 5_000, now - 10_000);
          insDeliv.run(id, 0, `/tmp/deliverables/${id}/r1.html`, 'r1.html', `body:${id}`, now + 100 + i * 100, now + 100 + i * 100);
          insDeliv.run(id, 1, `/tmp/deliverables/${id}/r2.html`, 'r2.html', `body:${id}`, now + 1_000 + i * 100, now + 1_000 + i * 100);
        }
      });

      const coldRo = openReadOnlyDb(dbPath);
      try {
        const capturedBatchDelivSqls: string[] = [];
        const capturedExposedSqls: string[] = [];
        const origPrep = coldRo.prepare.bind(coldRo);
        (coldRo as unknown as { prepare: typeof origPrep }).prepare = ((sql: string) => {
          if (sql.includes('FROM deliverables') && sql.includes('MAX(at)')) capturedBatchDelivSqls.push(sql);
          if (sql.includes('FROM issues') && sql.includes('has_deliverable')) capturedExposedSqls.push(sql);
          return origPrep(sql);
        }) as typeof origPrep;

        const rail = queryOwnerLeftRail(coldRo);
        assert.equal(rail.pending.length, 5);
        assert.equal(
          capturedBatchDelivSqls.length,
          1,
          `Expected exactly 1 batched deliverables query across 5 closedUnread issues, got ${capturedBatchDelivSqls.length}:\n${capturedBatchDelivSqls.join('\n---\n')}`,
        );
        assert.match(capturedBatchDelivSqls[0]!, /GROUP BY source_id/i);
        const plan = explainPlan(kdb.raw, capturedBatchDelivSqls[0]!, ['I501', 'I502', 'I503', 'I504', 'I505']).join('\n');
        assert.doesNotMatch(plan, /\bSCAN\s+deliverables\b/i, `Expected PK index seek on deliverables, got:\n${plan}`);
        assert.equal(capturedExposedSqls.length, 1);
        const exposedPlan = explainPlan(kdb.raw, capturedExposedSqls[0]!, []).join('\n');
        assert.doesNotMatch(exposedPlan, /\bSCAN\s+(?:deliverables|d)\b/i, `Expected PK index seek for has_deliverable EXISTS, got:\n${exposedPlan}`);
        for (let i = 1; i <= 5; i += 1) {
          const item = rail.pending.find((p) => p.id === `I${500 + i}`);
          assert.ok(item);
          assert.equal(item.lastActivityAt, now + 1_000 + i * 100);
        }
      } finally {
        coldRo.close();
      }
    } finally {
      kdb.close();
    }
  });
});
