import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  PARENT_INPUT_SQL,
  FeedReadOnlyQueries,
  INBOX_SEQ_BASE,
  OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL,
  ReadOnlyStoreContext,
  buildDueScheduledIssueInboxDrainedSql,
  buildDueScheduledIssueInboxUndrainedSql,
  buildInboxReceipt,
  buildLatestIssueInboxDeltaSql,
  buildLatestIssueInboxForIssueSql,
  buildNextScheduledIssueInboxDrainedSql,
  buildNextScheduledIssueInboxUndrainedSql,
  buildOwnerRailInboxDeltaSql,
  buildOwnerRailOwnerAuthoredInboxSql,
  buildOwnerRailUserInboxSql,
  buildShadowedDelayedInboxSql,
  deliveredInboxSqlPredicate,
  mapHistoricalFeedRow,
  mapInboxFeedRow,
  mapInboxReplyRow,
  ownerPendingEligibleAiInboxSqlPredicate,
  queryLatestIssueReceipts,
  queryOwnerLeftRail,
  WORKER_MAIL_SQL,
} from '../src/index.ts';
import { createFullStoreFixture, explainPlan } from './helpers/db.ts';
import { useTempDirs } from './helpers/tmp.ts';

function assertNoInboxTableScan(plan: string[], label: string): void {
  const hasInboxScan = plan.some((d) => /\bSCAN\s+inbox\b/i.test(d));
  assert.equal(hasInboxScan, false, `${label}: unexpected full table SCAN inbox:\n${plan.join('\n')}`);
}

function seedAnalyzedDb(dbPath: string, now: number) {
  const kdb = openKernelDb(dbPath);
  const insIssue = kdb.raw.prepare(
    `INSERT INTO issues (id, num, title, body, status, priority, created_by, created_at, updated_at, owner_exposed_at, meta)
     VALUES (?, ?, ?, '', ?, 2, 'agent1', ?, ?, ?, '{}')`,
  );
  const insInbox = kdb.raw.prepare(
    `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, console_seen_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  kdb.inTransaction(() => {
    kdb.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`)
      .run(now);
    for (let i = 1; i <= 120; i += 1) {
      insIssue.run(
        `I${i}`,
        i,
        `Issue ${i}`,
        i <= 40 ? 'doing' : 'done',
        now - 1_000_000 + i * 100,
        now - 500_000 + i * 100,
        now - 900_000 + i * 100,
      );
    }
    for (let i = 1; i <= 6_000; i += 1) {
      const ts = now - 6_000_000 + i * 500;
      const refId = `I${(i % 120) + 1}`;
      const isUserTarget = i % 23 === 0;
      const isUserSender = !isUserTarget && i % 37 === 0;
      const target = isUserTarget ? 'user' : `worker-${i % 80}`;
      const sender = isUserSender ? 'user' : `agent-${i % 30}`;
      const kind = isUserTarget || isUserSender ? 'issue_say' : i % 5 === 0 ? 'alarm' : 'message';
      const drained = target === 'user' ? null : ts + 200;
      const seen = target === 'user' && i < 5_950 ? ts + 400 : null;
      insInbox.run(target, sender, kind, refId, JSON.stringify({ text: `msg ${i}` }), ts, drained, seen, ts);
    }
    insInbox.run('user', 'agent-1', 'issue_say', 'I1', JSON.stringify({ text: 'scheduled future' }), now + 60_000, null, null, now);
  });
  kdb.raw.exec('ANALYZE');
  return kdb;
}

describe('Indexed inbox query plans & functional regressions', () => {
  const { makeStoreEnv } = useTempDirs('leaf-i4098-');

  it('Item 1: stmtCountShadowedDelayedInbox & stmtShadowedDelayedInbox use idx_inbox_scheduled + idx_inbox_drained_at and preserve exact semantics', (t) => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4098-item1-');
    const now = 1_770_000_000_000;
    const kdb = seedAnalyzedDb(dbPath, now);
    try {
      const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const countPlan = explainPlan(kdb.raw, ro.stmtCountShadowedDelayedInbox.sourceSQL, [6000, now - 1000, now]);
        assertNoInboxTableScan(countPlan, 'stmtCountShadowedDelayedInbox');
        assert.ok(
          countPlan.some((d) => d.includes('idx_inbox_scheduled')),
          `Expected idx_inbox_scheduled in stmtCountShadowedDelayedInbox:\n${countPlan.join('\n')}`,
        );
        assert.ok(
          countPlan.some((d) => d.includes('idx_inbox_drained_at')),
          `Expected idx_inbox_drained_at in stmtCountShadowedDelayedInbox:\n${countPlan.join('\n')}`,
        );
        assert.equal(
          countPlan.some((d) => d.includes('INTEGER PRIMARY KEY') && d.includes('rowid<?')),
          false,
          `stmtCountShadowedDelayedInbox must not full-scan via INTEGER PRIMARY KEY (rowid<?):\n${countPlan.join('\n')}`,
        );

        const fetchPlan = explainPlan(
          kdb.raw,
          buildShadowedDelayedInboxSql({ lockScheduledIndex: true, lockDrainedIndex: true }),
          [6000, now - 1000, now, 20, 0],
        );
        assertNoInboxTableScan(fetchPlan, 'stmtShadowedDelayedInbox');
        assert.ok(
          fetchPlan.some((d) => d.includes('idx_inbox_scheduled')) &&
            fetchPlan.some((d) => d.includes('idx_inbox_drained_at')),
          `Expected idx_inbox_scheduled + idx_inbox_drained_at in stmtShadowedDelayedInbox:\n${fetchPlan.join('\n')}`,
        );

        const tBase = now + 10_000;
        const ins = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
           VALUES (?, ?, ?, 'I1', ?, ?, ?, ?)`,
        );
        let undrainedDueSeq = 0;
        let drainedDueSeq = 0;
        let shadowSeq = 0;
        kdb.inTransaction(() => {
          undrainedDueSeq = Number(
            ins.run('user', 'root', 'issue_say', JSON.stringify({ text: 'delayed undrained' }), tBase + 1_000, null, tBase - 2_000)
              .lastInsertRowid,
          );
          drainedDueSeq = Number(
            ins.run('root', 'user', 'issue_say', JSON.stringify({ text: 'delayed owner drained' }), tBase + 2_000, tBase + 2_500, tBase - 1_500)
              .lastInsertRowid,
          );
          ins.run('user', 'root', 'issue_say', JSON.stringify({ text: 'pre-due cancelled' }), tBase + 1_500, tBase + 500, tBase - 1_000);
          ins.run('user', 'root', 'issue_say', JSON.stringify({ text: 'payload cancelled', cancelled: true }), tBase + 1_600, null, tBase - 1_000);
          ins.run('user', 'root', 'issue_say', JSON.stringify({ text: 'sched cancelled', _schedule: { cancelled: 1 } }), tBase + 1_700, null, tBase - 1_000);
          ins.run('user', 'root', 'issue_say', JSON.stringify({ text: 'cc row', cc: 1 }), tBase + 1_800, null, tBase - 1_000);
          ins.run('user', 'root', 'alarm', JSON.stringify({ text: 'alarm row' }), tBase + 1_900, null, tBase - 1_000);
          ins.run('user', 'root', 'issue_say', JSON.stringify({ text: 'still future' }), tBase + 9_000, null, tBase - 1_000);
          shadowSeq = Number(
            ins.run('user', 'root', 'issue_say', JSON.stringify({ text: 'shadow immediate' }), tBase, null, tBase)
              .lastInsertRowid,
          );
        });

        assert.equal(ro.countShadowedDelayedInbox(shadowSeq, tBase, tBase), 0);
        assert.equal(ro.countShadowedDelayedInbox(shadowSeq, tBase, tBase - 100), 0);
        assert.equal(ro.countShadowedDelayedInbox(shadowSeq, tBase, tBase + 1_500), 1);
        assert.equal(ro.countShadowedDelayedInbox(shadowSeq, tBase, tBase + 5_000), 2);
        assert.equal(ro.countShadowedDelayedInbox(shadowSeq, tBase, tBase + 9_500), 3);

        const feedRo = new FeedReadOnlyQueries(ro);
        t.mock.method(Date, 'now', () => tBase + 5_000);
        const catchup = feedRo.readFeedAfter(INBOX_SEQ_BASE + shadowSeq, 10, 'root');
        assert.deepEqual(
          catchup.feed.map((f) => f.seq),
          [INBOX_SEQ_BASE + undrainedDueSeq, INBOX_SEQ_BASE + drainedDueSeq],
        );
        const second = feedRo.readFeedAfter(catchup.at, 10, 'root');
        assert.deepEqual(second.feed, []);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
    }
  });

  it('Item 2: receipts-ro uses indexed scheduled/delta/per-issue queries and handles schedule expiration incrementally without cache wipe', (t) => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4098-item2-');
    const now = 1_770_000_000_000;
    const kdb = seedAnalyzedDb(dbPath, now);
    try {
      const nextUndrainedPlan = explainPlan(kdb.raw, buildNextScheduledIssueInboxUndrainedSql(), [now]);
      assertNoInboxTableScan(nextUndrainedPlan, 'receipts-ro nextScheduledUndrained');
      assert.ok(
        nextUndrainedPlan.some((d) => d.includes('idx_inbox_scheduled')),
        `Expected idx_inbox_scheduled:\n${nextUndrainedPlan.join('\n')}`,
      );
      assert.equal(
        nextUndrainedPlan.some((d) => d.includes('idx_inbox_ref_id') || /TEMP B-TREE/i.test(d)),
        false,
        `nextScheduledUndrained must not use idx_inbox_ref_id or TEMP B-TREE:\n${nextUndrainedPlan.join('\n')}`,
      );

      const nextDrainedPlan = explainPlan(kdb.raw, buildNextScheduledIssueInboxDrainedSql(), [now]);
      assertNoInboxTableScan(nextDrainedPlan, 'receipts-ro nextScheduledDrained');
      assert.ok(
        nextDrainedPlan.some((d) => d.includes('idx_inbox_drained_at')),
        `Expected idx_inbox_drained_at:\n${nextDrainedPlan.join('\n')}`,
      );
      assert.equal(
        nextDrainedPlan.some((d) => d.includes('idx_inbox_ref_id')),
        false,
        `nextScheduledDrained must not use idx_inbox_ref_id:\n${nextDrainedPlan.join('\n')}`,
      );

      const dueUndrainedPlan = explainPlan(kdb.raw, buildDueScheduledIssueInboxUndrainedSql(true), [now, now + 1000, 6000]);
      assertNoInboxTableScan(dueUndrainedPlan, 'receipts-ro dueScheduledUndrained');
      assert.ok(
        dueUndrainedPlan.some((d) => d.includes('idx_inbox_scheduled')),
        `Expected idx_inbox_scheduled:\n${dueUndrainedPlan.join('\n')}`,
      );

      const dueDrainedPlan = explainPlan(kdb.raw, buildDueScheduledIssueInboxDrainedSql(true), [now, now + 1000, 6000]);
      assertNoInboxTableScan(dueDrainedPlan, 'receipts-ro dueScheduledDrained');
      assert.ok(
        dueDrainedPlan.some((d) => d.includes('idx_inbox_drained_at')),
        `Expected idx_inbox_drained_at:\n${dueDrainedPlan.join('\n')}`,
      );

      const deltaPlan = explainPlan(kdb.raw, buildLatestIssueInboxDeltaSql(), [6000, now]);
      assertNoInboxTableScan(deltaPlan, 'receipts-ro delta');
      assert.ok(
        deltaPlan.some((d) => d.includes('INTEGER PRIMARY KEY') && d.includes('rowid>?')),
        `Expected INTEGER PRIMARY KEY (rowid>?) for delta:\n${deltaPlan.join('\n')}`,
      );
      assert.equal(
        deltaPlan.some((d) => d.includes('idx_inbox_ref_id') || /TEMP B-TREE/i.test(d)),
        false,
        `delta must not use idx_inbox_ref_id or TEMP B-TREE:\n${deltaPlan.join('\n')}`,
      );

      const perIssuePlan = explainPlan(kdb.raw, buildLatestIssueInboxForIssueSql(), ['I1', now]);
      assertNoInboxTableScan(perIssuePlan, 'receipts-ro latestForIssue');
      assert.ok(
        perIssuePlan.some((d) => d.includes('idx_inbox_ref_id') && d.includes('ref_id=?')),
        `Expected idx_inbox_ref_id (ref_id=?) for latestForIssue:\n${perIssuePlan.join('\n')}`,
      );
      assert.equal(
        perIssuePlan.some((d) => /TEMP B-TREE/i.test(d)),
        false,
        `latestForIssue must not use TEMP B-TREE:\n${perIssuePlan.join('\n')}`,
      );

      const t0 = now + 100_000;
      const ins = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let olderUserSeq = 0;
      let latestUserSeq = 0;
      let delayedNewerSeq = 0;
      let delayedShadowedSeq = 0;
      let newerImmediateSeq = 0;
      let rescheduledSeq = 0;
      kdb.inTransaction(() => {
        olderUserSeq = Number(
          ins.run('root', 'user', 'issue_say', 'IA', JSON.stringify({ text: 'older' }), t0 - 200, t0 - 100, t0 - 200).lastInsertRowid,
        );
        latestUserSeq = Number(
          ins.run('root', 'user', 'issue_say', 'IA', JSON.stringify({ text: 'latest pending' }), t0 - 50, null, t0 - 50).lastInsertRowid,
        );
        ins.run('root', 'user', 'issue_say', 'IB', JSON.stringify({ text: 'user asks' }), t0 - 40, null, t0 - 40);
        delayedNewerSeq = Number(
          ins.run('user', 'root', 'issue_say', 'IB', JSON.stringify({ text: 'scheduled agent reply' }), t0 + 5_000, null, t0 - 30).lastInsertRowid,
        );
        delayedShadowedSeq = Number(
          ins.run('user', 'root', 'issue_say', 'IC', JSON.stringify({ text: 'old delayed agent' }), t0 + 5_000, null, t0 - 20).lastInsertRowid,
        );
        newerImmediateSeq = Number(
          ins.run('root', 'user', 'issue_say', 'IC', JSON.stringify({ text: 'newer immediate user' }), t0 - 10, null, t0 - 10).lastInsertRowid,
        );
        ins.run('user', 'root', 'issue_say', 'ID', JSON.stringify({ text: 'id old delayed' }), t0 + 5_000, null, t0 - 20);
        ins.run('root', 'user', 'issue_say', 'ID', JSON.stringify({ text: 'id newer user' }), t0 - 5, null, t0 - 5);
        rescheduledSeq = Number(
          ins.run('root', 'user', 'issue_say', 'IE', JSON.stringify({ text: 'rescheduled user' }), t0 + 50_000, null, t0 - 5).lastInsertRowid,
        );
      });

      const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
      let fakeNow = t0;
      t.mock.method(Date, 'now', () => fakeNow);
      try {
        const res0 = queryLatestIssueReceipts(ro.db, ['IA', 'IB', 'IC', 'IE', 'INONE'], 'root');
        assert.equal(res0.receipts.get('IA')?.replyId, `inbox:${latestUserSeq}`);
        assert.equal(res0.receipts.get('IA')?.readAt, undefined);
        assert.equal(res0.receipts.has('IB'), true);
        assert.equal(res0.receipts.get('IC')?.replyId, `inbox:${newerImmediateSeq}`);
        assert.equal(res0.hasLiveInbox.has('IE'), false);
        assert.equal(res0.hasLiveInbox.has('INONE'), false);

        kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(t0 + 10, latestUserSeq);
        const resDrain = queryLatestIssueReceipts(ro.db, ['IA'], 'root');
        assert.equal(resDrain.receipts.get('IA')?.readAt, t0 + 10);

        fakeNow = t0 + 6_000;
        const resDue = queryLatestIssueReceipts(ro.db, ['IB', 'IC', 'ID'], 'root');
        assert.equal(resDue.hasLiveInbox.has('IB'), true);
        assert.equal(resDue.receipts.has('IB'), false);
        assert.ok(delayedNewerSeq > 0 && delayedShadowedSeq < newerImmediateSeq);
        assert.equal(resDue.receipts.get('IC')?.replyId, `inbox:${newerImmediateSeq}`);
        assert.equal(resDue.receipts.has('ID'), true);

        kdb.raw.prepare(`UPDATE inbox SET deliver_at = ? WHERE seq = ?`).run(fakeNow - 1, rescheduledSeq);
        const resResched = queryLatestIssueReceipts(ro.db, ['IE'], 'root');
        assert.equal(resResched.receipts.get('IE')?.replyId, `inbox:${rescheduledSeq}`);

        kdb.raw.prepare(`UPDATE inbox SET drained_at = NULL WHERE seq = ?`).run(latestUserSeq);
        const rwFirst = queryLatestIssueReceipts(kdb.raw, ['IA'], 'root');
        assert.equal(rwFirst.receipts.get('IA')?.replyId, `inbox:${latestUserSeq}`);
        assert.equal(rwFirst.receipts.get('IA')?.readAt, undefined);
        kdb.raw.prepare(`DELETE FROM inbox WHERE seq = ?`).run(latestUserSeq);
        const rwAfterDelete = queryLatestIssueReceipts(kdb.raw, ['IA'], 'root');
        assert.equal(rwAfterDelete.receipts.get('IA')?.replyId, `inbox:${olderUserSeq}`);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
    }
  });

  it('Item 3: owner-rail-ro uses indexed user/owner-authored/delta queries and matches reference SQL aggregation across all edge cases', () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4098-item3-');
    const now = 1_770_000_000_000;
    const kdb = seedAnalyzedDb(dbPath, now);
    try {
      const userPlan = explainPlan(kdb.raw, buildOwnerRailUserInboxSql(true));
      assertNoInboxTableScan(userPlan, 'owner-rail userInbox');
      assert.ok(
        userPlan.some((d) => (d.includes('idx_inbox_console_unseen') || d.includes('idx_inbox_pending')) && d.includes('target_actor_id=?')),
        `Expected target_actor_id index search for owner-rail userInbox:\n${userPlan.join('\n')}`,
      );

      const ownerAuthoredPlan = explainPlan(kdb.raw, buildOwnerRailOwnerAuthoredInboxSql(true, true));
      assertNoInboxTableScan(ownerAuthoredPlan, 'owner-rail ownerAuthored');
      const senderIndexHits = ownerAuthoredPlan.filter((d) => d.includes('idx_inbox_sender_created_seq_desc'));
      assert.ok(
        senderIndexHits.length >= 9,
        `Expected idx_inbox_sender_created_seq_desc on every owner-authored UNION ALL branch:\n${ownerAuthoredPlan.join('\n')}`,
      );

      const deltaPlan = explainPlan(kdb.raw, buildOwnerRailInboxDeltaSql(true), [6000]);
      assertNoInboxTableScan(deltaPlan, 'owner-rail delta');
      assert.ok(
        deltaPlan.some((d) => d.includes('INTEGER PRIMARY KEY') && d.includes('rowid>?')),
        `Expected INTEGER PRIMARY KEY (rowid>?) for owner-rail delta:\n${deltaPlan.join('\n')}`,
      );

      const t0 = now + 200_000;
      const insIssue = kdb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_by, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, '', ?, 1, 'user', ?, ?, ?, '{}')`,
      );
      const insInbox = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, console_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let delayedEdgeSeq = 0;
      kdb.inTransaction(() => {
        insIssue.run('IE1', 9001, 'Edge quiet/cc/invalid JSON', 'doing', t0 - 10_000, t0 - 10_000, t0 - 10_000);
        insIssue.run('IE2', 9002, 'Edge delayed + console_seen_at', 'doing', t0 - 10_000, t0 - 10_000, t0 - 10_000);
        insIssue.run('IE3', 9003, 'Edge owner senders & issue.closed', 'doing', t0 - 10_000, t0 - 10_000, t0 - 10_000);

        insInbox.run('user', 'agent-1', 'issue_say', 'IE1', JSON.stringify({ cc: true, text: 'cc' }), t0 - 500, null, null, t0 - 500);
        insInbox.run('user', 'agent-1', 'issue_say', 'IE1', JSON.stringify({ signal: ' QUIET ', text: 'quiet' }), t0 - 400, null, null, t0 - 400);
        insInbox.run('user', 'agent-1', 'issue_say', 'IE1', JSON.stringify({ cancelled: 1, text: 'cancelled' }), t0 - 300, null, null, t0 - 300);
        insInbox.run('user', 'agent-1', 'issue_say', 'IE1', JSON.stringify({ text: 'pre-due' }), t0 - 200, t0 - 250, null, t0 - 250);
        insInbox.run('user', 'agent-1', 'issue_say', 'IE1', '{not-valid-json', t0 - 100, null, null, t0 - 100);

        const immSeq = Number(
          insInbox.run('user', 'agent-1', 'issue_say', 'IE2', JSON.stringify({ text: 'imm' }), t0 - 1_000, null, t0 - 900, t0 - 1_000)
            .lastInsertRowid,
        );
        delayedEdgeSeq = Number(
          insInbox.run('user', 'agent-1', 'issue_say', 'IE2', JSON.stringify({ text: 'delayed' }), t0 + 3_000, null, t0 - 500, t0 - 800)
            .lastInsertRowid,
        );
        kdb.raw
          .prepare(
            `INSERT OR REPLACE INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, updated_at)
             VALUES ('IE2', ?, ?, 0, ?)`,
          )
          .run(Math.max(immSeq, delayedEdgeSeq) + 10, t0 - 500, t0 - 500);

        insInbox.run('root', 'IM:Feishu:ou_99', 'issue_say', 'IE3', JSON.stringify({ text: 'from im' }), t0 - 600, t0 - 500, null, t0 - 600);
        insInbox.run('root', ' User ', 'issue_say', 'IE3', JSON.stringify({ text: 'padded user' }), t0 - 500, t0 - 400, null, t0 - 500);
        insInbox.run('user', 'agent-1', 'issue.closed', 'IE3', JSON.stringify({ text: 'closed notice' }), t0 - 400, null, null, t0 - 400);
      });

      const runReferenceSql = (db: DatabaseSync, ids: string[], evalNow: number) => {
        const pendingPred = ownerPendingEligibleAiInboxSqlPredicate('');
        const ph = ids.map(() => '?').join(', ');
        const rows = db
          .prepare(
            `SELECT
               ref_id,
               MAX(CASE WHEN ${pendingPred} THEN seq ELSE 0 END) AS max_seq,
               MAX(CASE
                 WHEN (
                   target_actor_id = 'user'
                   AND (
                     kind = 'issue.closed'
                     OR NOT json_valid(payload)
                     OR (
                       COALESCE(json_extract(payload, '$.cc'), 0) != 1
                       AND COALESCE(LOWER(TRIM(CAST(json_extract(payload, '$.signal') AS TEXT))), '') != 'quiet'
                     )
                   )
                 ) OR (
                   (LOWER(TRIM(COALESCE(sender_id, ''))) IN ('user', 'owner') OR sender_id LIKE 'im:%')
                   AND kind IN ('issue_say', 'issue.closed')
                   AND (NOT json_valid(payload) OR COALESCE(json_extract(payload, '$.cc'), 0) != 1)
                 )
                 THEN MAX(created_at, deliver_at) ELSE 0 END) AS max_created_at,
               MAX(CASE
                 WHEN ${pendingPred}
                   AND deliver_at > created_at
                   AND (console_seen_at IS NULL OR console_seen_at < deliver_at)
                 THEN deliver_at ELSE 0 END) AS max_unseen_delayed_deliver_at
             FROM inbox
             WHERE ref_id IN (${ph})
               AND ${deliveredInboxSqlPredicate('')}
               AND LOWER(TRIM(COALESCE(kind, ''))) NOT IN (${OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL})
             GROUP BY ref_id`,
          )
          .all(...ids, evalNow) as Array<{
          ref_id: string;
          max_seq: number;
          max_created_at: number;
          max_unseen_delayed_deliver_at: number;
        }>;
        return new Map(rows.map((r) => [r.ref_id, r]));
      };

      const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const railBefore = queryOwnerLeftRail(ro.db, { nowMs: t0 });
        const refBefore = runReferenceSql(ro.db, ['I1', 'I2', 'IE1', 'IE2', 'IE3'], t0);
        for (const id of ['I1', 'I2', 'IE1', 'IE2', 'IE3']) {
          const item = [...railBefore.pending, ...railBefore.recent].find((x) => x.id === id);
          assert.ok(item, `Expected ${id} in railBefore`);
          const ref = refBefore.get(id);
          assert.equal(item.latestVisibleSeq, Number(ref?.max_seq ?? 0), `${id} latestVisibleSeq parity before due`);
        }
        const ie2Before = railBefore.recent.find((x) => x.id === 'IE2');
        assert.ok(ie2Before, 'IE2 must be in recent before delayed message is due');
        const ie3Before = railBefore.recent.find((x) => x.id === 'IE3');
        assert.ok(ie3Before, 'IE3 must stay in recent (only owner messages + issue.closed)');
        assert.equal(ie3Before.lastActivityAt, t0 - 400);

        const railAfterDue = queryOwnerLeftRail(ro.db, { nowMs: t0 + 4_000 });
        const ie2Due = railAfterDue.pending.find((x) => x.id === 'IE2');
        assert.ok(ie2Due, 'IE2 must float to pending once delayed message is due with console_seen_at < deliver_at');
        assert.equal(ie2Due.isUnread, true);
        assert.equal(ie2Due.lastActivityAt, t0 + 3_000);

        const railBackInTime = queryOwnerLeftRail(ro.db, { nowMs: t0 });
        assert.ok(railBackInTime.recent.some((x) => x.id === 'IE2'), 'IE2 returns to recent when queried at earlier nowMs');

        kdb.raw.prepare(`UPDATE inbox SET console_seen_at = ? WHERE seq = ?`).run(t0 + 3_500, delayedEdgeSeq);
        const railSeen = queryOwnerLeftRail(ro.db, { nowMs: t0 + 4_000 });
        assert.ok(railSeen.recent.some((x) => x.id === 'IE2'), 'IE2 sinks to recent after console_seen_at >= deliver_at');

        kdb.raw.prepare(`UPDATE inbox SET console_seen_at = NULL WHERE seq = ?`).run(delayedEdgeSeq);
        const railRollback = queryOwnerLeftRail(ro.db, { nowMs: t0 + 4_000 });
        assert.ok(railRollback.pending.some((x) => x.id === 'IE2'), 'IE2 floats back to pending if console_seen_at cleared');

        const deltaSeq = Number(
          insInbox.run('user', 'agent-1', 'issue_say', 'IE3', JSON.stringify({ text: 'new ai msg' }), t0 + 5_000, null, null, t0 + 5_000)
            .lastInsertRowid,
        );
        const railDelta = queryOwnerLeftRail(ro.db, { nowMs: t0 + 5_000 });
        const ie3Delta = railDelta.pending.find((x) => x.id === 'IE3');
        assert.ok(ie3Delta, 'IE3 floats to pending after delta AI message');
        assert.equal(ie3Delta.latestVisibleSeq, deltaSeq);
        assert.equal(ie3Delta.lastActivityAt, t0 + 5_000);

        const rwRail1 = queryOwnerLeftRail(kdb.raw, { nowMs: t0 + 5_000 });
        assert.ok(rwRail1.pending.some((x) => x.id === 'IE2'));
        kdb.raw.prepare(`UPDATE inbox SET console_seen_at = ? WHERE seq = ?`).run(t0 + 3_500, delayedEdgeSeq);
        const rwRail2 = queryOwnerLeftRail(kdb.raw, { nowMs: t0 + 5_000 });
        assert.ok(rwRail2.recent.some((x) => x.id === 'IE2'), 'same-connection write must invalidate OwnerRailInboxIndex via total_changes()');
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
    }
  });

  it('worker rounds mail history uses ordered inbox indexes without temporary sorting', () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i5292-rounds-plan-');
    const now = 1_770_000_000_000;
    const kdb = seedAnalyzedDb(dbPath, now);
    try {
      const parentPlan = explainPlan(
        kdb.raw,
        `${PARENT_INPUT_SQL} ORDER BY seq DESC LIMIT ?`,
        ['worker-1', 'root', 'root', 50],
      );
      assert.ok(
        parentPlan.some((d) => /idx_inbox_worker_target_seq_desc/i.test(d)),
        `parent mail must seek worker target by descending seq:\n${parentPlan.join('\n')}`,
      );
      assert.equal(parentPlan.some((d) => /USE TEMP B-TREE/i.test(d)), false, parentPlan.join('\n'));

      const reportPlan = explainPlan(
        kdb.raw,
        `${WORKER_MAIL_SQL} AND sender_id = ? AND target_actor_id IN (?, ?, 'root')
          AND kind = 'message'
          AND CASE WHEN json_valid(payload) THEN json_type(payload, '$.body') = 'text' END
          ORDER BY created_at DESC, seq DESC LIMIT ?`,
        ['agent-1', 'worker-1', 'root', 50],
      );
      assert.ok(
        reportPlan.some((d) => /idx_inbox_sender_created_seq_desc/i.test(d)),
        `worker reports must stream sender/created/seq order:\n${reportPlan.join('\n')}`,
      );
      assert.equal(reportPlan.some((d) => /USE TEMP B-TREE/i.test(d)), false, reportPlan.join('\n'));
    } finally {
      kdb.close();
      fs.rmSync(dbPath, { force: true });
      fs.rmSync(tracesDir, { recursive: true, force: true });
    }
  });
});

describe('receipts-ro mid-stream DELETE cache invalidation & covering-index plans', () => {
  const { makeStoreEnv } = useTempDirs('leaf-i4290-');

  it('restores Owner receipt immediately when dedupKey replaces cached AI reply with future-scheduled row, then suppresses once due', (t) => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4290-sched-');
    const kdb = openKernelDb(dbPath);
    // Exercise the pre-migration incremental cache and its deletion guards.
    kdb.raw.exec('DROP INDEX idx_inbox_ref_id_feed');
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
    const t0 = 1_780_000_000_000;
    let fakeNow = t0;
    t.mock.method(Date, 'now', () => fakeNow);

    try {
      const insInbox = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let ownerDrainedSeq = 0;
      let ownerPendingSeq = 0;
      let aiSeq1 = 0;
      let aiSeq2 = 0;

      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`)
          .run(t0 - 10_000);

        ownerDrainedSeq = Number(
          insInbox.run('root', 'user', 'issue_say', 'I10', JSON.stringify({ text: 'owner drained msg' }), t0 - 500, null, t0 - 400, t0 - 500).lastInsertRowid,
        );
        aiSeq1 = Number(
          insInbox.run('user', 'root', 'issue_say', 'I10', JSON.stringify({ text: 'ai reply v1' }), t0 - 200, 'dedup-i10', null, t0 - 200).lastInsertRowid,
        );
        ownerPendingSeq = Number(
          insInbox.run('root', 'user', 'issue_say', 'I11', JSON.stringify({ text: 'owner pending msg' }), t0 - 300, null, null, t0 - 300).lastInsertRowid,
        );
        aiSeq2 = Number(
          insInbox.run('user', 'root', 'issue_say', 'I11', JSON.stringify({ text: 'ai reply v1' }), t0 - 100, 'dedup-i11', null, t0 - 100).lastInsertRowid,
        );
      });

      const warm = queryLatestIssueReceipts(ro.db, ['I10', 'I11'], 'root');
      assert.equal(warm.hasLiveInbox.has('I10'), true);
      assert.equal(warm.hasLiveInbox.has('I11'), true);
      assert.equal(warm.receipts.has('I10'), false);
      assert.equal(warm.receipts.has('I11'), false);

      let replacementSeq1 = 0;
      let replacementSeq2 = 0;
      kdb.inTransaction(() => {
        kdb.raw.prepare(`DELETE FROM inbox WHERE seq IN (?, ?)`).run(aiSeq1, aiSeq2);
        replacementSeq1 = Number(
          insInbox.run('user', 'root', 'issue_say', 'I10', JSON.stringify({ text: 'ai reply scheduled v2' }), t0 + 60_000, 'dedup-i10', null, t0).lastInsertRowid,
        );
        replacementSeq2 = Number(
          insInbox.run('user', 'root', 'issue_say', 'I11', JSON.stringify({ text: 'ai reply scheduled v2' }), t0 + 60_000, 'dedup-i11', null, t0).lastInsertRowid,
        );
      });
      assert.ok(replacementSeq1 > aiSeq2 && replacementSeq2 > replacementSeq1);

      const afterReplace = queryLatestIssueReceipts(ro.db, ['I10', 'I11'], 'root');
      assert.equal(afterReplace.hasLiveInbox.has('I10'), true);
      assert.equal(afterReplace.receipts.get('I10')?.replyId, `inbox:${ownerDrainedSeq}`);
      assert.equal(afterReplace.receipts.get('I10')?.deliveredAt, t0 - 500);
      assert.equal(afterReplace.receipts.get('I10')?.readAt, t0 - 400);

      assert.equal(afterReplace.hasLiveInbox.has('I11'), true);
      assert.equal(afterReplace.receipts.get('I11')?.replyId, `inbox:${ownerPendingSeq}`);
      assert.equal(afterReplace.receipts.get('I11')?.deliveredAt, t0 - 300);
      assert.equal(afterReplace.receipts.get('I11')?.readAt, undefined);

      fakeNow = t0 + 61_000;
      const afterDue = queryLatestIssueReceipts(ro.db, ['I10', 'I11'], 'root');
      assert.equal(afterDue.hasLiveInbox.has('I10'), true);
      assert.equal(afterDue.hasLiveInbox.has('I11'), true);
      assert.equal(afterDue.receipts.has('I10'), false);
      assert.equal(afterDue.receipts.has('I11'), false);
    } finally {
      ro.close();
      kdb.close();
    }
  });

  it('evicts ghost AI rows replaced by cc=1 messages (restoring prior Owner receipt and clearing hasLiveInbox on empty issues)', (t) => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4290-cc-');
    const kdb = openKernelDb(dbPath);
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
    const t0 = 1_780_000_100_000;
    t.mock.method(Date, 'now', () => t0);

    try {
      const insInbox = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let ownerSeq = 0;
      let aiSeqWithPrior = 0;
      let aiSeqSole = 0;

      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`)
          .run(t0 - 10_000);
        ownerSeq = Number(
          insInbox.run('root', 'user', 'issue_say', 'I20', JSON.stringify({ text: 'owner asks' }), t0 - 500, null, null, t0 - 500).lastInsertRowid,
        );
        aiSeqWithPrior = Number(
          insInbox.run('user', 'root', 'issue_say', 'I20', JSON.stringify({ text: 'ai reply' }), t0 - 200, 'k-cc-1', null, t0 - 200).lastInsertRowid,
        );
        aiSeqSole = Number(
          insInbox.run('user', 'root', 'issue_say', 'I21', JSON.stringify({ text: 'sole ai row' }), t0 - 150, 'k-cc-2', null, t0 - 150).lastInsertRowid,
        );
      });

      const warm = queryLatestIssueReceipts(ro.db, ['I20', 'I21'], 'root');
      assert.equal(warm.hasLiveInbox.has('I20'), true);
      assert.equal(warm.receipts.has('I20'), false);
      assert.equal(warm.hasLiveInbox.has('I21'), true);
      assert.equal(warm.receipts.has('I21'), false);

      kdb.inTransaction(() => {
        kdb.raw.prepare(`DELETE FROM inbox WHERE seq IN (?, ?)`).run(aiSeqWithPrior, aiSeqSole);
        insInbox.run('user', 'root', 'issue_say', 'I20', JSON.stringify({ text: 'cc replacement', cc: true }), t0 - 50, 'k-cc-1', null, t0 - 50);
        insInbox.run('user', 'root', 'issue_say', 'I21', JSON.stringify({ text: 'cc replacement', cc: 1 }), t0 - 40, 'k-cc-2', null, t0 - 40);
      });

      const afterCc = queryLatestIssueReceipts(ro.db, ['I20', 'I21'], 'root');
      assert.equal(afterCc.hasLiveInbox.has('I20'), true);
      assert.equal(afterCc.receipts.get('I20')?.replyId, `inbox:${ownerSeq}`);
      assert.equal(afterCc.hasLiveInbox.has('I21'), false);
      assert.equal(afterCc.receipts.has('I21'), false);
    } finally {
      ro.close();
      kdb.close();
    }
  });

  it('detects mid-stream DELETE of drained Owner-authored rows (including mixed-case, IM, and padded sender_ids) without spurious wipes on unrelated writes', (t) => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4290-owner-');
    const kdb = openKernelDb(dbPath);
    // Exercise the pre-migration incremental cache and its deletion guards.
    kdb.raw.exec('DROP INDEX idx_inbox_ref_id_feed');
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
    const t0 = 1_780_000_200_000;
    t.mock.method(Date, 'now', () => t0);

    try {
      const insInbox = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let olderSeq = 0;
      let mixedCaseOwnerSeq = 0;
      let imOwnerSeq = 0;
      let paddedOwnerSeq = 0;
      let internalWorkerSeq = 0;

      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`)
          .run(t0 - 10_000);
        internalWorkerSeq = Number(
          insInbox.run('worker-1', 'root', 'message', 'I30', JSON.stringify({ text: 'internal' }), t0 - 900, t0 - 850, t0 - 900).lastInsertRowid,
        );
        olderSeq = Number(
          insInbox.run('root', 'user', 'issue_say', 'I30', JSON.stringify({ text: 'older owner' }), t0 - 800, t0 - 750, t0 - 800).lastInsertRowid,
        );
        mixedCaseOwnerSeq = Number(
          insInbox.run('root', 'uSer', 'issue_say', 'I30', JSON.stringify({ text: 'mixed case owner' }), t0 - 700, t0 - 650, t0 - 700).lastInsertRowid,
        );
        imOwnerSeq = Number(
          insInbox.run('root', 'iM:feishu:ou_abc', 'issue_say', 'I31', JSON.stringify({ text: 'im owner' }), t0 - 600, t0 - 550, t0 - 600).lastInsertRowid,
        );
        paddedOwnerSeq = Number(
          insInbox.run('root', ' Owner ', 'issue_say', 'I32', JSON.stringify({ text: 'padded owner' }), t0 - 500, t0 - 450, t0 - 500).lastInsertRowid,
        );
        insInbox.run('worker-2', 'root', 'message', null, JSON.stringify({ text: 'tail' }), t0 - 100, t0 - 50, t0 - 100);
      });

      const warm = queryLatestIssueReceipts(ro.db, ['I30', 'I31', 'I32'], 'root');
      assert.equal(warm.receipts.get('I30')?.replyId, `inbox:${mixedCaseOwnerSeq}`);
      assert.equal(warm.receipts.get('I31')?.replyId, `inbox:${imOwnerSeq}`);
      assert.equal(warm.receipts.get('I32')?.replyId, `inbox:${paddedOwnerSeq}`);

      kdb.raw.prepare(`DELETE FROM inbox WHERE seq = ?`).run(internalWorkerSeq);
      const afterInternalDelete = queryLatestIssueReceipts(ro.db, ['I30'], 'root');
      assert.equal(afterInternalDelete.receipts.get('I30')?.replyId, `inbox:${mixedCaseOwnerSeq}`);

      kdb.raw.prepare(`DELETE FROM inbox WHERE seq = ?`).run(mixedCaseOwnerSeq);
      const afterMixedDelete = queryLatestIssueReceipts(ro.db, ['I30'], 'root');
      assert.equal(afterMixedDelete.receipts.get('I30')?.replyId, `inbox:${olderSeq}`);

      const rewarm = queryLatestIssueReceipts(ro.db, ['I31', 'I32'], 'root');
      assert.equal(rewarm.receipts.get('I31')?.replyId, `inbox:${imOwnerSeq}`);
      assert.equal(rewarm.receipts.get('I32')?.replyId, `inbox:${paddedOwnerSeq}`);

      kdb.raw.prepare(`DELETE FROM inbox WHERE seq = ?`).run(imOwnerSeq);
      const afterImDelete = queryLatestIssueReceipts(ro.db, ['I31'], 'root');
      assert.equal(afterImDelete.hasLiveInbox.has('I31'), false);
      assert.equal(afterImDelete.receipts.has('I31'), false);

      kdb.raw.prepare(`DELETE FROM inbox WHERE seq = ?`).run(paddedOwnerSeq);
      const afterPaddedDelete = queryLatestIssueReceipts(ro.db, ['I32'], 'root');
      assert.equal(afterPaddedDelete.hasLiveInbox.has('I32'), false);
      assert.equal(afterPaddedDelete.receipts.has('I32'), false);
    } finally {
      ro.close();
      kdb.close();
    }
  });

  it('supports legacy/minimal schemas without idx_inbox_sender_created_seq_desc or secondary indexes via fallback count invalidation', (t) => {
    const t0 = 1_780_000_300_000;
    t.mock.method(Date, 'now', () => t0);

    for (const withRefIdIndex of [true, false]) {
      const db = new DatabaseSync(':memory:');
      try {
        db.exec(`
          CREATE TABLE actors (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            status TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE inbox (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            target_actor_id TEXT NOT NULL,
            sender_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            ref_id TEXT,
            payload TEXT NOT NULL DEFAULT '{}',
            deliver_at INTEGER NOT NULL,
            dedup_key TEXT,
            drained_at INTEGER,
            created_at INTEGER NOT NULL
          );
        `);
        if (withRefIdIndex) {
          db.exec(`CREATE INDEX idx_inbox_ref_id ON inbox(ref_id) WHERE ref_id IS NOT NULL;`);
        }
        db.prepare(`INSERT INTO actors (id, name, status, updated_at) VALUES ('root', 'Master', 'idle', ?)`).run(t0 - 1000);
        const ins = db.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const ownerSeq = Number(
          ins.run('root', 'user', 'issue_say', 'IL1', JSON.stringify({ text: 'owner' }), t0 - 300, null, t0 - 250, t0 - 300)
            .lastInsertRowid,
        );
        const aiSeq = Number(
          ins.run('user', 'root', 'issue_say', 'IL1', JSON.stringify({ text: 'ai' }), t0 - 100, 'k-leg', null, t0 - 100)
            .lastInsertRowid,
        );

        const warm = queryLatestIssueReceipts(db, ['IL1'], 'root');
        assert.equal(warm.hasLiveInbox.has('IL1'), true);
        assert.equal(warm.receipts.has('IL1'), false);

        db.prepare(`DELETE FROM inbox WHERE seq = ?`).run(aiSeq);
        ins.run('user', 'root', 'issue_say', 'IL1', JSON.stringify({ text: 'cc', cc: true }), t0 - 10, 'k-leg', null, t0 - 10);

        const after = queryLatestIssueReceipts(db, ['IL1'], 'root');
        assert.equal(after.hasLiveInbox.has('IL1'), true);
        assert.equal(after.receipts.get('IL1')?.replyId, `inbox:${ownerSeq}`);
      } finally {
        db.close();
      }
    }
  });

  it('executes zero full-table SCAN inbox queries across cold start, incremental delta, and mid-stream delete (pre- and post-ANALYZE)', (t) => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4290-eqp-');
    const kdb = openKernelDb(dbPath);
    // Exercise the pre-migration incremental cache and its deletion guards.
    kdb.raw.exec('DROP INDEX idx_inbox_ref_id_feed');
    const t0 = 1_780_000_400_000;
    t.mock.method(Date, 'now', () => t0);

    try {
      const insInbox = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, console_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let aiTargetSeq = 0;
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`)
          .run(t0 - 10_000);
        for (let i = 1; i <= 500; i += 1) {
          const isUserTarget = i % 2 === 0;
          const isOwnerSender = !isUserTarget && i % 5 === 0;
          insInbox.run(
            isUserTarget ? 'user' : 'root',
            isOwnerSender ? 'user' : 'agent1',
            'issue_say',
            `I${(i % 40) + 1}`,
            JSON.stringify({ text: `row ${i}` }),
            t0 - 10_000 + i,
            null,
            isUserTarget ? null : t0 - 9_000 + i,
            null,
            t0 - 10_000 + i,
          );
        }
        insInbox.run('root', 'user', 'issue_say', 'IEQP', JSON.stringify({ text: 'owner' }), t0 - 200, null, t0 - 150, null, t0 - 200);
        aiTargetSeq = Number(
          insInbox.run('user', 'root', 'issue_say', 'IEQP', JSON.stringify({ text: 'ai' }), t0 - 100, 'k-eqp', null, null, t0 - 100)
            .lastInsertRowid,
        );
      });

      const captured: Array<{ sql: string; params: unknown[] }> = [];
      const seen = new Set<string>();
      const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const recordingDb = new Proxy(ro.db, {
          get(target, prop) {
            if (prop === 'prepare') {
              return (sql: string): StatementSync => {
                const stmt = target.prepare(sql);
                if (!/^\s*SELECT\b/i.test(sql)) return stmt;
                return new Proxy(stmt, {
                  get(st, sp) {
                    if (sp === 'all' || sp === 'get') {
                      return (...params: unknown[]) => {
                        const key = `${sql.replace(/\s+/g, ' ').trim()}::${params.length}`;
                        if (!seen.has(key)) {
                          seen.add(key);
                          captured.push({ sql, params });
                        }
                        return (st[sp] as (...a: unknown[]) => unknown).apply(st, params);
                      };
                    }
                    const v = Reflect.get(st, sp);
                    return typeof v === 'function' ? v.bind(st) : v;
                  },
                });
              };
            }
            const v = Reflect.get(target, prop, target);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });

        queryLatestIssueReceipts(recordingDb, ['IEQP', 'I1'], 'root');
        insInbox.run('root', 'user', 'issue_say', 'I2', JSON.stringify({ text: 'new' }), t0 - 50, null, null, null, t0 - 50);
        queryLatestIssueReceipts(recordingDb, ['IEQP', 'I2'], 'root');
        kdb.inTransaction(() => {
          kdb.raw.prepare(`DELETE FROM inbox WHERE seq = ?`).run(aiTargetSeq);
          insInbox.run('user', 'root', 'issue_say', 'IEQP', JSON.stringify({ text: 'future' }), t0 + 30_000, 'k-eqp', null, null, t0);
        });
        const after = queryLatestIssueReceipts(recordingDb, ['IEQP'], 'root');
        assert.equal(after.receipts.has('IEQP'), true);

        const assertPlans = (phase: string) => {
          let sawUserCoveringSearch = false;
          let sawOwnerCoveringSearch = false;
          for (const q of captured) {
            const plan = explainPlan(kdb.raw, q.sql, q.params);
            for (const detail of plan) {
              if (/\bSCAN\s+(?:TABLE\s+)?inbox\b/i.test(detail) && !/USING COVERING INDEX/i.test(detail)) {
                assert.fail(`[${phase}] Forbidden full-table SCAN inbox:\nSQL: ${q.sql}\nPlan: ${plan.join('\n')}`);
              }
              if (/SEARCH inbox USING COVERING INDEX idx_inbox_(?:target_seq_user|console_unseen|pending)/i.test(detail)) {
                sawUserCoveringSearch = true;
              }
              if (/SEARCH inbox USING COVERING INDEX idx_inbox_sender_created_seq_desc/i.test(detail)) {
                sawOwnerCoveringSearch = true;
              }
            }
          }
          assert.equal(sawUserCoveringSearch, true, `[${phase}] Expected covering index SEARCH on target_actor_id='user'`);
          assert.equal(sawOwnerCoveringSearch, true, `[${phase}] Expected covering index SEARCH on idx_inbox_sender_created_seq_desc`);
        };

        assertPlans('pre-ANALYZE');
        kdb.raw.exec('ANALYZE');
        assertPlans('post-ANALYZE');
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
    }
  });

  it('buildInboxReceipt, feed mappers, and queryLatestIssueReceipts omit repliedAt until a real subsequent Agent reply exists', () => {
    const now = 1_795_000_000_000;

    // 1. Undrained user message -> deliveredAt set, readAt/wokenAt/repliedAt omitted
    const undrained = buildInboxReceipt(
      { seq: 101, target_actor_id: 'agent1', created_at: now, drained_at: null },
      { id: 'agent1', name: 'Coordinator', status: 'idle', updated_at: now - 1000 },
      'agent1',
    );
    assert.equal(undrained.replyId, 'inbox:101');
    assert.equal(undrained.deliveredAt, now);
    assert.equal(undrained.wokenAt, undefined);
    assert.equal(undrained.readAt, undefined);
    assert.equal(undrained.repliedAt, undefined);

    // 2. Woken (actor running) but still undrained -> wokenAt set, readAt & repliedAt omitted
    const woken = buildInboxReceipt(
      { seq: 102, target_actor_id: 'agent1', created_at: now, drained_at: null },
      { id: 'agent1', name: 'Coordinator', status: 'running', updated_at: now + 250 },
      'agent1',
    );
    assert.equal(woken.deliveredAt, now);
    assert.equal(woken.wokenAt, now + 250);
    assert.equal(woken.readAt, undefined);
    assert.equal(woken.repliedAt, undefined);

    // 3. Drained user message with no Agent reply yet -> readAt & wokenAt set, repliedAt still omitted
    const drained = buildInboxReceipt(
      { seq: 103, target_actor_id: 'agent1', created_at: now, drained_at: now + 500 },
      { id: 'agent1', name: 'Coordinator', status: 'running', updated_at: now + 500 },
      'agent1',
    );
    assert.equal(drained.deliveredAt, now);
    assert.equal(drained.wokenAt, now);
    assert.equal(drained.readAt, now + 500);
    assert.equal(drained.repliedAt, undefined);

    // 4. Explicit replied_at from a real subsequent Agent reply -> repliedAt populated accurately
    const replied = buildInboxReceipt(
      { seq: 104, target_actor_id: 'agent1', created_at: now, drained_at: now + 500, replied_at: now + 1500 },
      { id: 'agent1', name: 'Coordinator', status: 'idle', updated_at: now + 1500 },
      'agent1',
    );
    assert.equal(replied.deliveredAt, now);
    assert.equal(replied.readAt, now + 500);
    assert.equal(replied.repliedAt, now + 1500);

    // 5. mapInboxFeedRow and mapInboxReplyRow preserve undefined repliedAt for undrained user messages
    const feedItem = mapInboxFeedRow(
      {
        seq: 105,
        target_actor_id: 'agent1',
        sender_id: 'user',
        kind: 'user_message',
        ref_id: null,
        created_at: now,
        drained_at: null,
        feed_text: 'Please inspect main chat receipt state',
        feed_about: null,
        feed_reply_to: null,
        feed_event: null,
        feed_status: null,
        feed_turn_id: null,
        feed_signal: null,
      },
      'agent1',
    );
    assert.equal(feedItem.kind, 'user');
    assert.equal(feedItem.receipt?.deliveredAt, now);
    assert.equal(feedItem.receipt?.readAt, undefined);
    assert.equal(feedItem.receipt?.repliedAt, undefined);

    const replyItem = mapInboxReplyRow(
      {
        seq: 106,
        target_actor_id: 'agent1',
        sender_id: 'user',
        kind: 'issue_say',
        ref_id: 'I4051',
        payload: JSON.stringify({ text: 'Check issue receipt' }),
        read_urgency: 'normal',
        drained_at: null,
        created_at: now,
      },
      'agent1',
    );
    assert.equal(replyItem.receipt?.deliveredAt, now);
    assert.equal(replyItem.receipt?.repliedAt, undefined);

    // 6. queryLatestIssueReceipts omits repliedAt while awaiting reply, and clears receipt after agent reply
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4051-');
    const db = openKernelDb(dbPath);
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('agent1', 'root', 'Coordinator', NULL, NULL, 'idle', ?)`,
        )
        .run(now);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('agent1', 'user', 'issue_say', 'I4051', ?, 'normal', ?, NULL, ?)`,
        )
        .run(JSON.stringify({ text: 'Owner question' }), now, now);

      const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const beforeReply = queryLatestIssueReceipts(storeCtx.db, ['I4051'], 'agent1');
        const r = beforeReply.receipts.get('I4051');
        assert.ok(r);
        assert.equal(r.deliveredAt, now);
        assert.equal(r.readAt, undefined);
        assert.equal(r.repliedAt, undefined);

        // Agent replies on -> latest inbox row is no longer from user, so pending receipt clears
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES ('user', 'agent1', 'report', 'I4051', ?, 'normal', ?, NULL, ?)`,
          )
          .run(JSON.stringify({ text: 'Agent answer' }), now + 2000, now + 2000);

        const afterReply = queryLatestIssueReceipts(storeCtx.db, ['I4051'], 'agent1');
        assert.equal(afterReply.hasLiveInbox.has('I4051'), true);
        assert.equal(afterReply.receipts.has('I4051'), false);
      } finally {
        storeCtx.close();
      }
    } finally {
      db.close();
    }
  });

  it('OwnerRailInboxIndex stays incremental across consumed non-Owner row GC deletions and rebuilds on Owner row deletion', () => {
    const now = Date.now();
    const { dbPath, tracesDir } = makeStoreEnv('leaf-rail-gc-immunity-');
    const kdb = openKernelDb(dbPath);
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, created_by, created_at, updated_at, owner_exposed_at, meta)
             VALUES ('I701', 701, 'Rail GC immunity test', 'body', 'doing', 1, 'user', ?, ?, ?, '{}')`,
          )
          .run(now - 50_000, now - 50_000, now - 50_000);

        const insInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, console_seen_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        // 50 early consumed non-Owner worker chatter rows (lowest seqs, pruned by RetentionGc)
        for (let i = 0; i < 50; i += 1) {
          insInbox.run('worker-bg', 'agent1', 'note', null, JSON.stringify({ text: `early-${i}` }), now - 40_000 + i, now - 39_000 + i, null, now - 40_000 + i);
        }
        // Owner-targeted unread reply
        insInbox.run('user', 'agent1', 'issue_say', 'I701', JSON.stringify({ text: 'Owner update' }), now - 10_000, null, null, now - 10_000);
        // 20 trailing consumed non-Owner worker rows (highest seqs, also pruned by RetentionGc)
        for (let i = 0; i < 20; i += 1) {
          insInbox.run('worker-bg', 'agent1', 'note', null, JSON.stringify({ text: `late-${i}` }), now - 5_000 + i, now - 4_000 + i, null, now - 5_000 + i);
        }
      });

      const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        // Spy on cold-build .iterate() BEFORE warming the index so we observe cold build (1),
        // non-Owner GC immunity (stays 1), and Owner-row delete rebuild (increments to 2).
        const origPrepare = ro.db.prepare.bind(ro.db);
        let coldIndexScans = 0;
        (ro.db as unknown as { prepare: typeof ro.db.prepare }).prepare = ((sql: string) => {
          const stmt = origPrepare(sql);
          if (sql.includes("target_actor_id = 'user'") && sql.includes('LOWER(TRIM(COALESCE(kind')) {
            const origIterate = stmt.iterate.bind(stmt);
            stmt.iterate = ((...args: Parameters<typeof stmt.iterate>) => {
              coldIndexScans += 1;
              return origIterate(...args);
            }) as typeof stmt.iterate;
          }
          return stmt;
        }) as typeof ro.db.prepare;

        // Cold build via .iterate() streaming
        const initial = queryOwnerLeftRail(ro.db, { nowMs: now });
        assert.equal(initial.pending.some((item) => item.id === 'I701' && item.isUnread), true);
        assert.equal(coldIndexScans, 1, 'initial cold build must stream via .iterate() once');

        // Delete early AND trailing consumed non-Owner rows (advances minSeq, drops rowCount & maxSeq)
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(
              `DELETE FROM inbox WHERE target_actor_id = 'worker-bg' AND drained_at IS NOT NULL`,
            )
            .run();
        });
        const afterNonOwnerGc = queryOwnerLeftRail(ro.db, { nowMs: now + 1000 });
        assert.equal(afterNonOwnerGc.pending.some((item) => item.id === 'I701' && item.isUnread), true);
        assert.equal(
          coldIndexScans,
          1,
          'consumed non-Owner row GC deletion must NOT wipe and rebuild OwnerRailInboxIndex',
        );

        // Verify deleting an actual Owner-targeted row DOES trigger rebuild and clears unread state
        kdb.inTransaction(() => {
          kdb.raw.prepare(`DELETE FROM inbox WHERE target_actor_id = 'user' AND ref_id = 'I701'`).run();
        });
        const afterOwnerDelete = queryOwnerLeftRail(ro.db, { nowMs: now + 2000 });
        const itemAfterDelete = [...afterOwnerDelete.pending, ...afterOwnerDelete.recent].find((x) => x.id === 'I701');
        assert.ok(itemAfterDelete);
        assert.equal(itemAfterDelete.latestVisibleSeq, 0, 'Owner row deletion must rebuild index accurately');
        assert.equal(coldIndexScans, 2, 'Owner row deletion must trigger an exact cold index rebuild');
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
    }
  });

  it('preserves true consumedAt on pruned historical user mirrors while keeping undrained live rows unread and legacy rows compatible', () => {
    const tLegacy = 1_795_000_000_000;
    const t2 = tLegacy + 10_000;
    const t4 = t2 + 4_500;
    const { dbPath, tracesDir } = makeStoreEnv('leaf-consumed-at-hist-');
    const kdb = openKernelDb(dbPath);
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
             VALUES ('agent1', 'root', 'Coordinator', NULL, NULL, 'idle', ?)`,
          )
          .run(t4);

        // Legacy historical user row (pre-upgrade: no consumedAt, no inboxCreatedAt, no live inbox row)
        kdb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
             VALUES ('inbox:agent1:1', 'agent1', 'turn-legacy', 'user', 'user', 'Legacy user prompt', ?, ?)`,
          )
          .run(
            tLegacy,
            JSON.stringify({ inboxSeq: 1, senderId: 'user', inboxKind: 'user_message' }),
          );

        // New user message sent at T2, initially undrained (drained_at IS NULL)
        kdb.raw
          .prepare(
            `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES (2, 'agent1', 'user', 'user_message', NULL, ?, 'now', ?, NULL, ?)`,
          )
          .run(JSON.stringify({ text: 'Queued user message C' }), t2, t2);
      });

      const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const feedRo = new FeedReadOnlyQueries(ro);

        // 1. Live undrained user message must have readAt === undefined, createdAt === T2, deliveredAt === T2
        const beforeDrain = feedRo.readUnifiedRecentFeed(20, 'agent1');
        const liveUndrained = beforeDrain.find((item) => item.ref === 'inbox:2');
        assert.ok(liveUndrained);
        assert.equal(liveUndrained.at, t2);
        assert.equal(liveUndrained.receipt?.deliveredAt, t2);
        assert.equal(liveUndrained.receipt?.readAt, undefined);

        // Legacy historical row without consumedAt safely falls back to readAt === createdAt
        const legacyItem = beforeDrain.find((item) => item.ref === 'inbox:agent1:1');
        assert.ok(legacyItem);
        assert.equal(legacyItem.at, tLegacy);
        assert.equal(legacyItem.receipt?.deliveredAt, tLegacy);
        assert.equal(legacyItem.receipt?.readAt, tLegacy);

        // 2. Drain message C at T4 > T2 and persist its messages_meta mirror with consumedAt = T4 & inboxCreatedAt = T2
        kdb.inTransaction(() => {
          kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = 2`).run(t4);
          kdb.raw
            .prepare(
              `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
               VALUES ('inbox:agent1:2', 'agent1', 'turn-c', 'user', 'user', 'Queued user message C', ?, ?)`,
            )
            .run(
              t4,
              JSON.stringify({
                inboxSeq: 2,
                senderId: 'user',
                inboxKind: 'user_message',
                inboxCreatedAt: t2,
                consumedAt: t4,
              }),
            );
        });

        const afterDrain = feedRo.readUnifiedRecentFeed(20, 'agent1');
        const liveDrained = afterDrain.find((item) => item.ref === 'inbox:2');
        assert.ok(liveDrained);
        assert.equal(liveDrained.at, t2);
        assert.equal(liveDrained.receipt?.deliveredAt, t2);
        assert.equal(liveDrained.receipt?.readAt, t4);
        assert.equal(afterDrain.some((item) => item.ref === 'inbox:agent1:2'), false, 'mirror stays hidden while inbox row exists');

        // 3. Prune the inbox row: historical feed now reads messages_meta and must preserve createdAt/deliveredAt = T2 and readAt = T4
        kdb.inTransaction(() => {
          kdb.raw.prepare(`DELETE FROM inbox WHERE seq = 2`).run();
        });

        const afterPrune = feedRo.readUnifiedRecentFeed(20, 'agent1');
        const historicalDrained = afterPrune.find((item) => item.ref === 'inbox:agent1:2');
        assert.ok(historicalDrained);
        assert.equal(historicalDrained.at, t2, 'historical createdAt must remain original send time T2');
        assert.equal(historicalDrained.receipt?.deliveredAt, t2, 'historical deliveredAt must remain T2');
        assert.equal(historicalDrained.receipt?.wokenAt, t2);
        assert.equal(historicalDrained.receipt?.readAt, t4, 'historical readAt must preserve true consumedAt T4');
        assert.equal(historicalDrained.receipt?.repliedAt, t4);

        // 4. Direct mapHistoricalFeedRow fallback checks (consumedAt > inbox_drained_at > created_at; invalid values ignored)
        const mappedFromRowDrained = mapHistoricalFeedRow(
          {
            rowid: 50,
            id: 'inbox:agent1:50',
            actor_id: 'agent1',
            kind: 'user',
            summary: 'Direct join drained_at',
            created_at: t2,
            meta: JSON.stringify({ inboxSeq: 50, senderId: 'user', inboxKind: 'user_message', consumedAt: 0 }),
            inbox_drained_at: t4,
          },
          'agent1',
        );
        assert.ok(mappedFromRowDrained);
        assert.equal(mappedFromRowDrained.at, t2);
        assert.equal(mappedFromRowDrained.receipt?.deliveredAt, t2);
        assert.equal(mappedFromRowDrained.receipt?.readAt, t4);
        const injected = mapHistoricalFeedRow({
          rowid: 51, id: 'inbox:root:51', actor_id: 'root', kind: 'user', summary: 'mid-turn',
          created_at: t2, meta: JSON.stringify({ midTurnInjected: true, consumedAt: t4 }),
        });
        assert.equal(injected?.receipt?.readAt, t2);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
    }
  });
});
