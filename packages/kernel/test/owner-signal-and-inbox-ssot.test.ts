// Domain contract suite: owner_signal & owner_issue_state transitions, Owner inbox SSoT parity
// and owner/scheduled waits, delivered scheduled reply preservation across close/hydration/restart,
// and issue-dependency authz + atomic issue.create/update needsReply.

import { seedAutopilot } from './helpers/fixtures.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { NON_OWNER_SYNTHETIC_INBOX_KINDS } from '../../platform/src/index.ts';
import { formatChannelEnvelope } from '../../runner/src/harness-inbox-format.ts';
import { isMidTurnUserInboxItem } from '../../runner/src/step-inbox-drain.ts';
import {
  FeedReadOnlyQueries,
  INBOX_SEQ_BASE,
  isOwnerInboxMessage,
  isUserInboxSender,
  mapInboxFeedRow,
  mapInboxReplyRow,
  normalizeInboxSeq,
  ownerInboxSqlPredicate,
  queryIssueDetail,
  queryOwnerLeftRail,
  queryWaitTargetState,
  ReadOnlyStoreContext,
} from '../../store/src/index.ts';
import {
  DISCOVERY_HINT_INBOX_KIND,
  DISCOVERY_HINT_STATE_META_KEY,
  DISCOVERY_TRIGGER_SHADOW_META_KEY,
  type DiscoveryHintPayload,
  UNREAD_CUTOVER_KEY,
  type IssueOwnerStateResult,
  KernelClient,
  KernelServer,
  openKernelDb,
  openReadOnlyDb,
  resolveEffectiveOwnerSignal,
  RetentionGc,
  SCHEMA_VERSION,
  type WakeupEvent,
} from '../src/index.ts';
import { IdleProjectSweeper, type IdleSweepOptions } from '../src/scheduler/idle-sweep.ts';
import { TurnScheduler } from '../src/scheduler/turn-scheduler.ts';
import { GroupCommitQueue, SpendLedgerMap } from '../src/store/group-commit.ts';
import { makeTmpDir, openTempKernelDb, sleep, startTestKernel, waitFor } from './helpers.ts';
import { waitFor as waitForCondition } from './helpers/async.ts';

async function startSignalKernel(prefix: string) {
  return startTestKernel({
    prefix,
    serverOptions: { groupCommitMs: 2 },
    seed: (db) => {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'Master', 'idle', -1, 0, ?), ('agent1', 'worker', 'Worker1', 'idle', -1, 0, ?)`,
        )
        .run(now, now);
    },
  });
}

async function startAuthzKernel(prefix: string) {
  const h = await startTestKernel({ prefix, serverOptions: { groupCommitMs: 1 } });
  await h.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  await h.client.request({ op: 'actor.upsert', actor: { id: 'worker-1', kind: 'worker', name: 'Worker 1', parentId: 'agent1', status: 'idle' } });
  return h;
}

describe('owner_signal, owner_issue_state, and RO probes', () => {
  it('fresh DB keeps SCHEMA_VERSION=6, creates additive columns/tables/indexes and one-time cutover sentinel', () => {
    const dir = makeTmpDir('leaf-sig-fresh-');
    const dbPath = path.join(dir, 'state.db');
    let db = openKernelDb(dbPath);
    try {
      assert.equal(Number((db.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), 6);
      assert.equal(SCHEMA_VERSION, 6);

      const issueCols = (db.raw.prepare('PRAGMA table_info(issues)').all() as Array<{ name: string }>).map((c) => c.name);
      assert.ok(issueCols.includes('owner_signal'));
      assert.ok(issueCols.includes('notify_at'));

      const stateCols = (db.raw.prepare('PRAGMA table_info(owner_issue_state)').all() as Array<{ name: string }>).map((c) => c.name);
      assert.deepEqual(stateCols, ['issue_id', 'last_read_seq', 'last_read_at', 'manual_unread', 'tab_seen_json', 'updated_at', 'starred']);

      const idxNames = (
        db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_issues_owner_signal', 'idx_owner_issue_state_unread')`).all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.ok(idxNames.includes('idx_issues_owner_signal'));
      assert.ok(!idxNames.includes('idx_owner_issue_state_unread'));

      const cutover1 = db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = ?`).get(UNREAD_CUTOVER_KEY) as { val: string } | undefined;
      assert.ok(cutover1);
      assert.ok(Number.isFinite(Number(cutover1!.val)) && Number(cutover1!.val) > 0);
      const firstCutoverVal = cutover1!.val;

      db.close();
      db = openKernelDb(dbPath);
      const cutover2 = db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = ?`).get(UNREAD_CUTOVER_KEY) as { val: string } | undefined;
      assert.equal(cutover2?.val, firstCutoverVal);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolveEffectiveOwnerSignal covers closed, explicit, and legacy NULL rules', () => {
    assert.equal(resolveEffectiveOwnerSignal({ status: 'done', owner_signal: 'needs_decision', assignee_id: 'user' }), 'quiet');
    assert.equal(resolveEffectiveOwnerSignal({ status: 'cancelled', owner_signal: 'notify', assignee_id: 'user' }), 'quiet');
    assert.equal(resolveEffectiveOwnerSignal({ status: 'doing', owner_signal: 'quiet', assignee_id: 'user' }), 'quiet');
    assert.equal(resolveEffectiveOwnerSignal({ status: 'doing', owner_signal: 'notify', assignee_id: 'agent1' }), 'notify');
    assert.equal(resolveEffectiveOwnerSignal({ status: 'doing', owner_signal: 'needs_decision', assignee_id: 'agent1' }), 'needs_decision');
    assert.equal(resolveEffectiveOwnerSignal({ status: 'doing', owner_signal: null, assignee_id: 'user' }), 'quiet');
    assert.equal(resolveEffectiveOwnerSignal({ status: 'doing', owner_signal: null, assignee_id: 'agent1' }), 'quiet');
  });

  it('enforces quiet / notify / needs_decision transitions, Owner reply clear, and issue.close', async () => {
    const env = await startSignalKernel('leaf-sig-trans-');
    const ro = new ReadOnlyStoreContext({ dbPath: env.dbPath, tracesDir: env.tracesDir });
    const feedRo = new FeedReadOnlyQueries(ro);
    try {
      const c1 = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Background refactor', assigneeId: 'agent1', ownerSignal: 'quiet' } });
      const row1 = env.db.raw.prepare(`SELECT owner_signal, notify_at FROM issues WHERE id = ?`).get(c1.id) as { owner_signal: string | null; notify_at: number };
      assert.equal(row1.owner_signal, 'quiet');
      assert.equal(row1.notify_at, 0);

      const quietPost = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: c1.id, ownerSignal: 'quiet', payload: { text: 'Silent checkpoint' } },
      });
      const quietInboxRow = env.db.raw.prepare(`SELECT console_seen_at, payload FROM inbox WHERE seq = ?`).get(quietPost.inboxSeq) as { console_seen_at: number | null; payload: string };
      assert.ok(typeof quietInboxRow.console_seen_at === 'number' && quietInboxRow.console_seen_at > 0);
      assert.equal(JSON.parse(quietInboxRow.payload).signal, 'quiet');
      assert.equal(ro.queryLatestUnreadSeqByIssue().has(c1.id), false);

      const notifyPost = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: c1.id, ownerSignal: 'notify', payload: { text: 'PR ready for FYI' } },
      });
      const notifyInboxRow = env.db.raw.prepare(`SELECT console_seen_at, payload FROM inbox WHERE seq = ?`).get(notifyPost.inboxSeq) as { console_seen_at: number | null; payload: string };
      assert.equal(notifyInboxRow.console_seen_at, null);
      assert.equal(JSON.parse(notifyInboxRow.payload).signal, 'notify');

      const afterNotify = env.db.raw.prepare(`SELECT owner_signal, notify_at FROM issues WHERE id = ?`).get(c1.id) as { owner_signal: string | null; notify_at: number };
      assert.equal(afterNotify.owner_signal, 'notify');
      assert.ok(afterNotify.notify_at > 0);
      assert.equal(ro.queryLatestUnreadSeqByIssue().get(c1.id), notifyPost.inboxSeq);
      assert.equal(feedRo.queryLatestUnreadSeqByIssue([c1.id]).get(c1.id), notifyPost.inboxSeq);

      const plan = ro.db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT ref_id, MAX(seq) AS latest_unread_seq FROM inbox
           WHERE target_actor_id = 'user' AND console_seen_at IS NULL AND ref_id IS NOT NULL
             AND kind NOT IN ('alarm', 'idle_sweep', 'wait.satisfied', 'issue.read')
             AND (NOT json_valid(payload) OR (COALESCE(json_extract(payload, '$.cc'), 0) != 1 AND COALESCE(LOWER(TRIM(CAST(json_extract(payload, '$.signal') AS TEXT))), '') != 'quiet'))
           GROUP BY ref_id`,
        )
        .all() as Array<{ detail: string }>;
      assert.match(plan.map((p) => p.detail).join('\n'), /USING INDEX idx_inbox_console_unseen/);

      const ndPost = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: c1.id, ownerSignal: 'needs_decision', payload: { text: 'Need your decision on Option A vs B' } },
      });
      const afterNd = env.db.raw.prepare(`SELECT owner_signal, notify_at FROM issues WHERE id = ?`).get(c1.id) as { owner_signal: string | null; notify_at: number };
      assert.equal(afterNd.owner_signal, 'needs_decision');
      assert.ok(afterNd.notify_at >= afterNotify.notify_at);

      const followNotify = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: c1.id, ownerSignal: 'notify', payload: { text: 'Additional context note' } },
      });
      assert.equal((env.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(c1.id) as { owner_signal: string | null }).owner_signal, 'needs_decision');
      assert.equal(ro.queryLatestUnreadSeqByIssue().get(c1.id), followNotify.inboxSeq);
      assert.ok(followNotify.inboxSeq > ndPost.inboxSeq);

      await env.client.request<IssueOwnerStateResult>({ op: 'issue.owner_state', issueId: c1.id, manualUnread: true, tabSeen: { spec: 100 } });
      const ownerReply = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: c1.id, seenSeq: followNotify.inboxSeq, payload: { text: 'Go with Option A' } },
      });
      assert.equal((env.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(c1.id) as { owner_signal: string | null }).owner_signal, 'quiet');
      const ownerStateAfterReply = ro.getOwnerIssueState(c1.id)!;
      assert.equal(ownerStateAfterReply.manualUnread, false);
      assert.equal(ownerStateAfterReply.lastReadSeq, followNotify.inboxSeq);
      assert.ok(ownerReply.inboxSeq > followNotify.inboxSeq);
      assert.ok(ownerStateAfterReply.lastReadAt > 0);
      assert.deepEqual(ownerStateAfterReply.tabSeen, { spec: 100 });
      assert.equal(ro.queryLatestUnreadSeqByIssue().has(c1.id), false);

      const c2 = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Approval gated', ownerSignal: 'needs_decision' } });
      await env.client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: c2.id, payload: { text: 'Question before approving' } } });
      const row2 = env.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(c2.id) as { owner_signal: string | null };
      assert.equal(row2.owner_signal, 'quiet');

      await env.client.request({ op: 'issue.update', issue: { id: c2.id, status: 'done' } });
      const closedRow2 = env.db.raw.prepare(`SELECT status, owner_signal FROM issues WHERE id = ?`).get(c2.id) as { status: string; owner_signal: string | null };
      assert.equal(closedRow2.status, 'done');
      assert.equal(closedRow2.owner_signal, 'quiet');
    } finally {
      ro.close();
      await env.cleanup();
    }
  });

  it('issue.owner_state performs monotonic updates, syncs inbox.console_seen_at + retention-gc, and never bumps issues.updated_at', async () => {
    const env = await startSignalKernel('leaf-sig-state-');
    const ro = new ReadOnlyStoreContext({ dbPath: env.dbPath, tracesDir: env.tracesDir });
    try {
      const created = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Owner Read State Test', ownerSignal: 'notify' } });
      const msg1 = await env.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: created.id, ownerSignal: 'notify', payload: { text: 'Update 1' } } });
      const msg2 = await env.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: created.id, ownerSignal: 'notify', payload: { text: 'Update 2' } } });
      const msg3 = await env.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'report', refId: created.id, ownerSignal: 'notify', payload: { text: 'Report 3' } } });

      const beforeUpdatedAt = (env.db.raw.prepare(`SELECT updated_at FROM issues WHERE id = ?`).get(created.id) as { updated_at: number }).updated_at;
      const st1 = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state', issueId: created.id, lastReadSeq: msg2.inboxSeq, lastReadAt: 2000, tabSeen: { overview: 100, spec: 200 },
      });
      assert.equal(st1.lastReadSeq, msg2.inboxSeq);
      assert.equal(st1.lastReadAt, 2000);
      assert.equal(st1.manualUnread, false);
      assert.deepEqual(st1.tabSeen, { overview: 100, spec: 200 });
      assert.equal(st1.inboxSeenCount, 2);
      assert.equal((env.db.raw.prepare(`SELECT updated_at FROM issues WHERE id = ?`).get(created.id) as { updated_at: number }).updated_at, beforeUpdatedAt);

      const syncRow = env.db.raw.prepare(`SELECT entity_type, entity_id, op, payload FROM sync_actions WHERE seq = ?`).get(st1.syncSeq) as { entity_type: string; entity_id: string; op: string; payload: string };
      assert.equal(syncRow.entity_type, 'issue');
      assert.equal(syncRow.entity_id, created.id);
      assert.equal(syncRow.op, 'event');
      assert.equal(JSON.parse(syncRow.payload).op, 'issue_owner_state');

      const unseenRows = env.db.raw.prepare(`SELECT seq FROM inbox WHERE ref_id = ? AND target_actor_id = 'user' AND console_seen_at IS NULL`).all(created.id) as Array<{ seq: number }>;
      assert.deepEqual(unseenRows.map((r) => r.seq), [msg3.inboxSeq]);
      assert.equal(ro.queryLatestUnreadSeqByIssue().get(created.id), msg3.inboxSeq);

      const st2 = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state', issueId: created.id, lastReadSeq: msg1.inboxSeq, lastReadAt: 1000, tabSeen: { overview: 50, spec: 350, files: 10 },
      });
      assert.equal(st2.lastReadSeq, msg2.inboxSeq);
      assert.equal(st2.lastReadAt, 2000);
      assert.deepEqual(st2.tabSeen, { overview: 100, spec: 350, files: 10 });

      const st3 = await env.client.request<IssueOwnerStateResult>({ op: 'issue.owner_state', issueId: created.id, manualUnread: true });
      assert.equal(st3.manualUnread, true);
      assert.equal(st3.lastReadSeq, msg2.inboxSeq);
      const st4 = await env.client.request<IssueOwnerStateResult>({ op: 'issue.owner_state', issueId: created.id, manualUnread: false });
      assert.equal(st4.manualUnread, false);
      assert.equal(st4.lastReadSeq, msg2.inboxSeq);

      const loaded = ro.batchLoadOwnerIssueState([created.id]).get(created.id)!;
      assert.equal(loaded.lastReadSeq, msg2.inboxSeq);
      assert.equal(loaded.lastReadAt, 2000);
      assert.equal(loaded.manualUnread, false);
      assert.deepEqual(loaded.tabSeen, { overview: 100, spec: 350, files: 10 });

      const oldTs = Date.now() - 30 * 24 * 60 * 60 * 1000;
      env.db.raw.prepare(`UPDATE inbox SET created_at = ?, deliver_at = ?, drained_at = ? WHERE seq = ?`).run(oldTs, oldTs, oldTs, msg3.inboxSeq);
      const gc = new RetentionGc(env.db, { consumedInboxRetentionMs: 1000 });
      assert.equal(gc.pruneConsumedInboxInTx(Date.now()).pruned, 0);

      await env.client.request<IssueOwnerStateResult>({ op: 'issue.owner_state', issueId: created.id, lastReadSeq: msg3.inboxSeq });
      assert.equal(gc.pruneConsumedInboxInTx(Date.now()).pruned, 0);
      assert.equal(ro.queryLatestUnreadSeqByIssue().has(created.id), false);
      assert.ok(env.db.raw.prepare(`SELECT 1 FROM inbox WHERE seq = ?`).get(msg3.inboxSeq));
      assert.equal((env.db.raw.prepare(`SELECT updated_at FROM issues WHERE id = ?`).get(created.id) as { updated_at: number }).updated_at, beforeUpdatedAt);
    } finally {
      ro.close();
      await env.cleanup();
    }
  });

  it('hardens unassigned escalation, lowercase refId, POSIX signal passthrough, legacy pop_consumed_seq compat, and tabSeen/safe-int checks', async () => {
    const env = await startSignalKernel('leaf-sig-review-');
    const ro = new ReadOnlyStoreContext({ dbPath: env.dbPath, tracesDir: env.tracesDir });
    try {
      env.db.raw.exec(`ALTER TABLE owner_issue_state ADD COLUMN pop_consumed_seq INTEGER NOT NULL DEFAULT 0;`);
      const legacyIssue = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Legacy DB compat', assigneeId: null, ownerSignal: 'quiet' } });
      env.db.raw.prepare(`UPDATE issues SET meta = ? WHERE id = ?`).run(JSON.stringify({ popOpen: { target: '/ws/legacy.md', seq: 3 }, note: 'keep' }), legacyIssue.id);
      const compatState = await env.client.request<IssueOwnerStateResult>({ op: 'issue.owner_state', issueId: legacyIssue.id, lastReadSeq: 5 });
      assert.equal(compatState.lastReadSeq, 5);
      assert.equal(ro.getOwnerIssueState(legacyIssue.id)?.lastReadSeq, 5);

      const unassigned = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Unassigned task', assigneeId: null, ownerSignal: 'quiet' } });
      await env.client.request({ op: 'issue.update', issue: { id: unassigned.id, ownerSignal: 'needs_decision' } });
      const afterAssign = env.db.raw.prepare(`SELECT assignee_id, owner_signal, notify_at, meta FROM issues WHERE id = ?`).get(unassigned.id) as { assignee_id: string | null; owner_signal: string | null; notify_at: number; meta: string };
      assert.equal(afterAssign.assignee_id, null);
      assert.equal(afterAssign.owner_signal, 'needs_decision');
      assert.ok(afterAssign.notify_at > 0);
      assert.equal(JSON.parse(afterAssign.meta).previousAssignee, undefined);

      const lowerId = unassigned.id.toLowerCase();
      const lowerPost = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: lowerId, ownerSignal: 'notify', payload: { text: 'Lowercase refId test' } },
      });
      const storedInbox = env.db.raw.prepare(`SELECT ref_id, console_seen_at FROM inbox WHERE seq = ?`).get(lowerPost.inboxSeq) as { ref_id: string | null; console_seen_at: number | null };
      assert.equal(storedInbox.ref_id, unassigned.id);
      assert.equal(storedInbox.console_seen_at, null);
      assert.equal(ro.queryLatestUnreadSeqByIssue().get(unassigned.id), lowerPost.inboxSeq);

      const seenRes = await env.client.request<IssueOwnerStateResult>({ op: 'issue.owner_state', issueId: lowerId, lastReadSeq: lowerPost.inboxSeq });
      assert.equal(seenRes.issueId, unassigned.id);
      assert.equal(seenRes.inboxSeenCount, 2);
      assert.equal(ro.queryLatestUnreadSeqByIssue().has(unassigned.id), false);

      assert.ok((await env.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'root', senderId: 'harness', kind: 'command.exited', payload: { commandId: 'cmd-1', exitCode: null, signal: 'SIGTERM' } } })).inboxSeq > 0);
      assert.ok((await env.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'root', senderId: 'harness', kind: 'bg_task.exit', payload: { taskId: 'bg-1', exitCode: 0, signal: null } } })).inboxSeq > 0);

      await assert.rejects(() => env.client.request({ op: 'issue.owner_state', issueId: unassigned.id, lastReadSeq: Number.MAX_SAFE_INTEGER + 1 }), /safe integer/i);
      await assert.rejects(() => env.client.request({ op: 'issue.owner_state', issueId: unassigned.id, tabSeen: JSON.parse('{"__proto__": 1}') }), /forbidden/i);
      await assert.rejects(() => env.client.request({ op: 'issue.owner_state', issueId: unassigned.id, tabSeen: { constructor: 1 } }), /forbidden/i);
      await assert.rejects(() => env.client.request({ op: 'issue.owner_state', issueId: unassigned.id, tabSeen: { prototype: 1 } }), /forbidden/i);
      assert.equal((await env.client.request<IssueOwnerStateResult>({ op: 'issue.owner_state', issueId: unassigned.id, tabSeen: { toString: 42 } })).tabSeen.toString, 42);
    } finally {
      ro.close();
      await env.cleanup();
    }
  });

  it('prevents notify issue_say/update from downgrading unresolved needs_decision; clears only on Owner reply, defer, reassign, or explicit quiet', async () => {
    const env = await startSignalKernel('leaf-sig-sticky-');
    const ro = new ReadOnlyStoreContext({ dbPath: env.dbPath, tracesDir: env.tracesDir });
    try {
      const created = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Sticky needs_decision', ownerSignal: 'needs_decision' } });
      const initialRow = env.db.raw.prepare(`SELECT owner_signal, notify_at FROM issues WHERE id = ?`).get(created.id) as { owner_signal: string | null; notify_at: number };
      assert.equal(initialRow.owner_signal, 'needs_decision');
      assert.ok(initialRow.notify_at > 0);

      const notifySay = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: created.id, ownerSignal: 'notify', payload: { text: 'Progress update' } },
      });
      const afterNotifySay = env.db.raw.prepare(`SELECT owner_signal, notify_at FROM issues WHERE id = ?`).get(created.id) as { owner_signal: string | null; notify_at: number };
      assert.equal(afterNotifySay.owner_signal, 'needs_decision');
      assert.ok(afterNotifySay.notify_at >= initialRow.notify_at);
      assert.equal(ro.queryLatestUnreadSeqByIssue().get(created.id), notifySay.inboxSeq);

      await env.client.request({ op: 'issue.update', issue: { id: created.id, ownerSignal: 'notify' } });
      assert.equal((env.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(created.id) as { owner_signal: string | null }).owner_signal, 'needs_decision');

      await env.client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: created.id, seenSeq: notifySay.inboxSeq, payload: { text: 'Approved' } } });
      assert.equal((env.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(created.id) as { owner_signal: string | null }).owner_signal, 'quiet');
      assert.equal(ro.queryLatestUnreadSeqByIssue().has(created.id), false);

      const deferred = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Defer clears', ownerSignal: 'needs_decision' } });
      await env.client.request({ op: 'issue.update', issue: { id: deferred.id, deferUntil: -1 } });
      assert.equal((env.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(deferred.id) as { owner_signal: string | null }).owner_signal, 'quiet');

      const reassigned = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Reassign clears', ownerSignal: 'needs_decision' } });
      await env.client.request({ op: 'issue.update', issue: { id: reassigned.id, assigneeId: 'agent1' } });
      assert.equal((env.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(reassigned.id) as { owner_signal: string | null }).owner_signal, 'quiet');

      const signalIssue = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Decision clear', assigneeId: 'agent1', ownerSignal: 'needs_decision' } });
      await env.client.request({ op: 'issue.update', issue: { id: signalIssue.id, ownerSignal: 'quiet' } });
      assert.equal((env.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(signalIssue.id) as { owner_signal: string | null }).owner_signal, 'quiet');
    } finally {
      ro.close();
      await env.cleanup();
    }
  });

  it('advances last_read_seq ONLY up to explicit seenSeq on Owner reply, rejects ms timestamps, and repairs corrupt rows', async () => {
    const env = await startSignalKernel('leaf-sig-seenseq-');
    const ro = new ReadOnlyStoreContext({ dbPath: env.dbPath, tracesDir: env.tracesDir });
    try {
      const issue1 = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Exact seenSeq Reply', assigneeId: 'agent1', ownerSignal: 'notify' } });
      const m1 = await env.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issue1.id, ownerSignal: 'notify', payload: { text: 'Agent message 1' } } });
      const m2 = await env.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issue1.id, ownerSignal: 'notify', payload: { text: 'Agent message 2' } } });
      const m3 = await env.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issue1.id, ownerSignal: 'notify', payload: { text: 'Agent message 3' } } });
      assert.equal(
        (env.db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE ref_id = ? AND target_actor_id = 'user' AND console_seen_at IS NULL`).get(issue1.id) as { n: number }).n,
        3,
      );

      await env.client.request({ op: 'issue.owner_state', issueId: issue1.id, lastReadSeq: m1.inboxSeq, lastReadAt: 1000 });
      await env.client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: issue1.id, payload: { text: 'Owner reply without seenSeq' } } });
      assert.equal(ro.getOwnerIssueState(issue1.id)?.lastReadSeq, m1.inboxSeq);
      assert.equal(ro.queryLatestUnreadSeqByIssue().get(issue1.id), m3.inboxSeq);

      const ownerSay = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: issue1.id, seenSeq: m3.inboxSeq, payload: { text: 'Acknowledges all 3' } },
      });
      const state1 = ro.getOwnerIssueState(issue1.id)!;
      assert.equal(state1.lastReadSeq, m3.inboxSeq);
      assert.ok(ownerSay.inboxSeq > m3.inboxSeq && state1.lastReadSeq < INBOX_SEQ_BASE && state1.lastReadAt > 1000);
      assert.equal(ro.queryLatestUnreadSeqByIssue().has(issue1.id), false);

      const issue2 = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Approval Reply = Read', ownerSignal: 'needs_decision' } });
      const a1 = await env.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issue2.id, ownerSignal: 'notify', payload: { text: 'Ctx 1' } } });
      const a2 = await env.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issue2.id, ownerSignal: 'notify', payload: { text: 'Ctx 2' } } });
      const a3 = await env.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issue2.id, ownerSignal: 'notify', payload: { text: 'Ctx 3' } } });
      assert.ok(a1.inboxSeq < a2.inboxSeq && a2.inboxSeq < a3.inboxSeq);

      await env.client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: issue2.id, seenSeq: a3.inboxSeq, payload: { text: 'Question before approving' } } });
      assert.equal(ro.getOwnerIssueState(issue2.id)?.lastReadSeq, a3.inboxSeq);
      assert.equal(ro.queryLatestUnreadSeqByIssue().has(issue2.id), false);
      assert.equal((env.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(issue2.id) as { owner_signal: string | null }).owner_signal, 'quiet');

      const msTs = Date.now();
      assert.equal(normalizeInboxSeq(msTs), 0);
      await assert.rejects(() => env.client.request({ op: 'issue.owner_state', issueId: issue1.id, lastReadSeq: msTs }), /timestamp|range/i);

    } finally {
      ro.close();
      await env.cleanup();
    }
  });
});

describe('Owner inbox SSoT & owner/scheduled wait semantics', () => {
  it('SSoT parity: isOwnerInboxMessage & ownerInboxSqlPredicate agree across Console, IM, and synthetic kinds', () => {
    const tmp = openTempKernelDb('leaf-ssot-');
    try {
      assert.ok(ownerInboxSqlPredicate().startsWith('(') && ownerInboxSqlPredicate().endsWith(')'));
      assert.ok(ownerInboxSqlPredicate('ib').includes('ib.sender_id'));
      assert.ok(ownerInboxSqlPredicate('inbox_1').includes('inbox_1.kind'));
      for (const bad of ['ib; DROP TABLE inbox', '1bad', 'a.b', ' ', 'ib-1', 'ib) OR (1=1']) {
        assert.throws(() => ownerInboxSqlPredicate(bad), /Invalid SQL column qualifier/);
      }

      const matrix: Array<{ senderId: string; kind: string; expected: boolean }> = [
        { senderId: 'user', kind: 'user_message', expected: true },
        { senderId: 'user', kind: 'message', expected: true },
        { senderId: 'user', kind: 'issue_say', expected: true },
        { senderId: 'user', kind: '', expected: true },
        { senderId: ' USER ', kind: 'message', expected: true },
        { senderId: 'owner', kind: 'message', expected: true },
        { senderId: ' Owner ', kind: 'issue_say', expected: true },
        { senderId: 'im:feishu:ou_abc123', kind: 'user_message', expected: true },
        { senderId: ' im:feishu:ou_1 ', kind: 'issue_say', expected: true },
        { senderId: 'IM:SLACK:U999', kind: 'message', expected: true },
        { senderId: 'agent1', kind: 'user_message', expected: false },
        { senderId: 'agent1', kind: 'USER_MESSAGE', expected: false },
        { senderId: 'agent1', kind: ' user ', expected: false },
        { senderId: 'im:', kind: 'user_message', expected: false },
        { senderId: 'im_not_im', kind: 'message', expected: false },
        { senderId: 'im%not_im', kind: 'message', expected: false },
        { senderId: 'agent1', kind: 'message', expected: false },
        { senderId: 'agent1', kind: 'issue_say', expected: false },
        { senderId: 'harness', kind: 'message', expected: false },
        { senderId: 'system', kind: 'report', expected: false },
        { senderId: 'user', kind: 'ALARM', expected: false },
        { senderId: 'user', kind: ' alarm ', expected: false },
        { senderId: 'im:feishu:ou_1', kind: 'Settings.Update', expected: false },
        { senderId: 'owner', kind: 'COMPACT', expected: false },
      ];
      for (const syntheticKind of NON_OWNER_SYNTHETIC_INBOX_KINDS) {
        for (const senderId of ['user', 'owner', 'im:feishu:ou_abc123', 'harness']) {
          matrix.push({ senderId, kind: syntheticKind, expected: false });
        }
      }

      const now = Date.now();
      const ins = tmp.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES ('proj1', ?, ?, NULL, '{"text":"x"}', ?, ?)`);
      const seqToCase = new Map<number, { senderId: string; kind: string; expected: boolean }>();
      for (const tc of matrix) {
        assert.equal(isOwnerInboxMessage({ senderId: tc.senderId, kind: tc.kind }), tc.expected);
        assert.equal(isUserInboxSender(tc.kind, tc.senderId), tc.expected);
        seqToCase.set(Number(ins.run(tc.senderId, tc.kind, now, now).lastInsertRowid), tc);
      }

      tmp.db.raw.exec(`PRAGMA case_sensitive_like = ON`);
      const matchedUnprefixed = new Set((tmp.db.raw.prepare(`SELECT seq FROM inbox WHERE ${ownerInboxSqlPredicate()}`).all() as Array<{ seq: number }>).map((r) => Number(r.seq)));
      const matchedPrefixed = new Set((tmp.db.raw.prepare(`SELECT ib.seq FROM inbox ib WHERE ${ownerInboxSqlPredicate('ib')}`).all() as Array<{ seq: number }>).map((r) => Number(r.seq)));
      for (const [seq, tc] of seqToCase) {
        assert.equal(matchedUnprefixed.has(seq), tc.expected);
        assert.equal(matchedPrefixed.has(seq), tc.expected);
      }

      tmp.db.raw.exec(`CREATE TEMP TABLE inbox_nullable (seq INTEGER PRIMARY KEY, sender_id TEXT, kind TEXT)`);
      const nullableCases: Array<[number, string | null, string | null, boolean]> = [
        [1, null, null, false], [2, ' USER ', null, true], [3, ' im:feishu:ou_1 ', null, true],
        [4, null, ' USER_MESSAGE ', false], [5, null, ' ALARM ', false], [6, 'owner', ' Settings.Update ', false],
      ];
      const insNull = tmp.db.raw.prepare(`INSERT INTO inbox_nullable (seq, sender_id, kind) VALUES (?, ?, ?)`);
      for (const [seq, senderId, kind, expected] of nullableCases) {
        insNull.run(seq, senderId, kind);
        assert.equal(isOwnerInboxMessage({ senderId, kind }), expected);
      }
      const matchedNull = new Set((tmp.db.raw.prepare(`SELECT n.seq FROM inbox_nullable n WHERE ${ownerInboxSqlPredicate('n')}`).all() as Array<{ seq: number }>).map((r) => Number(r.seq)));
      for (const [seq, , , expected] of nullableCases) assert.equal(matchedNull.has(seq), expected);

      assert.equal(isMidTurnUserInboxItem({ senderId: 'owner', kind: 'message' }), true);
      assert.equal(isMidTurnUserInboxItem({ senderId: 'im:feishu:ou_1', kind: 'message' }), true);
      assert.equal(isMidTurnUserInboxItem({ senderId: 'user', kind: 'input' }), true);
      assert.equal(isMidTurnUserInboxItem({ senderId: 'im:feishu:ou_1', kind: 'input' }), true);
      assert.equal(isMidTurnUserInboxItem({ senderId: 'user', kind: 'wait.satisfied' }), false);
      assert.equal(isMidTurnUserInboxItem({ senderId: 'user', kind: 'issue.read' }), false);
      assert.equal(isMidTurnUserInboxItem({ senderId: 'agent1', kind: 'input' }), false);

      assert.ok(formatChannelEnvelope({ senderId: 'owner', kind: 'user_message', payload: {}, createdAt: now }, 'hi').startsWith('<ch:owner '));
      assert.ok(formatChannelEnvelope({ senderId: 'user', kind: 'alarm', payload: {}, createdAt: now }, 'ping').startsWith('<sys kind="alarm"'));
      const imFeedRow = mapInboxFeedRow({ seq: 1, target_actor_id: 'proj1', sender_id: ' IM:Feishu:ou_1 ', kind: 'message', ref_id: null, feed_text: 'hello', feed_about: null, feed_reply_to: null, created_at: now }, 'root');
      assert.equal(imFeedRow.kind, 'user');
      assert.equal(imFeedRow.author?.kind, 'feishu');
      assert.equal(mapInboxReplyRow({ seq: 2, target_actor_id: 'proj1', sender_id: 'owner', kind: 'issue_say', ref_id: 'I1', payload: '{"text":"hi"}', read_urgency: 'normal', drained_at: null, created_at: now }).kind, 'user');
    } finally {
      tmp.cleanup();
    }
  });

  it('queryWaitTargetState(owner) matches Feishu/IM & Console mature rows, ignores future/drained/synthetic rows, and uses index', () => {
    const tmp = openTempKernelDb('leaf-wait-query-');
    try {
      const now = 1_750_000_000_000;
      const ins = tmp.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at) VALUES (?, ?, ?, NULL, '{"text":"msg"}', ?, ?, ?)`);
      const feishuSeq = Number(ins.run('a-feishu', 'im:feishu:ou_owner_42', 'user_message', now - 1000, null, now - 1000).lastInsertRowid);
      const futureSeq = Number(ins.run('a-future', 'im:feishu:ou_owner_42', 'user_message', now + 60_000, null, now).lastInsertRowid);
      ins.run('a-drained', 'user', 'user_message', now - 5000, now - 1000, now - 5000);
      ins.run('a-synth', 'user', 'alarm', now - 1000, null, now - 1000);
      ins.run('a-synth', 'im:feishu:ou_owner_42', 'settings.update', now - 1000, null, now - 1000);
      ins.run('a-synth', 'owner', 'issue.read', now - 1000, null, now - 1000);
      const ownerSeq = Number(ins.run('a-owner', 'owner', 'issue_say', now, null, now).lastInsertRowid);

      const ro = openReadOnlyDb(tmp.dbPath);
      try {
        assert.deepEqual({ s: queryWaitTargetState(ro, 'owner', 'a-feishu', now).satisfied, seq: queryWaitTargetState(ro, 'owner', 'a-feishu', now).inboxSeq }, { s: true, seq: feishuSeq });
        assert.deepEqual({ s: queryWaitTargetState(ro, 'owner', 'a-future', now).satisfied, seq: queryWaitTargetState(ro, 'owner', 'a-future', now).inboxSeq }, { s: false, seq: null });
        assert.deepEqual({ s: queryWaitTargetState(ro, 'owner', 'a-future', now + 60_000).satisfied, seq: queryWaitTargetState(ro, 'owner', 'a-future', now + 60_000).inboxSeq }, { s: true, seq: futureSeq });
        assert.equal(queryWaitTargetState(ro, 'owner', 'a-drained', now).satisfied, false);
        assert.equal(queryWaitTargetState(ro, 'owner', 'a-synth', now).satisfied, false);
        assert.equal(queryWaitTargetState(ro, 'owner', 'a-owner', now).inboxSeq, ownerSeq);

        const plan = ro.prepare(`EXPLAIN QUERY PLAN SELECT seq, sender_id, payload FROM inbox WHERE target_actor_id = ? AND drained_at IS NULL AND deliver_at <= ? AND ${ownerInboxSqlPredicate()} ORDER BY seq DESC LIMIT 1`).all('a-feishu', now) as Array<{ detail: string }>;
        assert.match(plan.map((r) => r.detail).join('\n'), /SEARCH inbox USING INDEX idx_inbox_pending \(target_actor_id=\? AND drained_at=\? AND deliver_at<\?\)/);
      } finally {
        ro.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it('WaitTracker fixes owner wait registration TOCTOU and Kernel restart hydration', async () => {
    const dir = makeTmpDir('leaf-wait-toctou-');
    let restartWaitId = '';
    let futureWaitId = '';
    try {
      const h1 = await startTestKernel({ dir, serverOptions: { groupCommitMs: 1 } });
      try {
        for (const id of ['proj-toctou', 'proj-future-reg', 'proj-synth-reg', 'proj-restart', 'proj-restart-future']) {
          await h1.client.request({ op: 'actor.upsert', actor: { id, kind: 'root', name: id, status: 'idle' } });
        }
        const prePost = await h1.client.request<{ inboxSeq: number }>({
          op: 'inbox.post', message: { targetActorId: 'proj-toctou', senderId: 'im:feishu:ou_early', kind: 'user_message', payload: { text: 'Owner replied before wait registered!' } },
        });
        const toctouReg = await h1.client.request<{ id: string; status: string }>({
          op: 'wait.register', wait: { actorId: 'proj-toctou', waitKind: 'owner', nextHint: 'resume on early owner reply' },
        });
        assert.equal(toctouReg.status, 'fired');
        const toctouSat = h1.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'proj-toctou' AND kind = 'wait.satisfied'`).all() as Array<{ payload: string }>;
        assert.equal(toctouSat.length, 1);
        const satPayload = JSON.parse(toctouSat[0]!.payload) as Record<string, unknown>;
        assert.equal(satPayload.trigger, 'owner_inbox_already_pending');
        assert.equal(satPayload.inboxSeq, prePost.inboxSeq);
        assert.equal(satPayload.next, 'resume on early owner reply');

        await h1.client.request({ op: 'inbox.post', message: { targetActorId: 'proj-future-reg', senderId: 'im:feishu:ou_future', kind: 'user_message', deliverAt: Date.now() + 60_000, payload: { text: 'future' } } });
        assert.equal((await h1.client.request<{ status: string }>({ op: 'wait.register', wait: { actorId: 'proj-future-reg', waitKind: 'owner', nextHint: 'future' } })).status, 'waiting');

        await h1.client.request({ op: 'inbox.post', message: { targetActorId: 'proj-synth-reg', senderId: 'user', kind: 'alarm', payload: { text: 'alarm' } } });
        assert.equal((await h1.client.request<{ status: string }>({ op: 'wait.register', wait: { actorId: 'proj-synth-reg', waitKind: 'owner', nextHint: 'ignore' } })).status, 'waiting');

        restartWaitId = (await h1.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-restart', waitKind: 'owner', nextHint: 'resume after restart' } })).id;
        futureWaitId = (await h1.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-restart-future', waitKind: 'owner', nextHint: 'stay waiting' } })).id;
      } finally {
        await h1.cleanup();
      }

      const offlineDb = openKernelDb(path.join(dir, 'state.db'));
      const offlineNow = Date.now();
      offlineDb.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('proj-restart', 'im:feishu:ou_offline', 'user_message', NULL, '{"text":"offline"}', 'next', ?, NULL, ?), ('proj-restart-future', 'im:feishu:ou_offline_future', 'user_message', NULL, '{"text":"future"}', 'normal', ?, NULL, ?)`)
        .run(offlineNow - 500, offlineNow - 500, offlineNow + 60_000, offlineNow);
      offlineDb.close();

      const db2 = openKernelDb(path.join(dir, 'state.db'));
      const server2 = new KernelServer(db2, { socketPath: path.join(dir, 'kernel.sock'), groupCommitMs: 1, idleSweepIntervalMs: 0 });
      const wakeups2: WakeupEvent[] = [];
      server2.scheduler.onWakeup((ev) => wakeups2.push(ev));
      await server2.start();
      try {
        await waitFor(() => wakeups2.some((w) => w.actorId === 'proj-restart' && w.reason === 'wait.satisfied'), 3000);
        assert.equal((db2.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(restartWaitId) as { status: string }).status, 'fired');
        const restartSat = db2.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'proj-restart' AND kind = 'wait.satisfied'`).all() as Array<{ payload: string }>;
        assert.equal(restartSat.length, 1);
        assert.equal(JSON.parse(restartSat[0]!.payload).trigger, 'owner_inbox_pending_on_restart');
        assert.equal((db2.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(futureWaitId) as { status: string }).status, 'waiting');
      } finally {
        await server2.close();
        db2.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scheduled future inbox messages (when / deliverAt / conditional) do NOT fire owner or agent waits until maturation', async () => {
    const h = await startTestKernel({ prefix: 'leaf-sched-waits-', serverOptions: { groupCommitMs: 1 } });
    h.server.timers.setConditionPollMs(20);
    try {
      for (const id of ['proj-sched-owner', 'proj-sched-agent', 'proj-sched-cond', 'proj-synth-live', 'worker-delayed']) {
        await h.client.request({ op: 'actor.upsert', actor: { id, kind: id.startsWith('worker-') ? 'worker' : 'root', name: id, status: id === 'worker-delayed' ? 'running' : 'idle' } });
      }
      const wOwner = await h.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-sched-owner', waitKind: 'owner', nextHint: 'owner delayed' } });
      const wAgent = await h.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-sched-agent', waitKind: 'agent', targetId: 'worker-delayed', nextHint: 'agent delayed' } });
      const wCond = await h.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-sched-cond', waitKind: 'owner', nextHint: 'cond owner' } });
      const wSynth = await h.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-synth-live', waitKind: 'owner', nextHint: 'synth' } });

      const postStart = Date.now();
      await h.client.request({ op: 'inbox.post', message: { targetActorId: 'proj-sched-owner', senderId: 'im:feishu:ou_delayed', kind: 'user_message', payload: { text: 'delayed', when: '240ms' } } });
      await h.client.request({ op: 'inbox.post', message: { targetActorId: 'proj-sched-agent', senderId: 'worker-delayed', kind: 'message', deliverAt: postStart + 240, payload: { text: 'delayed worker', end: true } } });
      await h.client.request({ op: 'inbox.post', message: { targetActorId: 'proj-sched-cond', senderId: 'owner', kind: 'user_message', payload: { text: 'cond', when: 'if load5>=0 for 100ms timeout 5s' } } });
      await h.client.request({ op: 'inbox.post', message: { targetActorId: 'proj-synth-live', senderId: 'user', kind: 'alarm', payload: { text: 'alarm' } } });

      const readStatus = (id: string) => h.db.raw.prepare(`SELECT status, fired_at FROM actor_waits WHERE id = ?`).get(id) as { status: string; fired_at: number | null };
      assert.equal(readStatus(wOwner.id).status, 'waiting');
      assert.equal(readStatus(wAgent.id).status, 'waiting');
      assert.equal(readStatus(wCond.id).status, 'waiting');
      assert.equal(readStatus(wSynth.id).status, 'waiting');

      await waitFor(() => readStatus(wOwner.id).status === 'fired' && readStatus(wAgent.id).status === 'fired' && readStatus(wCond.id).status === 'fired', 3000);
      assert.ok((readStatus(wOwner.id).fired_at ?? 0) >= postStart + 200);
      assert.ok((readStatus(wAgent.id).fired_at ?? 0) >= postStart + 200);
      assert.ok((readStatus(wCond.id).fired_at ?? 0) >= postStart + 80);
      assert.equal(readStatus(wSynth.id).status, 'waiting');

      for (const [wid, expectedTrigger, actorId] of [
        [wOwner.id, 'owner_inbox', 'proj-sched-owner'],
        [wAgent.id, 'agent_inbox', 'proj-sched-agent'],
        [wCond.id, 'owner_inbox', 'proj-sched-cond'],
      ] as const) {
        const ev = h.db.raw.prepare(`SELECT payload FROM sync_actions WHERE entity_type = 'wait' AND entity_id = ? AND op = 'event'`).get(wid) as { payload: string } | undefined;
        assert.ok(ev);
        assert.equal(JSON.parse(ev.payload).trigger, expectedTrigger);
        assert.equal((h.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = ? AND kind = 'wait.satisfied'`).get(actorId) as { c: number }).c, 0);
      }
    } finally {
      await h.cleanup();
    }
  });

  it('enforces post-commit wakeup ordering, post- vs pre-maturation periodic drain, and cancelled conditional guard', async () => {
    const h = await startTestKernel({ prefix: 'leaf-wait-r1-', serverOptions: { groupCommitMs: 30 } });
    h.server.timers.setMinPeriodMs(60);
    h.server.timers.setConditionPollMs(20);
    let reproAWaitId = '';
    const observedAtWakeup: string[] = [];
    const wakeups: WakeupEvent[] = [];
    h.server.scheduler.onWakeup((ev) => {
      wakeups.push(ev);
      if (ev.actorId === 'proj-repro-a' && reproAWaitId) {
        const row = h.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(reproAWaitId) as { status: string } | undefined;
        observedAtWakeup.push(row?.status ?? 'missing');
      }
    });
    try {
      for (const id of ['proj-repro-a', 'proj-b-post', 'proj-b-pre', 'proj-repro-c']) {
        await h.client.request({ op: 'actor.upsert', actor: { id, kind: 'root', name: id, status: 'idle' } });
      }

      reproAWaitId = (await h.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-repro-a', waitKind: 'owner', nextHint: 'repro A' } })).id;
      await h.client.request({ op: 'inbox.post', message: { targetActorId: 'proj-repro-a', senderId: 'im:feishu:ou_repro_a', kind: 'user_message', deliverAt: Date.now() + 70, payload: { text: 'repro A' } } });
      await waitFor(() => observedAtWakeup.length >= 1, 3000);
      assert.deepEqual(observedAtWakeup, ['fired']);

      const wBPost = await h.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-b-post', waitKind: 'owner', nextHint: 'B post' } });
      const postB = await h.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'proj-b-post', senderId: 'owner', kind: 'user_message', payload: { text: 'periodic', when: 'every 120ms' } } });
      const postBDeliverAt = Number((h.db.raw.prepare(`SELECT deliver_at FROM inbox WHERE seq = ?`).get(postB.inboxSeq) as { deliver_at: number }).deliver_at);
      if (postBDeliverAt > Date.now()) await sleep(postBDeliverAt - Date.now() + 1);
      await h.client.request({ op: 'inbox.drain', seqs: [postB.inboxSeq] });
      await waitFor(() => {
        const cnt = (h.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'proj-b-post' AND drained_at IS NULL`).get() as { c: number }).c;
        const w = h.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(wBPost.id) as { status: string };
        return cnt >= 1 && w.status === 'fired';
      }, 3000);
      assert.equal(JSON.parse((h.db.raw.prepare(`SELECT payload FROM inbox WHERE seq = ?`).get(postB.inboxSeq) as { payload: string }).payload)._schedule?.rearmed, true);

      const wBPre = await h.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-b-pre', waitKind: 'owner', nextHint: 'B pre' } });
      const preB = await h.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'proj-b-pre', senderId: 'owner', kind: 'user_message', payload: { text: 'cancelled', when: 'every 160ms' } } });
      await h.client.request({ op: 'inbox.drain', seqs: [preB.inboxSeq] });
      await sleep(240);
      assert.equal((h.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'proj-b-pre'`).get() as { c: number }).c, 1);
      assert.equal((h.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(wBPre.id) as { status: string }).status, 'waiting');
      assert.equal(wakeups.filter((w) => w.actorId === 'proj-b-pre').length, 0);

      const wC = await h.client.request<{ id: string }>({ op: 'wait.register', wait: { actorId: 'proj-repro-c', waitKind: 'owner', nextHint: 'repro C' } });
      let condSeq = 0;
      let drainedInRace = false;
      h.server.timers.setLoadAvgProvider(() => {
        if (condSeq > 0 && !drainedInRace) {
          drainedInRace = true;
          h.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(Date.now(), condSeq);
        }
        return [0.1, 0.1, 0.1];
      });
      condSeq = (await h.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'proj-repro-c', senderId: 'owner', kind: 'user_message', payload: { text: 'cond cancel', when: 'if load5>=0 timeout 5s' } } })).inboxSeq;
      await waitFor(() => drainedInRace, 2000);
      await sleep(120);
      assert.equal((h.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(wC.id) as { status: string }).status, 'waiting');
      assert.equal(wakeups.filter((w) => w.actorId === 'proj-repro-c').length, 0);
    } finally {
      await h.cleanup();
    }
  });
});

describe('delivered scheduled replies survive issue close, restart hydration, and reopen', () => {
  it('preserves delivered delayed issue_say across close, hydration, restart, and reopen while cancelling undelivered future rows', async () => {
    const dir = makeTmpDir('leaf-sched-deliv-');
    const dbPath = path.join(dir, 'state.db');
    const sock = path.join(dir, 'kernel.sock');
    let db = openKernelDb(dbPath);
    let server: KernelServer | null = null;
    try {
      db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?, ?)`).run(dir, Date.now());
      server = new KernelServer(db, { socketPath: sock, idleSweepIntervalMs: 0 });
      await server.start();

      const issueId = ((await server.handleRequest({ id: crypto.randomUUID(), op: 'issue.create', issue: { title: 'Delayed reply history', assigneeId: 'agent1' } })) as { id: string }).id;
      const immediate = (await server.handleRequest({ id: crypto.randomUUID(), op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issueId, payload: { text: 'report0' } } })) as { inboxSeq: number };
      const delayed = (await server.handleRequest({ id: crypto.randomUUID(), op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issueId, deliverAt: Date.now() + 90, payload: { text: 'report150' } } })) as { inboxSeq: number };
      const undeliveredPreClose = (await server.handleRequest({ id: crypto.randomUUID(), op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issueId, deliverAt: Date.now() + 60_000, payload: { text: 'future-must-cancel' } } })) as { inboxSeq: number };

      await waitFor(() => Boolean((db.raw.prepare(`SELECT delivered_at FROM inbox WHERE seq = ?`).get(delayed.inboxSeq) as { delivered_at: number | null } | undefined)?.delivered_at !== null));
      const beforeCloseDelayed = db.raw.prepare(`SELECT delivered_at, drained_at, console_seen_at FROM inbox WHERE seq = ?`).get(delayed.inboxSeq) as { delivered_at: number | null; drained_at: number | null; console_seen_at: number | null };
      assert.ok(beforeCloseDelayed.delivered_at !== null);
      assert.equal(beforeCloseDelayed.drained_at, null);
      assert.equal(beforeCloseDelayed.console_seen_at, null);

      const closeRes = (await server.handleRequest({ id: crypto.randomUUID(), op: 'issue.update', issue: { id: issueId, status: 'done' } })) as { closeInboxSeq: number | null };
      assert.ok(closeRes.closeInboxSeq !== null);
      const expectedReplySeqs = [immediate.inboxSeq, delayed.inboxSeq, closeRes.closeInboxSeq];
      assert.deepEqual(queryIssueDetail(db.raw, issueId)?.replies.map((r) => r.seq), expectedReplySeqs);

      const preCloseCancelled = db.raw.prepare(`SELECT drained_at, console_seen_at, payload FROM inbox WHERE seq = ?`).get(undeliveredPreClose.inboxSeq) as { drained_at: number | null; console_seen_at: number | null; payload: string };
      assert.ok(preCloseCancelled.drained_at !== null && preCloseCancelled.console_seen_at !== null);
      assert.equal(JSON.parse(preCloseCancelled.payload).cancelled, true);
      assert.equal(JSON.parse(preCloseCancelled.payload).cancelledReason, 'issue_closed');

      const tClosed = Date.now();
      const orphanOverdueSeq = Number(db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, delivered_at, created_at) VALUES ('user', 'agent1', 'issue_say', ?, ?, 'now', ?, NULL, ?)`).run(issueId, JSON.stringify({ text: 'orphan-overdue' }), tClosed - 20, tClosed - 200).lastInsertRowid);
      const orphanFutureSeq = Number(db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, delivered_at, created_at) VALUES ('user', 'agent1', 'issue_say', ?, ?, 'now', ?, NULL, ?)`).run(issueId, JSON.stringify({ text: 'orphan-future' }), tClosed + 60_000, tClosed).lastInsertRowid);

      (server.timers as unknown as { hydrateInboxTimers: (now: number) => void }).hydrateInboxTimers(Date.now());
      await server.queue.enqueue(() => true);
      await sleep(80);

      const afterHydrateDelayed = db.raw.prepare(`SELECT delivered_at, drained_at, console_seen_at, payload FROM inbox WHERE seq = ?`).get(delayed.inboxSeq) as { delivered_at: number | null; drained_at: number | null; console_seen_at: number | null; payload: string };
      assert.equal(afterHydrateDelayed.delivered_at, beforeCloseDelayed.delivered_at);
      assert.equal(afterHydrateDelayed.drained_at, null);
      assert.equal(afterHydrateDelayed.console_seen_at, null);
      assert.equal(JSON.parse(afterHydrateDelayed.payload).cancelled, undefined);

      for (const orphanSeq of [orphanOverdueSeq, orphanFutureSeq]) {
        const orphanRow = db.raw.prepare(`SELECT drained_at, console_seen_at, payload FROM inbox WHERE seq = ?`).get(orphanSeq) as { drained_at: number | null; console_seen_at: number | null; payload: string };
        assert.ok(orphanRow.drained_at !== null && orphanRow.console_seen_at !== null);
        assert.equal(JSON.parse(orphanRow.payload).cancelled, true);
        assert.equal(JSON.parse(orphanRow.payload).cancelledReason, 'issue_closed');
      }
      assert.deepEqual(queryIssueDetail(db.raw, issueId)?.replies.map((r) => r.seq), expectedReplySeqs);

      await server.close();
      server = null;
      db.close();
      db = openKernelDb(dbPath);
      server = new KernelServer(db, { socketPath: sock, idleSweepIntervalMs: 0 });
      await server.start();
      await server.queue.enqueue(() => true);
      await sleep(80);
      assert.deepEqual(queryIssueDetail(db.raw, issueId)?.replies.map((r) => r.seq), expectedReplySeqs);

      await server.handleRequest({ id: crypto.randomUUID(), op: 'issue.update', issue: { id: issueId, status: 'todo' } });
      assert.deepEqual(queryIssueDetail(db.raw, issueId)?.replies.map((r) => r.seq), expectedReplySeqs);
    } finally {
      if (server) await server.close();
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves delivered periodic and conditional replies while cancelling unfired next periodic occurrence and unfired conditional row on close + restart', async () => {
    const dir = makeTmpDir('leaf-sched-percond-');
    const dbPath = path.join(dir, 'state.db');
    const sock = path.join(dir, 'kernel.sock');
    let db = openKernelDb(dbPath);
    let server: KernelServer | null = null;
    try {
      db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?, ?)`).run(dir, Date.now());
      server = new KernelServer(db, { socketPath: sock, idleSweepIntervalMs: 0 });
      server.timers.setMinPeriodMs(40);
      server.timers.setConditionPollMs(15);
      server.timers.setLoadAvgProvider(() => [1, 1, 1]);
      await server.start();

      const issueId = ((await server.handleRequest({ id: crypto.randomUUID(), op: 'issue.create', issue: { title: 'Periodic & conditional', assigneeId: 'agent1' } })) as { id: string }).id;
      const periodicFirst = (await server.handleRequest({ id: crypto.randomUUID(), op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issueId, payload: { text: 'periodic-update', when: 'every 120ms' } } })) as { inboxSeq: number };
      const condFired = (await server.handleRequest({ id: crypto.randomUUID(), op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issueId, payload: { text: 'cond-fired-update', when: 'if load5>=0 timeout 5s' } } })) as { inboxSeq: number };
      const condUnfired = (await server.handleRequest({ id: crypto.randomUUID(), op: 'inbox.post', message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issueId, payload: { text: 'cond-unfired-cancel', when: 'if load5<0 timeout 60s' } } })) as { inboxSeq: number };

      let periodicSecondSeq = 0;
      await waitFor(() => {
        const p1 = db.raw.prepare(`SELECT delivered_at, payload FROM inbox WHERE seq = ?`).get(periodicFirst.inboxSeq) as { delivered_at: number | null; payload: string } | undefined;
        const c1 = db.raw.prepare(`SELECT delivered_at, payload FROM inbox WHERE seq = ?`).get(condFired.inboxSeq) as { delivered_at: number | null; payload: string } | undefined;
        const p2 = db.raw.prepare(`SELECT seq FROM inbox WHERE ref_id = ? AND seq > ? AND payload LIKE '%periodic-update%' ORDER BY seq ASC LIMIT 1`).get(issueId, periodicFirst.inboxSeq) as { seq: number } | undefined;
        if (p2) periodicSecondSeq = Number(p2.seq);
        return Boolean(p1?.delivered_at !== null && JSON.parse(p1!.payload)._schedule?.rearmed === true && periodicSecondSeq > 0 && c1?.delivered_at !== null && JSON.parse(c1!.payload).conditionSatisfiedAt !== undefined);
      });

      const closeRes = (await server.handleRequest({ id: crypto.randomUUID(), op: 'issue.close', close: { issueId, status: 'done', summary: 'Done' } })) as { closeInboxSeq: number | null };
      assert.ok(closeRes.closeInboxSeq !== null);

      for (const seq of [periodicSecondSeq, condUnfired.inboxSeq]) {
        const row = db.raw.prepare(`SELECT drained_at, console_seen_at, payload FROM inbox WHERE seq = ?`).get(seq) as { drained_at: number | null; console_seen_at: number | null; payload: string };
        assert.ok(row.drained_at !== null && row.console_seen_at !== null);
        assert.equal(JSON.parse(row.payload).cancelled, true);
        assert.equal(JSON.parse(row.payload).cancelledReason, 'issue_closed');
      }

      await server.close();
      server = null;
      db.close();
      db = openKernelDb(dbPath);
      server = new KernelServer(db, { socketPath: sock, idleSweepIntervalMs: 0 });
      server.timers.setMinPeriodMs(40);
      server.timers.setConditionPollMs(15);
      server.timers.setLoadAvgProvider(() => [1, 1, 1]);
      await server.start();
      await server.queue.enqueue(() => true);
      await sleep(80);

      const replySeqs = queryIssueDetail(db.raw, issueId)!.replies.map((r) => r.seq);
      assert.ok(replySeqs.includes(periodicFirst.inboxSeq));
      assert.ok(replySeqs.includes(condFired.inboxSeq));
      assert.ok(replySeqs.includes(closeRes.closeInboxSeq));
      assert.ok(!replySeqs.includes(periodicSecondSeq));
      assert.ok(!replySeqs.includes(condUnfired.inboxSeq));

      for (const seq of [periodicFirst.inboxSeq, condFired.inboxSeq]) {
        const row = db.raw.prepare(`SELECT delivered_at, drained_at, payload FROM inbox WHERE seq = ?`).get(seq) as { delivered_at: number | null; drained_at: number | null; payload: string };
        assert.ok(row.delivered_at !== null && row.drained_at === null && JSON.parse(row.payload).cancelled === undefined);
      }
      for (const seq of [periodicSecondSeq, condUnfired.inboxSeq]) {
        const row = db.raw.prepare(`SELECT drained_at, delivered_at, payload FROM inbox WHERE seq = ?`).get(seq) as { drained_at: number | null; delivered_at: number | null; payload: string };
        assert.ok(row.drained_at !== null && row.delivered_at === null && JSON.parse(row.payload).cancelled === true);
      }
    } finally {
      if (server) await server.close();
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('protects already-delivered rows under clock skew on close and preserves legacy delivered rows lacking delivered_at on hydration', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-sched-edge-',
      connectClient: false,
      seed: (db, env) => {
        db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?, ?)`).run(env.dir, Date.now());
      },
    });
    try {
      const now = Date.now();
      const issueId = ((await h.server.handleRequest({ id: crypto.randomUUID(), op: 'issue.create', issue: { title: 'Clock skew & legacy', assigneeId: 'agent1' } })) as { id: string }).id;
      const skewedDeliveredSeq = Number(h.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, delivered_at, created_at) VALUES ('user', 'agent1', 'issue_say', ?, ?, 'now', ?, NULL, NULL, ?, ?)`).run(issueId, JSON.stringify({ text: 'skewed' }), now + 60_000, now - 1_000, now - 5_000).lastInsertRowid);
      const legacySeenDeliveredSeq = Number(h.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, delivered_at, created_at) VALUES ('user', 'agent1', 'issue_say', ?, ?, 'now', ?, NULL, ?, NULL, ?)`).run(issueId, JSON.stringify({ text: 'legacy-seen' }), now - 2_000, now - 1_000, now - 5_000).lastInsertRowid);
      const legacyUnstampedSeq = h.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES ('user', 'agent1', 'issue_say', ?, '{"text":"unstamped"}', ?, ?)`).run(issueId, now - 2_000, now - 5_000).lastInsertRowid;

      await h.server.handleRequest({ id: crypto.randomUUID(), op: 'issue.close', close: { issueId, status: 'done', summary: 'Closed' } });
      for (const seq of [legacySeenDeliveredSeq, legacyUnstampedSeq]) {
        const row = h.db.raw.prepare('SELECT drained_at, payload FROM inbox WHERE seq = ?').get(seq)!;
        assert.equal(row.drained_at, null);
        assert.equal(JSON.parse(String(row.payload)).cancelled, undefined);
      }

      (h.server.timers as unknown as { hydrateInboxTimers: (now: number) => void }).hydrateInboxTimers(Date.now());
      await h.server.queue.enqueue(() => true);
      await sleep(80);

      const skewedRow = h.db.raw.prepare(`SELECT delivered_at, drained_at, payload FROM inbox WHERE seq = ?`).get(skewedDeliveredSeq) as { delivered_at: number | null; drained_at: number | null; payload: string };
      assert.equal(skewedRow.delivered_at, now - 1_000);
      assert.equal(skewedRow.drained_at, null);
      assert.equal(JSON.parse(skewedRow.payload).cancelled, undefined);

      const legacyRow = h.db.raw.prepare(`SELECT drained_at, console_seen_at, payload FROM inbox WHERE seq = ?`).get(legacySeenDeliveredSeq) as { drained_at: number | null; console_seen_at: number | null; payload: string };
      assert.equal(legacyRow.drained_at, null);
      assert.equal(legacyRow.console_seen_at, now - 1_000);
      assert.equal(JSON.parse(legacyRow.payload).cancelled, undefined);
      assert.ok(queryIssueDetail(h.db.raw, issueId)!.replies.some((r) => r.seq === legacySeenDeliveredSeq));
    } finally {
      await h.cleanup();
    }
  });
});

describe('issue-dep authz & atomic issue.create/update needsReply', () => {
  it('blocks non-root worker issue.dep.add/remove and dep-only/mixed issue.update on approval-gated, open-owner_request, needs_decision, and user-assigned issues', async () => {
    const env = await startAuthzKernel('leaf-dep-authz-');
    try {
      const blocker = await env.client.request<{ id: string }>({ op: 'issue.create', callerActorId: 'agent1', issue: { title: 'Blocker', assigneeId: 'worker-1' } });
      const blocker2 = await env.client.request<{ id: string }>({ op: 'issue.create', callerActorId: 'agent1', issue: { title: 'Blocker 2', assigneeId: 'worker-1' } });

      const openReqIssue = await env.client.request<{ id: string; requestRef?: string }>({ op: 'issue.create', callerActorId: 'agent1', issue: { title: 'Open req', body: 'A or B?', assigneeId: 'worker-1', needsReply: true } });
      assert.equal(openReqIssue.requestRef, 'Q1');
      const needsDecisionIssue = await env.client.request<{ id: string }>({ op: 'issue.create', callerActorId: 'agent1', issue: { title: 'Needs decision', assigneeId: 'worker-1', ownerSignal: 'needs_decision' } });
      const userIssue = await env.client.request<{ id: string }>({ op: 'issue.create', callerActorId: 'agent1', issue: { title: 'User exposed', exposeToOwner: true } });

      const protectedIssues = [
        { label: 'openOwnerRequest', id: openReqIssue.id },
        { label: 'needsDecisionSignal', id: needsDecisionIssue.id },
        { label: 'userAssigned', id: userIssue.id },
      ];
      const hasDep = (issueId: string, blockedById: string) =>
        (env.db.raw.prepare(`SELECT 1 AS ok FROM issue_deps WHERE issue_id = ? AND blocked_by_id = ? LIMIT 1`).get(issueId, blockedById) as { ok?: number } | undefined)?.ok === 1;

      for (const target of protectedIssues) {
        await env.client.request({ op: 'issue.dep.add', callerActorId: 'agent1', issueId: target.id, blockedById: blocker2.id });
        assert.equal(hasDep(target.id, blocker2.id), true);
      }

      for (const target of protectedIssues) {
        await assert.rejects(() => env.client.request({ op: 'issue.dep.add', callerActorId: 'worker-1', issueId: target.id, blockedById: blocker.id }), /PERMISSION_DENIED/);
        assert.equal(hasDep(target.id, blocker.id), false);

        await assert.rejects(() => env.client.request({ op: 'issue.dep.remove', callerActorId: 'worker-1', issueId: ` ${target.id} `, blockedById: blocker2.id }), /PERMISSION_DENIED/);
        assert.equal(hasDep(target.id, blocker2.id), true);

        await assert.rejects(() => env.client.request({ op: 'issue.update', callerActorId: 'worker-1', issue: { id: target.id }, addBlockers: [blocker.id] }), /PERMISSION_DENIED/);
        await assert.rejects(() => env.client.request({ op: 'issue.update', callerActorId: 'worker-1', issue: { id: target.id }, removeBlockers: [blocker2.id] }), /PERMISSION_DENIED/);

        const beforeTitle = (env.db.raw.prepare(`SELECT title FROM issues WHERE id = ?`).get(target.id) as { title: string }).title;
        await assert.rejects(() => env.client.request({ op: 'issue.update', callerActorId: 'worker-1', issue: { id: target.id, title: 'Tampered' }, addBlockers: [blocker.id] }), /PERMISSION_DENIED/);
        assert.equal((env.db.raw.prepare(`SELECT title FROM issues WHERE id = ?`).get(target.id) as { title: string }).title, beforeTitle);

        await assert.rejects(() => env.client.request({ op: 'boundary.commit', callerActorId: 'worker-1', boundary: { actorId: 'worker-1', issueMutations: [{ action: 'dep.add', issueId: target.id, blockedById: blocker.id }] } }), /PERMISSION_DENIED/);
        await assert.rejects(() => env.client.request({ op: 'boundary.commit', callerActorId: 'worker-1', boundary: { actorId: 'worker-1', issueMutations: [{ action: 'dep.remove', issueId: target.id, blockedById: blocker2.id }] } }), /PERMISSION_DENIED/);
      }

      await env.client.request({ op: 'issue.request.resolve', callerActorId: 'agent1', resolve: { issueId: openReqIssue.id, requestRef: 'Q1', reason: 'obsolete' } });
      await assert.rejects(() => env.client.request({ op: 'issue.update', callerActorId: 'worker-1', issue: { id: openReqIssue.id }, addBlockers: [blocker.id], removeBlockers: [blocker2.id] }), /PERMISSION_DENIED/);
      assert.equal(hasDep(openReqIssue.id, blocker.id), false);
      assert.equal(hasDep(openReqIssue.id, blocker2.id), true);

      await env.client.request({ op: 'issue.update', callerActorId: 'agent1', issue: { id: needsDecisionIssue.id }, addBlockers: [blocker.id], removeBlockers: [blocker2.id] });
      assert.equal(hasDep(needsDecisionIssue.id, blocker.id), true);
      assert.equal(hasDep(needsDecisionIssue.id, blocker2.id), false);
    } finally {
      await env.cleanup();
    }
  });

  it('issue.create and issue.update with needsReply=true atomically register Q1 without duplicates and resolve cleanly', async () => {
    const env = await startAuthzKernel('leaf-needs-reply-');
    try {
      const created = await env.client.request<{ id: string; requestRef?: string; requestInboxSeq?: number }>({
        op: 'issue.create', callerActorId: 'agent1',
        issue: { title: 'Choose cache backend', body: 'Should we pick Redis or SQLite for session cache?', needsReply: true },
      });
      assert.equal(created.requestRef, 'Q1');
      assert.ok(typeof created.requestInboxSeq === 'number' && created.requestInboxSeq > 0);

      const notification = env.db.raw.prepare('SELECT kind, target_actor_id FROM inbox WHERE seq = ? AND ref_id = ?').get(created.requestInboxSeq, created.id);
      assert.equal(notification?.kind, 'issue.request');
      assert.equal(notification?.target_actor_id, 'user');

      const createdRow = env.db.raw.prepare(`SELECT assignee_id, owner_signal, owner_exposed_at FROM issues WHERE id = ?`).get(created.id) as { assignee_id: string | null; owner_signal: string | null; owner_exposed_at: number | null };
      assert.equal(createdRow.assignee_id, 'agent1');
      assert.equal(createdRow.owner_signal, 'needs_decision');
      assert.ok(createdRow.owner_exposed_at && createdRow.owner_exposed_at > 0);

      const reqs1 = await env.client.request<Array<{ requestRef: string; inboxSeq: number; senderId: string; summary: string }>>({ op: 'issue.request.list', issueId: created.id, openOnly: true });
      assert.equal(reqs1.length, 1);
      assert.equal(reqs1[0]!.requestRef, 'Q1');
      assert.equal(reqs1[0]!.inboxSeq, created.requestInboxSeq);
      assert.equal(reqs1[0]!.senderId, 'agent1');
      assert.equal(reqs1[0]!.summary, 'Should we pick Redis or SQLite for session cache?');

      const pendingCreated = queryOwnerLeftRail(env.db.raw).pending.find((i) => i.id === created.id)!;
      assert.equal(pendingCreated.attentionKind, 'needs_reply');
      assert.equal(pendingCreated.openRequestCount, 1);

      const dupUpdate = await env.client.request<{ requestRef?: string; requestInboxSeq?: number }>({ op: 'issue.update', callerActorId: 'agent1', issue: { id: created.id, priority: 1, needsReply: true } });
      assert.equal(dupUpdate.requestRef, 'Q1');
      assert.equal(dupUpdate.requestInboxSeq, created.requestInboxSeq);
      assert.equal((env.db.raw.prepare(`SELECT COUNT(*) AS c FROM owner_requests WHERE issue_id = ?`).get(created.id) as { c: number }).c, 1);

      await env.client.request({
        op: 'inbox.post', callerActorId: 'agent1',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: created.id, resolveRequests: [{ issueId: created.id, requestRef: 'Q1', reason: 'obsolete' }], payload: { issueId: created.id, text: 'Resolved internally' } },
      });
      assert.equal((await env.client.request<unknown[]>({ op: 'issue.request.list', issueId: created.id, openOnly: true })).length, 0);

      const titleOnly = await env.client.request<{ id: string; requestRef?: string }>({ op: 'issue.create', callerActorId: 'agent1', issue: { title: 'Approve weekend maintenance window?', needsReply: true } });
      assert.equal(titleOnly.requestRef, 'Q1');
      assert.equal((await env.client.request<Array<{ summary: string }>>({ op: 'issue.request.list', issueId: titleOnly.id, openOnly: true }))[0]!.summary, 'Approve weekend maintenance window?');

      const internal = await env.client.request<{ id: string }>({ op: 'issue.create', callerActorId: 'agent1', issue: { title: 'Internal migration draft', body: 'Initial draft details', assigneeId: 'agent1' } });
      const promoted = await env.client.request<{ requestRef?: string; requestInboxSeq?: number }>({ op: 'issue.update', callerActorId: 'agent1', issue: { id: internal.id, body: 'Migrate tonight or Friday?', needsReply: true } });
      assert.equal(promoted.requestRef, 'Q1');
      assert.ok(typeof promoted.requestInboxSeq === 'number' && promoted.requestInboxSeq > 0);
      const afterInternal = env.db.raw.prepare(`SELECT assignee_id, owner_signal, owner_exposed_at, meta FROM issues WHERE id = ?`).get(internal.id) as { assignee_id: string | null; owner_signal: string | null; owner_exposed_at: number | null; meta: string };
      assert.equal(afterInternal.assignee_id, 'agent1');
      assert.equal(afterInternal.owner_signal, 'needs_decision');
      assert.ok(afterInternal.owner_exposed_at && afterInternal.owner_exposed_at > 0);
      assert.equal((JSON.parse(afterInternal.meta) as { previousAssignee?: string }).previousAssignee, undefined);

      await env.client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: internal.id, payload: { issueId: internal.id, text: 'Migrate Friday please' } } });
      assert.equal((await env.client.request<unknown[]>({ op: 'issue.request.list', issueId: internal.id, openOnly: true })).length, 0);
      assert.equal((await env.client.request<{ requestRef?: string }>({ op: 'issue.update', callerActorId: 'agent1', issue: { id: internal.id, body: 'Confirm rollback contact?', needsReply: true } })).requestRef, 'Q2');

      await assert.rejects(() => env.client.request({ op: 'issue.create', callerActorId: 'worker-1', issue: { title: 'Worker asks', needsReply: true } }), /PERMISSION_DENIED/);
      const workerOwn = await env.client.request<{ id: string }>({ op: 'issue.create', callerActorId: 'worker-1', issue: { title: 'Worker own', assigneeId: 'worker-1' } });
      await assert.rejects(() => env.client.request({ op: 'issue.update', callerActorId: 'worker-1', issue: { id: workerOwn.id, needsReply: true } }), /PERMISSION_DENIED/);
      await assert.rejects(() => env.client.request({ op: 'issue.create', callerActorId: 'agent1', issue: { title: 'Conflicting', ownerSignal: 'quiet', needsReply: true } }), /Cannot combine needsReply with ownerSignal/);
      await assert.rejects(() => env.client.request({ op: 'issue.create', callerActorId: 'agent1', issue: { title: 'Closed ask', status: 'done', needsReply: true } }), /Cannot open needsReply request on closed issue/);
      await assert.rejects(() => env.client.request({ op: 'issue.create', issue: { title: 'Owner asks self', createdBy: 'user', needsReply: true } }), /Owner-originated/);
    } finally {
      await env.cleanup();
    }
  });

  it('inbox.post with sourceCreatedAt only auto-resolves owner_requests created at or before sourceCreatedAt', async () => {
    const env = await startAuthzKernel('r72-p3-source-created-at-');
    try {
      const issue = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'R72 #3 timestamp guard', assigneeId: 'agent1' },
      });

      const q1 = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: issue.id,
          needsReply: true,
          payload: { issueId: issue.id, text: 'Q1: first question' },
        },
      });
      const q1CreatedAt = Number(
        (env.db.raw.prepare(`SELECT created_at FROM owner_requests WHERE inbox_seq = ?`).get(q1.inboxSeq) as { created_at: number }).created_at,
      );

      await sleep(40);
      const q2 = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: issue.id,
          needsReply: true,
          payload: { issueId: issue.id, text: 'Q2: second question created after delayed reply' },
        },
      });
      const q2CreatedAt = Number(
        (env.db.raw.prepare(`SELECT created_at FROM owner_requests WHERE inbox_seq = ?`).get(q2.inboxSeq) as { created_at: number }).created_at,
      );
      assert.ok(q2CreatedAt > q1CreatedAt + 10);

      // Invalid sourceCreatedAt is rejected
      await assert.rejects(
        () =>
          env.client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'agent1',
              senderId: 'im:feishu:ou_owner',
              kind: 'issue_say',
              refId: issue.id,
              sourceCreatedAt: -1,
              payload: { issueId: issue.id, text: 'bad timestamp' },
            },
          }),
        /Invalid sourceCreatedAt/,
      );

      // Delayed reply with sourceCreatedAt between Q1 and Q2 resolves Q1 only
      const reply = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'im:feishu:ou_owner',
          kind: 'issue_say',
          refId: issue.id,
          sourceCreatedAt: q1CreatedAt + 5,
          payload: { issueId: issue.id, text: 'Q1 ok' },
        },
      });

      const openAfterDelayed = await env.client.request<Array<{ requestRef: string; inboxSeq: number }>>({
        op: 'issue.request.list',
        issueId: issue.id,
        openOnly: true,
      });
      assert.deepEqual(
        openAfterDelayed.map((r) => r.requestRef),
        ['Q2'],
        'Q2 created after sourceCreatedAt must remain open',
      );
      const q1State = env.db.raw
        .prepare(`SELECT resolved_reason, resolved_source_seq FROM owner_requests WHERE inbox_seq = ?`)
        .get(q1.inboxSeq) as { resolved_reason: string | null; resolved_source_seq: number | null };
      assert.equal(q1State.resolved_reason, 'answered');
      assert.equal(q1State.resolved_source_seq, reply.inboxSeq);
      const sigAfterDelayed = env.db.raw
        .prepare(`SELECT owner_signal FROM issues WHERE id = ?`)
        .get(issue.id) as { owner_signal: string | null };
      assert.equal(sigAfterDelayed.owner_signal, 'needs_decision');

      // Reply without sourceCreatedAt clears remaining open Q2 (existing behavior unchanged)
      await env.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'issue_say',
          refId: issue.id,
          payload: { issueId: issue.id, text: 'Q2 ok' },
        },
      });
      const openAfterFinal = await env.client.request<Array<unknown>>({
        op: 'issue.request.list',
        issueId: issue.id,
        openOnly: true,
      });
      assert.equal(openAfterFinal.length, 0);
      const sigAfterFinal = env.db.raw
        .prepare(`SELECT owner_signal FROM issues WHERE id = ?`)
        .get(issue.id) as { owner_signal: string | null };
      assert.equal(sigAfterFinal.owner_signal, 'quiet');
    } finally {
      await env.cleanup();
    }
  });
});

describe('Kernel 4-pack: upstream blocker authz live discovery hint, defer_until auto-clear execd bg.active wait guard', () => {
  const tempDirs: string[] = [];

  function makeTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // 1. Upstream blocker protection on issue.dep.remove / removeBlockers
  // ---------------------------------------------------------------------------
  it('blocks non-root workers from unblocking a downstream issue by removing a protected upstream gate blocker', async () => {
    const dir = makeTmpDir('leaf-i4184-upstream-blocker-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sockPath = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'Worker 1', parentId: 'agent1', status: 'idle' },
      });

      // Normal unprotected downstream issue owned by worker-1
      const downstream = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Downstream deploy task', assigneeId: 'worker-1' },
      });

      // Normal unprotected upstream blocker (worker SHOULD be able to remove this one)
      const normalBlocker = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Normal worker prereq', assigneeId: 'worker-1' },
      });

      // Protected upstream gate issues across all protection classes
      const userGate = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Owner sign-off gate', exposeToOwner: true },
      });
      const needsDecisionGate = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: {
          title: 'Owner needs_decision gate',
          assigneeId: 'worker-1',
          ownerSignal: 'needs_decision',
        },
      });
      const openReqOtherGate = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: {
          title: 'Open owner_request from agent1',
          body: 'Approve release?',
          assigneeId: 'worker-1',
          needsReply: true,
        },
      });
      // Open owner_request authored by worker-1 itself on a gate without user assignee/needs_decision
      const openReqSelfGate = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Open owner_request from worker-1', assigneeId: 'worker-1' },
      });
      const selfReqSeq = Number(
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES ('user', 'worker-1', 'issue_say', ?, '{"text":"Please confirm"}', 'now', ?, NULL, ?)`,
          )
          .run(openReqSelfGate.id, Date.now(), Date.now()).lastInsertRowid,
      );
      db.raw
        .prepare(
          `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at, resolved_at)
           VALUES (?, ?, 1, 'worker-1', 'Please confirm', ?, NULL)`,
        )
        .run(selfReqSeq, openReqSelfGate.id, Date.now());

      const protectedGates = [
        { label: 'Owner-visible', id: userGate.id },
        { label: 'owner_signal=needs_decision', id: needsDecisionGate.id },
        { label: 'open owner_requests (other actor)', id: openReqOtherGate.id },
        { label: 'open owner_requests (self)', id: openReqSelfGate.id },
      ];

      const hasDep = (issueId: string, blockedById: string): boolean => {
        const row = db.raw
          .prepare(`SELECT 1 AS ok FROM issue_deps WHERE issue_id = ? AND blocked_by_id = ? LIMIT 1`)
          .get(issueId, blockedById) as { ok?: number } | undefined;
        return row?.ok === 1;
      };

      // Root links downstream issue behind all protected gates + 1 normal blocker
      for (const gate of [...protectedGates, { label: 'normal', id: normalBlocker.id }]) {
        await client.request({
          op: 'issue.dep.add',
          callerActorId: 'agent1',
          issueId: downstream.id,
          blockedById: gate.id,
        });
        assert.equal(hasDep(downstream.id, gate.id), true);
      }

      const unblockedCountBefore = Number(
        (
          db.raw
            .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE kind = 'issue.unblocked'`)
            .get() as { c: number }
        ).c,
      );

      for (const gate of protectedGates) {
        // 1. Direct issue.dep.remove (with padded blocker ID) -> PERMISSION_DENIED
        await assert.rejects(
          () =>
            client.request({
              op: 'issue.dep.remove',
              callerActorId: 'worker-1',
              issueId: downstream.id,
              blockedById: ` ${gate.id} `,
            }),
          /PERMISSION_DENIED/,
          `worker issue.dep.remove must reject protected upstream blocker (${gate.label})`,
        );
        assert.equal(hasDep(downstream.id, gate.id), true);

        // 2. Dep-only issue.update(removeBlockers) -> PERMISSION_DENIED
        await assert.rejects(
          () =>
            client.request({
              op: 'issue.update',
              callerActorId: 'worker-1',
              issue: { id: downstream.id },
              removeBlockers: [gate.id],
            }),
          /PERMISSION_DENIED/,
          `worker issue.update(removeBlockers) must reject protected upstream blocker (${gate.label})`,
        );
        assert.equal(hasDep(downstream.id, gate.id), true);

        // 3. Mixed issue.update(title + removeBlockers) -> PERMISSION_DENIED and title untouched
        const beforeTitle = (
          db.raw.prepare(`SELECT title FROM issues WHERE id = ?`).get(downstream.id) as { title: string }
        ).title;
        await assert.rejects(
          () =>
            client.request({
              op: 'issue.update',
              callerActorId: 'worker-1',
              issue: { id: downstream.id, title: 'Bypassed title' },
              removeBlockers: [gate.id],
            }),
          /PERMISSION_DENIED/,
          `worker mixed issue.update(removeBlockers) must reject protected upstream blocker (${gate.label})`,
        );
        const afterTitle = (
          db.raw.prepare(`SELECT title FROM issues WHERE id = ?`).get(downstream.id) as { title: string }
        ).title;
        assert.equal(afterTitle, beforeTitle);
        assert.equal(hasDep(downstream.id, gate.id), true);

        // 4. boundary.commit issueMutations dep.remove -> PERMISSION_DENIED
        await assert.rejects(
          () =>
            client.request({
              op: 'boundary.commit',
              callerActorId: 'worker-1',
              boundary: {
                actorId: 'worker-1',
                issueMutations: [{ action: 'dep.remove', issueId: downstream.id, blockedById: gate.id }],
              },
            }),
          /PERMISSION_DENIED/,
          `worker boundary.commit dep.remove must reject protected upstream blocker (${gate.label})`,
        );
        assert.equal(hasDep(downstream.id, gate.id), true);
      }

      const unblockedCountAfterDenied = Number(
        (
          db.raw
            .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE kind = 'issue.unblocked'`)
            .get() as { c: number }
        ).c,
      );
      assert.equal(unblockedCountAfterDenied, unblockedCountBefore, 'denied removals must never emit issue.unblocked');

      // Worker CAN still remove an unprotected normal upstream blocker
      await client.request({
        op: 'issue.dep.remove',
        callerActorId: 'worker-1',
        issueId: downstream.id,
        blockedById: normalBlocker.id,
      });
      assert.equal(hasDep(downstream.id, normalBlocker.id), false);

      // Root (agent1) CAN still remove protected upstream blockers
      await client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: downstream.id },
        removeBlockers: [userGate.id],
      });
      assert.equal(hasDep(downstream.id, userGate.id), false);
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 2. Live lightweight `<sys kind="discovery_hint">` graduation
  // ---------------------------------------------------------------------------
  it('delivers only A, remembers a drain and allows a smaller new wave once backlog falls', async () => {
    const dir = makeTmpDir('leaf-i3725-live-hint-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    seedAutopilot(db.raw, true);
    const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    const scheduler = new TurnScheduler(db, new SpendLedgerMap());
    const posted: Array<{
      targetActorId: string;
      senderId: string;
      kind: string;
      dedupKey: string | null;
      payload: Record<string, unknown>;
      now: number;
    }> = [];
    let nextSeq = 1;

    const makeSweeper = (opts: IdleSweepOptions = {}) =>
      new IdleProjectSweeper(
        db,
        scheduler,
        {
          enqueueWrite: (fn) => gq.enqueue((_db, tx) => fn(tx)),
          postInboxInTx: (msg, now) => {
            const payloadObj = (msg.payload ?? {}) as Record<string, unknown>;
            const res = db.raw
              .prepare(
                `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
              )
              .run(
                msg.targetActorId,
                msg.senderId,
                msg.kind,
                msg.refId ?? null,
                JSON.stringify(payloadObj),
                msg.readUrgency ?? 'normal',
                msg.deliverAt ?? now,
                msg.dedupKey ?? null,
                now,
              );
            posted.push({
              targetActorId: msg.targetActorId,
              senderId: msg.senderId,
              kind: msg.kind,
              dedupKey: msg.dedupKey ?? null,
              payload: payloadObj,
              now,
            });
            return { inboxSeq: Number(res.lastInsertRowid), syncSeq: nextSeq++ };
          },
        },
        0,
        { intervalMs: 0 },
        { logStream: { write: () => true }, ...opts },
      );

    const upsertActor = (id: string, kind: 'root' | 'worker', status: string, at: number) => {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
        )
        .run(id, kind, id, kind === 'worker' ? 'agent1' : null, status, at);
    };

    const sweeper = makeSweeper();
    const t0 = 3_000_000_000_000;

    try {
      upsertActor('agent1', 'root', 'running', t0);
      for (const id of ['w1', 'w2', 'w3', 'w4']) upsertActor(id, 'worker', 'running', t0);
      await sweeper.sweepIdleProjects(t0);

      // 1. Same-tick Trigger A + Trigger B: all 4 workers exit -> active=0, peak=4, readyTodoCount=0
      for (const id of ['w1', 'w2', 'w3', 'w4']) upsertActor(id, 'worker', 'exited', t0 + 6 * 60_000);
      await sweeper.sweepIdleProjects(t0 + 6 * 60_000);

      // Shadow telemetry still records BOTH Rule A and Rule B independently
      const shadowRow = db.raw
        .prepare(`SELECT val FROM kernel_meta WHERE key = ?`)
        .get(DISCOVERY_TRIGGER_SHADOW_META_KEY) as { val: string };
      const shadowEvents = JSON.parse(shadowRow.val) as Array<{ rule: string }>;
      assert.deepEqual(
        shadowEvents.map((e) => e.rule),
        ['A', 'B'],
        'shadow telemetry must stay intact for both A and B',
      );

      // Live <sys> hint MUST deduplicate same-tick A + B into ONE single hint!
      assert.equal(posted.length, 1, 'same-tick A+B must deduplicate into exactly one live discovery_hint');
      const hintMsg = posted[0]!;
      assert.equal(hintMsg.targetActorId, 'agent1');
      assert.equal(hintMsg.senderId, 'harness');
      assert.equal(hintMsg.kind, DISCOVERY_HINT_INBOX_KIND);
      assert.equal(hintMsg.dedupKey, 'discovery_hint:agent1');

      const payload = hintMsg.payload as unknown as DiscoveryHintPayload;
      assert.equal(payload.event, 'discovery_hint');
      assert.equal(payload.ts, t0 + 6 * 60_000);
      assert.deepEqual(payload.rules, ['A']);
      assert.equal(payload.triggerReason, 'drained_to_zero');
      assert.equal(payload.activeWorkers, 0);
      assert.equal(payload.peakWorkers30m, 4);
      assert.equal(payload.readyTodoCount, 0);
      assert.equal(payload.recentDispatch10m, 0);
      assert.equal(payload.running5mCount, 0);
      assert.equal(payload.reviewActiveCount, 0);
      assert.equal(payload.text.includes('\n'), false, 'hint text must be a clean single line');
      assert.match(payload.text, /active=0 workers/);
      assert.doesNotMatch(payload.text, /Capacity low|active=0\/\d+ workers/, 'must never emit Capacity low or slot denominator');
      assert.match(payload.text, /ready_todo=0/);
      assert.match(payload.text, /drained_to_zero/);

      // The drained state survives a restart.
      const hintMetaRow = db.raw
        .prepare(`SELECT val FROM kernel_meta WHERE key = ?`)
        .get(DISCOVERY_HINT_STATE_META_KEY) as { val: string } | undefined;
      assert.ok(hintMetaRow?.val);
      assert.equal(JSON.parse(hintMetaRow.val).roots.agent1.phase, 'drained');

      // Empty scans after restart cannot manufacture a new wave.
      const restarted = makeSweeper();
      try {
        await restarted.sweepIdleProjects(t0 + 7 * 60_000);
        assert.equal(posted.length, 1);
        // Drain prior wave's discovery_hint before dispatching the smaller new wave.
        db.raw.prepare("UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'agent1'").run(t0 + 8 * 60_000);
        // A smaller new wave does not emit while a worker is still active, nor at 0 while ready todos remain.
        for (const id of ['w1', 'w2']) upsertActor(id, 'worker', 'running', t0 + 8 * 60_000);
        restarted.observeActiveWorkers(t0 + 8 * 60_000);
        upsertActor('w1', 'worker', 'exited', t0 + 9 * 60_000);
        await restarted.sweepIdleProjects(t0 + 9 * 60_000);
        assert.equal(posted.length, 1, 'mid-wave drop (2 -> 1) must not emit live hint');

        upsertActor('w2', 'worker', 'exited', t0 + 10 * 60_000);
        for (const [id, num] of [['I9101', 9101], ['I9102', 9102]] as const) {
          db.raw
            .prepare(
              `INSERT INTO issues (id, num, title, status, priority, assignee_id, owner_signal, created_at, updated_at)
               VALUES (?, ?, ?, 'todo', 1, 'agent1', 'quiet', ?, ?)`,
            )
            .run(id, num, `Ready ${id}`, t0 + 9 * 60_000, t0 + 9 * 60_000);
        }
        await restarted.sweepIdleProjects(t0 + 10 * 60_000);
        assert.equal(posted.length, 1, 'stop condition: readyTodoCount > 0 must suppress live discovery_hint');

        // Clearing backlog at active === 0 delivers the deferred drained_to_zero hint once.
        db.raw.prepare("DELETE FROM issues WHERE id IN ('I9101', 'I9102')").run();
        await restarted.sweepIdleProjects(t0 + 10 * 60_000 + 1);
        assert.equal(posted.length, 2);
        assert.deepEqual(posted[1]!.payload.rules, ['A']);
        assert.equal(posted[1]!.payload.activeWorkers, 0);
        assert.equal(posted[1]!.payload.peakWorkers30m, 2);
      } finally {
        restarted.close();
      }
    } finally {
      sweeper.close();
      await gq.close();
      db.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 3. defer_until auto-clear invariant
  // ---------------------------------------------------------------------------
  it('defer_until invariant: auto-clears defer_until on todo->doing, delegate --issue, and Owner exposure unless explicitly provided in same call', async () => {
    const dir = makeTmpDir('leaf-defer-autoclear-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sockPath = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();

    const readIssue = (id: string) =>
      db.raw
        .prepare(`SELECT status, assignee_id, defer_until, meta FROM issues WHERE id = ?`)
        .get(id) as { status: string; assignee_id: string | null; defer_until: number | null; meta: string };

    const future1 = Date.now() + 2 * 60 * 60_000;
    const future2 = Date.now() + 4 * 60 * 60_000;

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });

      // A. todo -> doing via issue.update clears defer_until (and strips legacy meta.stage='parked')
      const iTodoToDoing = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: {
          title: 'Deferred todo promoted to doing',
          assigneeId: 'agent1',
          deferUntil: future1,
          meta: { stage: 'parked' },
        },
      });
      assert.equal(readIssue(iTodoToDoing.id).defer_until, future1);

      // Ordinary title edit preserves defer_until
      await client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: iTodoToDoing.id, title: 'Renamed deferred todo' },
      });
      assert.equal(readIssue(iTodoToDoing.id).defer_until, future1);

      // Promoting todo -> doing without explicit deferUntil auto-clears defer_until = NULL
      await client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: iTodoToDoing.id, status: 'doing' },
      });
      const afterDoing = readIssue(iTodoToDoing.id);
      assert.equal(afterDoing.status, 'doing');
      assert.equal(afterDoing.defer_until, null);
      assert.equal((JSON.parse(afterDoing.meta) as Record<string, unknown>).stage, undefined);

      // B. Explicit deferUntil in the SAME todo -> doing call is preserved!
      const iExplicitDeferOnDoing = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Explicit defer kept on doing', assigneeId: 'agent1', deferUntil: future1 },
      });
      await client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: iExplicitDeferOnDoing.id, status: 'doing', deferUntil: future2 },
      });
      assert.equal(readIssue(iExplicitDeferOnDoing.id).status, 'doing');
      assert.equal(readIssue(iExplicitDeferOnDoing.id).defer_until, future2);

      // C. delegate --issue via actor.upsert (todo with permanent defer_until = -1) auto-clears defer_until
      const iDelegateActor = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Delegated via actor.upsert', assigneeId: 'agent1', deferUntil: -1 },
      });
      assert.equal(readIssue(iDelegateActor.id).defer_until, -1);
      await client.request({
        op: 'actor.upsert',
        callerActorId: 'agent1',
        actor: {
          id: 'worker-del-1',
          kind: 'worker',
          name: 'worker-del-1',
          parentId: 'agent1',
          status: 'idle',
          issueId: iDelegateActor.id,
        },
      });
      assert.equal(readIssue(iDelegateActor.id).status, 'doing');
      assert.equal(readIssue(iDelegateActor.id).defer_until, null);

      // D. delegate --issue via inbox.post (kind='delegate') on an already-doing deferred issue ALSO clears defer_until
      const iDelegateInbox = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Delegated via inbox.post', assigneeId: 'agent1', status: 'doing', deferUntil: future1 },
      });
      assert.equal(readIssue(iDelegateInbox.id).defer_until, future1);
      await client.request({
        op: 'actor.upsert',
        callerActorId: 'agent1',
        actor: {
          id: 'worker-del-2',
          kind: 'worker',
          name: 'worker-del-2',
          parentId: 'agent1',
          status: 'idle',
        },
      });
      await client.request({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'worker-del-2',
          senderId: 'agent1',
          kind: 'delegate',
          refId: iDelegateInbox.id,
          payload: { goal: `Work on ${iDelegateInbox.id}`, issueId: iDelegateInbox.id },
        },
      });
      assert.equal(readIssue(iDelegateInbox.id).status, 'doing');
      assert.equal(readIssue(iDelegateInbox.id).defer_until, null);

      // E. Owner exposure (`assigneeId='user'`) preserves defer_until unless explicitly provided
      const iHandoffUser = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Handoff to user', assigneeId: 'agent1', deferUntil: future1 },
      });
      await client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: iHandoffUser.id, exposeToOwner: true },
      });
      assert.equal(readIssue(iHandoffUser.id).assignee_id, 'agent1');
      assert.equal(readIssue(iHandoffUser.id).defer_until, future1);

      // Explicit deferUntil in the SAME Owner exposure call is preserved!
      const iHandoffWithExplicitDefer = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Handoff user with explicit defer', assigneeId: 'agent1', deferUntil: future1 },
      });
      await client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: iHandoffWithExplicitDefer.id, exposeToOwner: true, deferUntil: future2 },
      });
      assert.equal(readIssue(iHandoffWithExplicitDefer.id).assignee_id, 'agent1');
      assert.equal(readIssue(iHandoffWithExplicitDefer.id).defer_until, future2);

      // F. needsReply=true preserves defer_until
      const iNeedsReply = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Needs reply auto-handoff', assigneeId: 'agent1', deferUntil: future1 },
      });
      await client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: iNeedsReply.id, body: 'Which option?', needsReply: true },
      });
      assert.equal(readIssue(iNeedsReply.id).assignee_id, 'agent1');
      assert.equal(readIssue(iNeedsReply.id).defer_until, future1);
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 4. wait(agent:<worker>) checks execd bg.active before agent_idle_completed
  // ---------------------------------------------------------------------------
  it('(injectable checker): keeps wait(agent:<worker>) waiting while worker has active bg tasks across turn release, wait.register, and restart, then fires after bg task finishes', async () => {
    const dir = makeTmpDir('leaf-i4133-injectable-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const activeBgWorkers = new Set<string>(['worker-bg']);
    const queriedActors: string[] = [];

    const db1 = openKernelDb(dbPath);
    const server1 = new KernelServer(db1, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      hasActiveBackgroundTasks: async (actorId) => {
        queriedActors.push(actorId);
        return activeBgWorkers.has(actorId);
      },
    });
    await server1.start();
    const client1 = new KernelClient(sockPath);
    await client1.connect();

    try {
      await client1.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await client1.request({
        op: 'actor.upsert',
        actor: { id: 'worker-bg', kind: 'worker', name: 'Worker BG', parentId: 'agent1', status: 'idle' },
      });

      // Worker runs turn 1, promotes a command to bg in execd, commits idle and releases turn
      const acq1 = await client1.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'worker-bg',
        turnId: 'turn-bg-1',
      });
      assert.equal(acq1.ok, true);

      // Parent registers wait(agent:worker-bg) while worker is running
      const reg1 = await client1.request<{ id: string; status: string }>({
        op: 'wait.register',
        callerActorId: 'agent1',
        wait: { actorId: 'agent1', waitKind: 'agent', targetId: 'worker-bg', nextHint: 'verify build' },
      });
      assert.equal(reg1.status, 'waiting');

      await client1.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-bg',
          turnId: 'turn-bg-1',
          leaseEpoch: acq1.leaseEpoch!,
          actorStatus: 'idle',
          messages: [{ id: 'm-bg-1', role: 'assistant', kind: 'say', summary: 'Waiting for background build.' }],
        },
      });
      await client1.request({
        op: 'turn.release',
        actorId: 'worker-bg',
        turnId: 'turn-bg-1',
        leaseEpoch: acq1.leaseEpoch!,
      });

      // Give async check time to run
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(queriedActors.includes('worker-bg'), 'expected bg.active checker to be queried on turn release');

      const waitAfterTurn1 = db1.raw
        .prepare(`SELECT status FROM actor_waits WHERE id = ?`)
        .get(reg1.id) as { status: string };
      assert.equal(waitAfterTurn1.status, 'waiting', 'wait must stay waiting while worker has live bg task');

      const satisfiedBefore = Number(
        (
          db1.raw
            .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied'`)
            .get() as { c: number }
        ).c,
      );
      assert.equal(satisfiedBefore, 0);

      // Re-registering wait(agent:worker-bg) while worker is already idle with active bg task must ALSO stay waiting
      const reg2 = await client1.request<{ id: string; status: string }>({
        op: 'wait.register',
        callerActorId: 'agent1',
        wait: { actorId: 'agent1', waitKind: 'agent', targetId: 'worker-bg', nextHint: 'verify build' },
      });
      assert.equal(reg2.id, reg1.id);
      assert.equal(reg2.status, 'waiting', 'wait.register must not immediately fire agent_idle_completed while bg task is active');

      // Restart kernel while bg task is STILL active -> hydrateWaits must NOT fire agent_idle_completed_on_restart
      await client1.close();
      await server1.close();
      db1.close();

      const db2 = openKernelDb(dbPath);
      const server2 = new KernelServer(db2, {
        socketPath: sockPath,
        groupCommitMs: 1,
        idleSweepIntervalMs: 0,
        hasActiveBackgroundTasks: async (actorId) => activeBgWorkers.has(actorId),
      });
      await server2.start();
      const client2 = new KernelClient(sockPath);
      await client2.connect();

      try {
        await new Promise((r) => setTimeout(r, 80));
        const waitAfterRestart = db2.raw
          .prepare(`SELECT status FROM actor_waits WHERE id = ?`)
          .get(reg1.id) as { status: string };
        assert.equal(
          waitAfterRestart.status,
          'waiting',
          'hydrateWaits must keep wait waiting on restart while bg task is still active',
        );

        // Now bg task exits -> worker runs turn 2 and finishes with activeBgWorkers empty
        activeBgWorkers.delete('worker-bg');
        const acq2 = await client2.request<{ ok: boolean; leaseEpoch?: number }>({
          op: 'turn.acquire',
          actorId: 'worker-bg',
          turnId: 'turn-bg-2',
        });
        assert.equal(acq2.ok, true);
        await client2.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'worker-bg',
            turnId: 'turn-bg-2',
            leaseEpoch: acq2.leaseEpoch!,
            actorStatus: 'idle',
            messages: [{ id: 'm-bg-2', role: 'assistant', kind: 'say', summary: 'Build finished.' }],
          },
        });
        await client2.request({
          op: 'turn.release',
          actorId: 'worker-bg',
          turnId: 'turn-bg-2',
          leaseEpoch: acq2.leaseEpoch!,
        });

        await waitForCondition(() => {
          const row = db2.raw
            .prepare(`SELECT status FROM actor_waits WHERE id = ?`)
            .get(reg1.id) as { status: string };
          return row.status === 'fired';
        });

        const satisfiedRow = db2.raw
          .prepare(
            `SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' ORDER BY seq DESC LIMIT 1`,
          )
          .get() as { payload: string } | undefined;
        assert.ok(satisfiedRow?.payload);
        const payload = JSON.parse(satisfiedRow!.payload) as { trigger?: string; targetId?: string };
        assert.equal(payload.trigger, 'agent_idle_completed');
        assert.equal(payload.targetId, 'worker-bg');
      } finally {
        await client2.close();
        await server2.close();
        db2.close();
      }
    } finally {
      try {
        await client1.close();
      } catch {
        // already closed
      }
      try {
        await server1.close();
      } catch {
        // already closed
      }
      try {
        db1.close();
      } catch {
        // already closed
      }
    }
  });

  it('(mock UDS execd server): queries bg.active over UDS with auth token and bounded timeout, suppresses while active, fires when clear or timed out', async () => {
    const dir = makeTmpDir('leaf-i4133-uds-mock-');
    const execdSock = path.join(dir, 'execd.sock');
    const kernelSock = path.join(dir, 'kernel.sock');
    const expectedToken = 'secret-execd-token';

    let mockMode: 'active' | 'empty' | 'hang' = 'active';
    const seenRequests: Array<{ method?: string; token?: string; params?: Record<string, unknown> }> = [];
    const openSockets = new Set<net.Socket>();

    const mockExecd = net.createServer((socket) => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
      socket.setEncoding('utf8');
      let buf = '';
      socket.on('data', (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
          if (!line) continue;
          const req = JSON.parse(line) as {
            id: string;
            method?: string;
            token?: string;
            params?: Record<string, unknown>;
          };
          seenRequests.push({ method: req.method, token: req.token, params: req.params });
          if (mockMode === 'hang') {
            // Deliberately do not respond to test bounded timeout fail-open
            continue;
          }
          if (req.token !== expectedToken) {
            socket.write(`${JSON.stringify({ id: req.id, ok: false, error: { code: 'UNAUTHORIZED', message: 'bad token' } })}\n`);
            continue;
          }
          const actorId = typeof req.params?.actorId === 'string' ? req.params.actorId : '';
          const hasActive = mockMode === 'active' && actorId === 'worker-uds';
          socket.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                activeCount: hasActive ? 1 : 0,
                hasActive,
                activeByActor: hasActive ? { [actorId]: 1 } : {},
                tasks: hasActive ? [{ taskId: 'bg_test_1', actorId }] : [],
              },
            })}\n`,
          );
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      mockExecd.once('error', reject);
      mockExecd.listen(execdSock, () => resolve());
    });

    const db = openKernelDb(path.join(dir, 'state.db'));
    const server = new KernelServer(db, {
      socketPath: kernelSock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      execdSockPath: execdSock,
      execdAuthToken: expectedToken,
      execdBgActiveTimeoutMs: 120,
    });
    await server.start();
    const client = new KernelClient(kernelSock);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-uds', kind: 'worker', name: 'Worker UDS', parentId: 'agent1', status: 'idle' },
      });

      // Turn 1: worker finishes while execd mock reports hasActive=true
      const acq1 = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'worker-uds',
        turnId: 'turn-uds-1',
      });
      const wait1 = await client.request<{ id: string; status: string }>({
        op: 'wait.register',
        callerActorId: 'agent1',
        wait: { actorId: 'agent1', waitKind: 'agent', targetId: 'worker-uds' },
      });
      assert.equal(wait1.status, 'waiting');

      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-uds',
          turnId: 'turn-uds-1',
          leaseEpoch: acq1.leaseEpoch!,
          actorStatus: 'idle',
          messages: [{ id: 'm-uds-1', role: 'assistant', kind: 'say', summary: 'Started bg job.' }],
        },
      });
      await client.request({
        op: 'turn.release',
        actorId: 'worker-uds',
        turnId: 'turn-uds-1',
        leaseEpoch: acq1.leaseEpoch!,
      });

      await waitForCondition(() => seenRequests.length >= 1);
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(seenRequests[0]!.method, 'bg.active');
      assert.equal(seenRequests[0]!.token, expectedToken);
      assert.deepEqual(seenRequests[0]!.params, { actorId: 'worker-uds' });

      const statusActive = db.raw
        .prepare(`SELECT status FROM actor_waits WHERE id = ?`)
        .get(wait1.id) as { status: string };
      assert.equal(statusActive.status, 'waiting', 'UDS bg.active=true must prevent premature agent_idle_completed');

      // Switch mock to empty -> Turn 2 finishes -> wait fires!
      mockMode = 'empty';
      const acq2 = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'worker-uds',
        turnId: 'turn-uds-2',
      });
      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-uds',
          turnId: 'turn-uds-2',
          leaseEpoch: acq2.leaseEpoch!,
          actorStatus: 'idle',
          messages: [{ id: 'm-uds-2', role: 'assistant', kind: 'say', summary: 'Done.' }],
        },
      });
      await client.request({
        op: 'turn.release',
        actorId: 'worker-uds',
        turnId: 'turn-uds-2',
        leaseEpoch: acq2.leaseEpoch!,
      });

      await waitForCondition(() => {
        const row = db.raw
          .prepare(`SELECT status FROM actor_waits WHERE id = ?`)
          .get(wait1.id) as { status: string };
        return row.status === 'fired';
      });

      // Bounded timeout fail-open test: when execd hangs beyond 120ms, wait.register still completes promptly
      mockMode = 'hang';
      const tStart = Date.now();
      const waitHang = await client.request<{ id: string; status: string }>({
        op: 'wait.register',
        callerActorId: 'agent1',
        wait: { actorId: 'agent1', waitKind: 'agent', targetId: 'worker-uds' },
      });
      const elapsedMs = Date.now() - tStart;
      assert.equal(waitHang.status, 'fired', 'hanging execd must fail-open within bounded timeout');
      assert.ok(elapsedMs < 1_500, `expected bounded timeout fail-open, took ${elapsedMs}ms`);
    } finally {
      await client.close();
      await server.close();
      db.close();
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve) => mockExecd.close(() => resolve()));
    }
  });
});
