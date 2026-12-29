// Domain contract suite: core model (owner_requests, atomic idempotent issue.close, left-rail
// Pending/Recent semantics, turn.acquire crash recovery & compact STOP isolation, non-destructive
// 4-state upgrades, and scheduled delivery regressions).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { queryIssueDetail, queryIssueOwnerRequests, queryOwnerLeftRail } from '../../store/src/index.ts';
import {
  type ActorRecord,
  KernelClient,
  type KernelDb,
  normalizeIssueId,
  openKernelDb,
  RetentionGc,
  SCHEMA_VERSION,
  startKernel,
} from '../src/index.ts';
import { SCHEMA_DDL } from '../src/store/schema.ts';
import { makeTmpDir, sleep, startTestKernel, type TestKernelHandle } from './helpers.ts';

async function bootCoreModel(prefix: string, extraServerOpts: Record<string, unknown> = {}): Promise<TestKernelHandle> {
  const h = await startTestKernel({
    prefix,
    serverOptions: { groupCommitMs: 2, ...extraServerOpts },
  });
  await h.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test' } });
  await h.client.request({ op: 'actor.upsert', actor: { id: 'w-b', kind: 'worker', name: 'Worker B', status: 'idle', parentId: 'agent1' } });
  return h;
}

const aiSay = (client: KernelClient, issueId: string, text: string, extra: Record<string, unknown> = {}, caller = 'agent1') =>
  client.request<{ inboxSeq: number; syncSeq: number }>({
    op: 'inbox.post',
    callerActorId: caller,
    message: { targetActorId: 'user', senderId: caller, kind: 'issue_say', refId: issueId, payload: { issueId, text }, ...extra },
  });

const ownerSay = (client: KernelClient, issueId: string, text: string, extra: Record<string, unknown> = {}) =>
  client.request<{ inboxSeq: number }>({
    op: 'inbox.post',
    message: { targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: issueId, payload: { issueId, text }, ...extra },
  });

const mkIssue = (client: KernelClient, title: string, extra: Record<string, unknown> = {}) =>
  client.request<{ id: string; num: number; seq: number }>({
    op: 'issue.create',
    issue: { title, assigneeId: 'agent1', createdBy: 'agent1', priority: 2, ...extra },
  });

const railItem = (db: KernelDb, id: string) => {
  const r = queryOwnerLeftRail(db.raw);
  return [...r.pending, ...r.recent].find((x) => x.id === id);
};

function seedLegacyIssueSchema(dbPath: string): DatabaseSync {
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA user_version = 5;
    CREATE TABLE actors (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('root', 'project', 'worker', 'command')),
      name TEXT NOT NULL, parent_id TEXT, project_id TEXT, status TEXT NOT NULL DEFAULT 'idle',
      model TEXT, work_dir TEXT, budget_cents INTEGER NOT NULL DEFAULT -1, spent_cents INTEGER NOT NULL DEFAULT 0,
      description TEXT, status_line TEXT, worker_model TEXT, read_only INTEGER NOT NULL DEFAULT 0,
      issue_id TEXT, hold_reason TEXT, context_generation INTEGER NOT NULL DEFAULT 0,
      workspace_json TEXT, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE issues (
      id TEXT PRIMARY KEY, num INTEGER NOT NULL UNIQUE, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('todo', 'doing', 'review', 'done', 'cancelled')),
      priority INTEGER NOT NULL DEFAULT 2, project_id TEXT, assignee_id TEXT, parent_id TEXT,
      created_by TEXT NOT NULL DEFAULT 'root', participants TEXT NOT NULL DEFAULT '[]',
      need_approval INTEGER NOT NULL DEFAULT 0 CHECK(need_approval IN (0, 1)), defer_until INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, meta TEXT NOT NULL DEFAULT '{}',
      owner_signal TEXT, notify_at INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE owner_issue_state (
      issue_id TEXT PRIMARY KEY, last_read_seq INTEGER NOT NULL DEFAULT 0, last_read_at INTEGER NOT NULL DEFAULT 0,
      manual_unread INTEGER NOT NULL DEFAULT 0 CHECK(manual_unread IN (0, 1)),
      tab_seen_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, target_actor_id TEXT NOT NULL, sender_id TEXT NOT NULL,
      kind TEXT NOT NULL, ref_id TEXT, payload TEXT NOT NULL DEFAULT '{}', read_urgency TEXT NOT NULL DEFAULT 'normal',
      deliver_at INTEGER NOT NULL, dedup_key TEXT, drained_at INTEGER, console_seen_at INTEGER, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE kernel_meta (key TEXT PRIMARY KEY, val TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT;
  `);
  return legacy;
}

describe('core model: owner_requests, atomic issue.close, turn drain recovery, and 4-state upgrades', () => {
  it('enforces orthogonal replyTo + needsReply + explicit RequestResolved + approval boundary + defer Pending', async () => {
    const h = await bootCoreModel('leaf-core-req-');
    try {
      const issue = await mkIssue(h.client, 'DB migration plan', { priority: 1 });
      const beforeRow = h.db.raw.prepare(`SELECT owner_exposed_at FROM issues WHERE id = ?`).get(issue.id) as { owner_exposed_at: number | null };
      assert.equal(beforeRow.owner_exposed_at, null);

      const q1Post = await aiSay(h.client, issue.id, 'Q1: Keep legacy endpoint for 2 weeks?', { needsReply: true });
      const afterQ1 = h.db.raw.prepare(`SELECT owner_exposed_at FROM issues WHERE id = ?`).get(issue.id) as { owner_exposed_at: number | null };
      assert.ok(afterQ1.owner_exposed_at && afterQ1.owner_exposed_at > 0);

      await h.client.request({ op: 'issue.owner_state', state: { issueId: issue.id, lastReadSeq: q1Post.inboxSeq } });
      let rail = queryOwnerLeftRail(h.db.raw);
      assert.equal(rail.pending.length, 1, 'Reading must NEVER remove issue from Pending');
      assert.equal(rail.pending[0]!.id, issue.id);
      assert.equal(rail.pending[0]!.openRequestCount, 1);
      assert.equal(rail.pending[0]!.openRequests[0]!.requestRef, 'Q1');
      assert.equal(rail.pending[0]!.attentionKind, 'needs_reply');
      assert.equal(rail.pending[0]!.isUnread, false);

      await h.client.request({ op: 'issue.update', issue: { id: issue.id, deferUntil: Date.now() + 86_400_000 } });
      rail = queryOwnerLeftRail(h.db.raw);
      assert.equal(rail.pending.length, 1, 'deferred issue with open request MUST stay in Pending');
      assert.ok(rail.pending[0]!.deferUntil && rail.pending[0]!.deferUntil > 0);

      const ownerReply = await ownerSay(h.client, issue.id, '不同意，不要保留旧接口', { replyTo: `inbox:${q1Post.inboxSeq}` });
      const q1AfterReply = h.db.raw
        .prepare(`SELECT resolved_at, resolved_reason, resolved_by, resolved_source_seq FROM owner_requests WHERE inbox_seq = ?`)
        .get(q1Post.inboxSeq) as { resolved_at: number | null; resolved_reason: string | null; resolved_by: string | null; resolved_source_seq: number | null };
      assert.ok(q1AfterReply.resolved_at && q1AfterReply.resolved_at > 0);
      assert.equal(q1AfterReply.resolved_reason, 'answered');
      assert.equal(q1AfterReply.resolved_by, 'user');
      assert.equal(q1AfterReply.resolved_source_seq, ownerReply.inboxSeq);
      rail = queryOwnerLeftRail(h.db.raw);
      assert.equal(rail.pending.length, 0);
      assert.equal(rail.recent.length, 1);

      const q2Post = await aiSay(h.client, issue.id, 'Q2: Which region for replica?', { needsReply: true });
      const q3Post = await aiSay(h.client, issue.id, 'Q3: Enable dark launch flag?', { needsReply: true });
      await ownerSay(h.client, issue.id, 'Use ap-southeast-1', {
        resolveRequests: [{ issueId: issue.id, requestRef: 'Q2', reason: 'answered' }],
      });
      const openReqsAfterQ2 = await h.client.request<Array<{ inboxSeq: number; requestRef: string }>>({
        op: 'issue.request.list', issueId: issue.id, openOnly: true,
      });
      assert.equal(openReqsAfterQ2.length, 1);
      assert.equal(openReqsAfterQ2[0]!.inboxSeq, q3Post.inboxSeq);
      assert.equal(openReqsAfterQ2[0]!.requestRef, 'Q3');
      assert.notEqual(openReqsAfterQ2[0]!.inboxSeq, q2Post.inboxSeq);

      await assert.rejects(
        () => h.client.request({ op: 'issue.request.resolve', callerActorId: 'agent1', resolve: { issueId: issue.id, requestRef: 'Q3', reason: 'answered' } }),
        /PERMISSION_DENIED/,
      );
      const obsRes = await h.client.request<{ resolved: Array<{ requestRef: string; resolvedReason: string; resolvedBy: string }> }>({
        op: 'issue.request.resolve', callerActorId: 'agent1', resolve: { issueId: issue.id, requestRef: 'Q3', reason: 'obsolete' },
      });
      assert.equal(obsRes.resolved[0]!.requestRef, 'Q3');
      assert.equal(obsRes.resolved[0]!.resolvedReason, 'obsolete');
      assert.equal(obsRes.resolved[0]!.resolvedBy, 'agent1');

      await aiSay(h.client, issue.id, 'Q4: Confirm cutover window?', { needsReply: true });
      const issueInboxBeforeMainChat = (h.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE ref_id = ?`).get(issue.id) as { c: number }).c;
      const mainChatPost = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1', senderId: 'user', kind: 'user_message', refId: null,
          resolveRequests: [{ issueId: issue.id, requestRef: 'Q4', reason: 'answered' }],
          payload: { text: 'Cutover Sunday 02:00 UTC' },
        },
      });
      assert.equal(
        (h.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE ref_id = ?`).get(issue.id) as { c: number }).c,
        issueInboxBeforeMainChat,
        'cross-chat resolution MUST NOT duplicate message into issue inbox',
      );
      const q4Row = h.db.raw
        .prepare(`SELECT resolved_reason, resolved_source_seq FROM owner_requests WHERE issue_id = ? AND request_num = 4`)
        .get(issue.id) as { resolved_reason: string; resolved_source_seq: number };
      assert.equal(q4Row.resolved_reason, 'answered');
      assert.equal(q4Row.resolved_source_seq, mainChatPost.inboxSeq);

      await aiSay(h.client, issue.id, 'Q5: Need extra check?', { needsReply: true });
      const closeRes = await h.client.request<{ id: string; closeEventId: number; closeInboxSeq: number; resolvedRequestCount: number }>({
        op: 'issue.close',
        close: { issueId: issue.id, status: 'done', summary: 'Migration completed with 42 green tests', idempotencyKey: 'close-key-1' },
      });
      assert.equal(closeRes.resolvedRequestCount, 1);
      assert.ok(closeRes.closeEventId > 0);
      assert.ok(closeRes.closeInboxSeq > 0);

      await h.client.request({ op: 'issue.update', issue: { id: issue.id, status: 'doing', assigneeId: 'agent1' } });
      assert.equal((await h.client.request<unknown[]>({ op: 'issue.request.list', issueId: issue.id, openOnly: true })).length, 0);
      assert.equal(
        (h.db.raw.prepare(`SELECT resolved_reason FROM owner_requests WHERE issue_id = ? AND request_num = 5`).get(issue.id) as { resolved_reason: string }).resolved_reason,
        'issue_closed',
      );
    } finally {
      await h.cleanup();
    }
  });

  it('auto-resolution intersects the exact snapshot with delivered requests on this issue', async () => {
    const h = await bootCoreModel('leaf-core-seen-');
    try {
      const { id } = await mkIssue(h.client, 'Rollout');
      const other = await mkIssue(h.client, 'Other');
      const foreign = await aiSay(h.client, other.id, 'Unrelated?', { needsReply: true });
      const skipped = await aiSay(h.client, id, 'Not in snapshot?', { needsReply: true });
      const seen = await aiSay(h.client, id, 'Seen?', { needsReply: true });
      const future = await aiSay(h.client, id, 'Later?', { needsReply: true, deliverAt: Date.now() + 120_000 });
      const seenRequestSeqs = [foreign.inboxSeq, seen.inboxSeq, seen.inboxSeq, future.inboxSeq];
      await assert.rejects(ownerSay(h.client, id, 'Invalid', { seenRequestSeqs: null }), /seenRequestSeqs/);
      await assert.rejects(ownerSay(h.client, id, 'Ambiguous', {
        seenRequestSeqs, resolveRequests: [{ requestSeq: skipped.inboxSeq, reason: 'answered' }],
      }), /Cannot combine/);
      const reply = await ownerSay(h.client, id, 'Yes', { seenRequestSeqs });
      await ownerSay(h.client, id, 'Same snapshot', { seenRequestSeqs });
      assert.deepEqual(railItem(h.db, id)?.openRequests.map(r => r.inboxSeq), [skipped.inboxSeq]);
      assert.equal(railItem(h.db, other.id)?.openRequestCount, 1);
      const source = h.db.raw.prepare('SELECT resolved_source_seq FROM owner_requests WHERE inbox_seq = ?');
      assert.equal(source.get(seen.inboxSeq)?.resolved_source_seq, reply.inboxSeq);
      assert.equal(source.get(future.inboxSeq)?.resolved_source_seq, null);
    } finally {
      await h.cleanup();
    }
  });

  it('does not let a quoted excerpt widen the explicit request snapshot', async () => {
    const h = await bootCoreModel('leaf-core-quote-snapshot-');
    try {
      const { id } = await mkIssue(h.client, 'Quoted request targeting');
      const q1 = await aiSay(h.client, id, 'Q1: approve the migration?', { needsReply: true });
      const q2 = await aiSay(h.client, id, 'Q2: approve the rollback plan?', { needsReply: true });
      const q3 = await aiSay(h.client, id, 'Q3: approve the cleanup plan?', { needsReply: true });
      const informational = await aiSay(h.client, id, 'Informational update');
      const reply = await ownerSay(
        h.client,
        id,
        `> [助手](#message-inbox:${q1.inboxSeq})\n> quoted text mentions #message-inbox:${q2.inboxSeq}\n\nApprove Q1`,
        { seenRequestSeqs: [q1.inboxSeq] },
      );
      const rows = h.db.raw.prepare(
        'SELECT inbox_seq, resolved_reason, resolved_source_seq FROM owner_requests WHERE issue_id = ? ORDER BY inbox_seq',
      ).all(id) as Array<{ inbox_seq: number; resolved_reason: string | null; resolved_source_seq: number | null }>;
      const first = rows.find((row) => row.inbox_seq === q1.inboxSeq)!;
      const second = rows.find((row) => row.inbox_seq === q2.inboxSeq)!;
      assert.equal(first.resolved_reason, 'answered');
      assert.equal(first.resolved_source_seq, reply.inboxSeq);
      assert.equal(second.resolved_reason, null, 'nested excerpt references must never resolve another unseen request');
      assert.equal(second.resolved_source_seq, null);

      await ownerSay(
        h.client,
        id,
        `> [助手](#message-inbox:${informational.inboxSeq})\n> informational excerpt\n\nApprove Q2`,
        { seenRequestSeqs: [q2.inboxSeq] },
      );
      const remaining = h.db.raw.prepare(
        'SELECT inbox_seq, resolved_reason FROM owner_requests WHERE issue_id = ? ORDER BY inbox_seq',
      ).all(id) as Array<{ inbox_seq: number; resolved_reason: string | null }>;
      assert.equal(remaining.find((row) => row.inbox_seq === q2.inboxSeq)?.resolved_reason, 'answered');
      assert.equal(remaining.find((row) => row.inbox_seq === q3.inboxSeq)?.resolved_reason, null);
    } finally {
      await h.cleanup();
    }
  });

  it('keeps a raw quote from resolving an undelivered request', async () => {
    const h = await bootCoreModel('leaf-core-quote-ceiling-');
    try {
      const { id } = await mkIssue(h.client, 'Delivered quote ceiling');
      const delivered = await aiSay(h.client, id, 'Delivered question?', { needsReply: true });
      const unsent = await aiSay(h.client, id, 'Unsent question?', { needsReply: true });
      h.db.raw.prepare('UPDATE inbox SET drained_at = ? WHERE seq = ?').run(Date.now(), delivered.inboxSeq);

      await ownerSay(
        h.client,
        id,
        `> [助手](#message-inbox:${unsent.inboxSeq})\n> unsent question\n\nAnswer the quoted question`,
      );
      const rows = h.db.raw.prepare(
        'SELECT inbox_seq, resolved_reason FROM owner_requests WHERE issue_id = ? ORDER BY inbox_seq',
      ).all(id) as Array<{ inbox_seq: number; resolved_reason: string | null }>;
      assert.equal(rows.find((row) => row.inbox_seq === delivered.inboxSeq)?.resolved_reason, null);
      assert.equal(rows.find((row) => row.inbox_seq === unsent.inboxSeq)?.resolved_reason, null);
    } finally {
      await h.cleanup();
    }
  });

  it('guarantees atomic idempotent issue.close, reopen+reclose history, empty summary, rollback safety, and internal sub-issue isolation', async () => {
    const h = await bootCoreModel('leaf-core-close-');
    try {
      const exposed = await mkIssue(h.client, 'Owner visible task', { createdBy: 'user' });

      const c1 = await h.client.request<{ closeEventId: number; closeInboxSeq: number; deduplicated: boolean }>({
        op: 'issue.close',
        close: { issueId: exposed.id, status: 'done', summary: 'First close conclusion', idempotencyKey: 'idem-close-001' },
      });
      assert.equal(c1.deduplicated, false);

      const c1Retry = await h.client.request<{ closeEventId: number; closeInboxSeq: number; deduplicated: boolean }>({
        op: 'issue.close',
        close: { issueId: exposed.id, status: 'done', summary: 'First close conclusion', idempotencyKey: 'idem-close-001' },
      });
      assert.equal(c1Retry.deduplicated, true);
      assert.equal(c1Retry.closeEventId, c1.closeEventId);
      assert.equal(c1Retry.closeInboxSeq, c1.closeInboxSeq);

      const c1Dup = await h.client.request<{ closeEventId: number; deduplicated: boolean }>({
        op: 'issue.close',
        close: { issueId: exposed.id, status: 'done', summary: 'Duplicate retry' },
      });
      assert.equal(c1Dup.deduplicated, true);
      assert.equal(c1Dup.closeEventId, c1.closeEventId);
      assert.equal(h.db.raw.prepare(`SELECT id, summary FROM issue_close_events WHERE issue_id = ?`).all(exposed.id).length, 1);

      const rawMetaRow = h.db.raw.prepare(`SELECT meta FROM issues WHERE id = ?`).get(exposed.id) as { meta: string };
      assert.equal(JSON.parse(rawMetaRow.meta).result, undefined);
      assert.equal((await h.client.request<{ result: string | null }>({ op: 'issue.get', issueId: exposed.id })).result, 'First close conclusion');

      await h.client.request({ op: 'issue.update', issue: { id: exposed.id, status: 'doing', assigneeId: 'agent1' } });
      const c2 = await h.client.request<{ closeEventId: number; deduplicated: boolean }>({
        op: 'issue.close', close: { issueId: exposed.id, status: 'cancelled' },
      });
      assert.equal(c2.deduplicated, false);
      assert.notEqual(c2.closeEventId, c1.closeEventId);
      const eventsHistory = h.db.raw
        .prepare(`SELECT id, status, summary FROM issue_close_events WHERE issue_id = ? ORDER BY id ASC`)
        .all(exposed.id) as Array<{ id: number; status: string; summary: string }>;
      assert.equal(eventsHistory.length, 2);
      assert.equal(eventsHistory[0]!.summary, 'First close conclusion');
      assert.equal(eventsHistory[1]!.status, 'cancelled');
      assert.equal(eventsHistory[1]!.summary, '');

      const rollbackIssue = await mkIssue(h.client, 'Rollback check', { createdBy: 'user' });
      h.db.raw.exec(`
        CREATE TRIGGER trg_test_fail_close BEFORE INSERT ON issue_close_events
        WHEN new.issue_id = '${rollbackIssue.id}'
        BEGIN SELECT RAISE(ABORT, 'simulated close tx failure'); END;
      `);
      await assert.rejects(
        () => h.client.request({ op: 'issue.close', close: { issueId: rollbackIssue.id, status: 'done', summary: 'Should rollback' } }),
        /simulated close tx failure/,
      );
      h.db.raw.exec(`DROP TRIGGER trg_test_fail_close;`);
      assert.equal((h.db.raw.prepare(`SELECT status FROM issues WHERE id = ?`).get(rollbackIssue.id) as { status: string }).status, 'todo');
      assert.equal((h.db.raw.prepare(`SELECT COUNT(*) AS c FROM issue_close_events WHERE issue_id = ?`).get(rollbackIssue.id) as { c: number }).c, 0);

      const internalSub = await mkIssue(h.client, 'Internal AI refactor step', { parentId: exposed.id });
      await h.client.request({ op: 'issue.close', close: { issueId: internalSub.id, status: 'done', summary: 'Internal refactor done' } });
      const subRow = h.db.raw.prepare(`SELECT owner_exposed_at, status FROM issues WHERE id = ?`).get(internalSub.id) as { owner_exposed_at: number | null; status: string };
      assert.equal(subRow.status, 'done');
      assert.equal(subRow.owner_exposed_at, null);
      assert.equal(h.db.raw.prepare(`SELECT 1 FROM inbox WHERE ref_id = ? AND kind = 'issue.closed'`).get(internalSub.id), undefined);

      const rail = queryOwnerLeftRail(h.db.raw);
      assert.equal(rail.recent.some((i) => i.id === internalSub.id), false);
      assert.equal(rail.pending.some((i) => i.id === internalSub.id), false);
      assert.equal(rail.pending.some((i) => i.id === exposed.id), false);

      const exposedRecent = rail.recent.find((i) => i.id === exposed.id);
      assert.ok(exposedRecent);
      assert.equal(exposedRecent.section, 'recent');
      assert.equal(exposedRecent.attentionKind, null);
      assert.equal(exposedRecent.isUnread, false);
      assert.equal(exposedRecent.latestVisibleSeq, 0);
      const exposedCloseInbox = h.db.raw
        .prepare(`SELECT seq, created_at FROM inbox WHERE ref_id = ? AND kind = 'issue.closed' ORDER BY seq DESC LIMIT 1`)
        .get(exposed.id) as { seq: number; created_at: number } | undefined;
      assert.ok(exposedCloseInbox && exposedCloseInbox.seq > 0);
      assert.ok(exposedRecent.lastActivityAt >= exposedCloseInbox.created_at);
      assert.equal(exposedRecent.latestClose?.id, c2.closeEventId);
      assert.equal(exposedRecent.latestClose?.status, 'cancelled');

      await h.client.request({ op: 'issue.owner_state', state: { issueId: exposed.id, lastReadSeq: exposedCloseInbox.seq } });
      const railAfterRead = queryOwnerLeftRail(h.db.raw);
      assert.equal(railAfterRead.pending.some((i) => i.id === exposed.id), false);
      assert.equal(railAfterRead.recent.some((i) => i.id === exposed.id), true);
    } finally {
      await h.cleanup();
    }
  });

  it('keeps drained_at NULL on turn.acquire crash and preserves concurrent STOP during compact', async () => {
    const h = await bootCoreModel('leaf-core-drain-');
    try {
      const msg1 = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user_message', payload: { text: 'Critical task' } },
      });
      const acq1 = await h.client.request<{ ok: boolean; leaseEpoch: number; claimedInboxSeqs: number[] }>({
        op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-crash-1',
      });
      assert.equal(acq1.ok, true);
      assert.deepEqual(acq1.claimedInboxSeqs, [msg1.inboxSeq]);
      assert.equal((h.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(msg1.inboxSeq) as { drained_at: number | null }).drained_at, null);

      await h.client.request({
        op: 'turn.release', actorId: 'agent1', turnId: 'turn-crash-1', leaseEpoch: acq1.leaseEpoch,
        outcome: 'interrupted', failureReason: 'crash_before_model_call',
      });
      const acq2 = await h.client.request<{ ok: boolean; leaseEpoch: number; claimedInboxSeqs: number[] }>({
        op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-recover-2',
      });
      assert.equal(acq2.ok, true);
      assert.deepEqual(acq2.claimedInboxSeqs, [msg1.inboxSeq]);

      await h.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1', turnId: 'turn-recover-2', leaseEpoch: acq2.leaseEpoch, actorStatus: 'idle',
          drainInboxSeqs: [msg1.inboxSeq],
          messages: [
            { id: `inbox:agent1:${msg1.inboxSeq}`, role: 'user', kind: 'input', summary: 'Critical task' },
            { id: 'msg-asst-1', role: 'assistant', kind: 'message', summary: 'Working on it' },
          ],
          viewEntries: [
            { entryId: `inbox:agent1:${msg1.inboxSeq}`, entryKind: 'input', active: true },
            { entryId: 'msg-asst-1', entryKind: 'message', active: true },
          ],
        },
      });
      await h.client.request({ op: 'turn.release', actorId: 'agent1', turnId: 'turn-recover-2', leaseEpoch: acq2.leaseEpoch, outcome: 'released' });
      assert.ok((h.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(msg1.inboxSeq) as { drained_at: number | null }).drained_at !== null);

      const stopMsg = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1', senderId: 'user', kind: 'user_message', readUrgency: 'interrupt',
          payload: { text: 'STOP EVERYTHING IMMEDIATELY — DO NOT DEPLOY' },
        },
      });
      const maxPosBeforeCompact = Number(
        (h.db.raw.prepare(`SELECT COALESCE(MAX(position), 0) AS p FROM view_entries WHERE actor_id = 'agent1' AND active = 1`).get() as { p: number }).p,
      );
      const compactRes = await h.client.request<{ compactNoteId: string; watermarkPos: number }>({
        op: 'compact.commit',
        compact: { actorId: 'agent1', watermarkPos: maxPosBeforeCompact, notes: [{ content: '## Goal & Owner Redlines\n- Handoff up to H' }] },
      });
      assert.equal(compactRes.watermarkPos, maxPosBeforeCompact);
      const compactMetaRow = h.db.raw.prepare(`SELECT meta FROM messages_meta WHERE id = ?`).get(compactRes.compactNoteId) as { meta: string };
      assert.equal(JSON.parse(compactMetaRow.meta).compactWatermarkPos, maxPosBeforeCompact);

      const stopRow = h.db.raw.prepare(`SELECT drained_at, payload FROM inbox WHERE seq = ?`).get(stopMsg.inboxSeq) as { drained_at: number | null; payload: string };
      assert.equal(stopRow.drained_at, null);
      assert.ok(stopRow.payload.includes('STOP EVERYTHING IMMEDIATELY — DO NOT DEPLOY'));

      const acqAfterCompact = await h.client.request<{ ok: boolean; claimedInboxSeqs: number[] }>({
        op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-post-compact-stop',
      });
      assert.equal(acqAfterCompact.ok, true);
      assert.deepEqual(acqAfterCompact.claimedInboxSeqs, [stopMsg.inboxSeq]);
    } finally {
      await h.cleanup();
    }
  });

 it('internal unexposed issue close writes issue_close_events and zero inbox rows', async () => {
    const h = await bootCoreModel('leaf-r1-p11-');
    try {
      const internal = await mkIssue(h.client, 'Internal sub-task');
      const closed = await h.client.request<{ closeEventId: number; closeInboxSeq: number | null }>({
        op: 'issue.close', callerActorId: 'agent1',
        close: { issueId: internal.id, status: 'done', summary: 'internal done' },
      });
      assert.ok(closed.closeEventId > 0);
      assert.equal(closed.closeInboxSeq, null);
      assert.equal(h.db.raw.prepare(`SELECT * FROM inbox WHERE ref_id = ?`).all(internal.id).length, 0);
      const closeRows = h.db.raw.prepare(`SELECT status, summary, closed_by, inbox_seq FROM issue_close_events WHERE issue_id = ?`).all(internal.id) as Array<{
        status: string; summary: string; closed_by: string; inbox_seq: number | null;
      }>;
      assert.equal(closeRows.length, 1);
      assert.equal(closeRows[0]!.status, 'done');
      assert.equal(closeRows[0]!.closed_by, 'agent1');
      assert.equal(closeRows[0]!.inbox_seq, null);
    } finally {
      await h.cleanup();
    }
  });

  it('rejects cross-actor obsolete with PERMISSION_DENIED on both RPC and inline inbox.post', async () => {
    const h = await bootCoreModel('leaf-r1-p12-');
    try {
      const iss = await mkIssue(h.client, 'Cross-actor authz');
      const q = await aiSay(h.client, iss.id, 'agent1 asks: approve?', { needsReply: true }, 'agent1');

      await assert.rejects(
        () => h.client.request({ op: 'issue.request.resolve', callerActorId: 'w-b', resolve: { issueId: iss.id, requestSeq: q.inboxSeq, reason: 'obsolete' } }),
        /PERMISSION_DENIED/,
      );
      await assert.rejects(
        () => h.client.request({
          op: 'inbox.post', callerActorId: 'w-b',
          message: {
            targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: iss.id,
            payload: { issueId: iss.id, text: 'forged inline obsolete' },
            resolveRequests: [{ requestSeq: q.inboxSeq, reason: 'obsolete' }],
          },
        }),
        /PERMISSION_DENIED/,
      );

      assert.equal((h.db.raw.prepare(`SELECT resolved_at FROM owner_requests WHERE inbox_seq = ?`).get(q.inboxSeq) as { resolved_at: number | null }).resolved_at, null);

      await h.client.request({ op: 'issue.request.resolve', callerActorId: 'agent1', resolve: { issueId: iss.id, requestSeq: q.inboxSeq, reason: 'obsolete' } });
      const resolved = h.db.raw.prepare(`SELECT resolved_reason, resolved_by FROM owner_requests WHERE inbox_seq = ?`).get(q.inboxSeq) as { resolved_reason: string; resolved_by: string };
      assert.equal(resolved.resolved_reason, 'obsolete');
      assert.equal(resolved.resolved_by, 'agent1');
    } finally {
      await h.cleanup();
    }
  });

  it('overrides untrusted resolvedBy/closedBy with authenticated callerActorId (never spoofs user)', async () => {
    const h = await bootCoreModel('leaf-r1-p13-');
    try {
      const iss = await mkIssue(h.client, 'Spoof check', { exposeToOwner: true });
      const q = await aiSay(h.client, iss.id, 'Q?', { needsReply: true });
      await h.client.request({
        op: 'issue.request.resolve', callerActorId: 'agent1',
        resolve: { issueId: iss.id, requestSeq: q.inboxSeq, reason: 'obsolete', resolvedBy: 'user' },
      });
      assert.equal((h.db.raw.prepare(`SELECT resolved_by FROM owner_requests WHERE inbox_seq = ?`).get(q.inboxSeq) as { resolved_by: string }).resolved_by, 'agent1');

      await h.client.request({
        op: 'issue.close', callerActorId: 'agent1',
        close: { issueId: iss.id, status: 'done', summary: 'x', closedBy: 'user' },
      });
      assert.equal((h.db.raw.prepare(`SELECT closed_by FROM issue_close_events WHERE issue_id = ?`).get(iss.id) as { closed_by: string }).closed_by, 'agent1');
      assert.equal((h.db.raw.prepare(`SELECT sender_id FROM inbox WHERE kind = 'issue.closed' AND ref_id = ?`).get(iss.id) as { sender_id: string }).sender_id, 'agent1');
      const closeSync = h.db.raw.prepare(`SELECT payload FROM sync_actions WHERE entity_type = 'issue' AND entity_id = ? ORDER BY seq DESC LIMIT 1`).get(iss.id) as { payload: string };
      assert.equal((JSON.parse(closeSync.payload) as { by?: string }).by, 'agent1');

      await h.client.request({
        op: 'issue.update', callerActorId: 'agent1',
        issue: { id: iss.id, status: 'todo', updatedBy: 'user' },
      });
      const reopenSync = h.db.raw.prepare(`SELECT payload FROM sync_actions WHERE entity_type = 'issue' AND entity_id = ? ORDER BY seq DESC LIMIT 1`).get(iss.id) as { payload: string };
      const reopenPayload = JSON.parse(reopenSync.payload) as { by?: string; action?: string };
      assert.equal(reopenPayload.by, 'agent1', 'authenticated actor caller must never spoof updatedBy=user');
      assert.equal(reopenPayload.action, 'reopen');
    } finally {
      await h.cleanup();
    }
  });

  it('preserves concurrent unread AI messages on Owner reply and keeps Owner self-close in Recent', async () => {
    const h = await bootCoreModel('leaf-r1-p14-');
    try {
      const issD = await mkIssue(h.client, 'D', { exposeToOwner: true });
      const m1 = await aiSay(h.client, issD.id, 'progress 1', { ownerSignal: 'notify' });
      await h.client.request({ op: 'issue.owner_state', state: { issueId: issD.id, lastReadSeq: m1.inboxSeq, lastReadAt: Date.now() } });
      const m2 = await aiSay(h.client, issD.id, 'IMPORTANT progress 2 (unseen)', { ownerSignal: 'notify' });
      const ownerMsg = await ownerSay(h.client, issD.id, 'ok continue (typed while looking at m1)');
      assert.ok((h.db.raw.prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`).get(ownerMsg.inboxSeq) as { console_seen_at: number | null }).console_seen_at !== null);
      assert.equal((h.db.raw.prepare(`SELECT last_read_seq FROM owner_issue_state WHERE issue_id = ?`).get(issD.id) as { last_read_seq: number }).last_read_seq, m1.inboxSeq);
      assert.equal((h.db.raw.prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`).get(m2.inboxSeq) as { console_seen_at: number | null }).console_seen_at, null);
      assert.ok(queryOwnerLeftRail(h.db.raw).pending.some((i) => i.id === issD.id && i.isUnread));

      await ownerSay(h.client, issD.id, 'saw m2 too', { seenSeq: m2.inboxSeq });
      assert.equal((h.db.raw.prepare(`SELECT last_read_seq FROM owner_issue_state WHERE issue_id = ?`).get(issD.id) as { last_read_seq: number }).last_read_seq, m2.inboxSeq);
      assert.ok(queryOwnerLeftRail(h.db.raw).recent.some((i) => i.id === issD.id && !i.isUnread));

      const issE = await mkIssue(h.client, 'E', { exposeToOwner: true });
      const em1 = await aiSay(h.client, issE.id, 'done, please close', { ownerSignal: 'notify' });
      await h.client.request({ op: 'issue.owner_state', state: { issueId: issE.id, lastReadSeq: em1.inboxSeq, lastReadAt: Date.now() } });
      await h.client.request({
        op: 'issue.update',
        issue: { id: issE.id, status: 'done', ownerSignal: 'quiet', closeSummary: 'closing myself', closedBy: 'user' },
      });
      const itemE = railItem(h.db, issE.id)!;
      assert.equal(itemE.section, 'recent');
      assert.equal(itemE.isUnread, false);
      assert.equal(itemE.attentionKind, null);
    } finally {
      await h.cleanup();
    }
  });

  it('protects Recent ordering from quiet chatter, supersedes dedupKey cleanly, enforces close idempotency, and gates future needsReply', async () => {
    const h = await bootCoreModel('leaf-r1-p2p3-');
    try {
      const a = await mkIssue(h.client, 'F-old', { createdBy: 'user', exposeToOwner: true });
      const ma = await aiSay(h.client, a.id, 'a visible', { ownerSignal: 'notify' });
      await sleep(15);
      const b = await mkIssue(h.client, 'F-new', { createdBy: 'user', exposeToOwner: true });
      const mb = await aiSay(h.client, b.id, 'b visible', { ownerSignal: 'notify' });
      await h.client.request({ op: 'issue.owner_state', state: { issueId: a.id, lastReadSeq: ma.inboxSeq, lastReadAt: Date.now() } });
      await h.client.request({ op: 'issue.owner_state', state: { issueId: b.id, lastReadSeq: mb.inboxSeq, lastReadAt: Date.now() } });
      const orderBefore = queryOwnerLeftRail(h.db.raw).recent.map((i) => i.title);
      assert.deepEqual(orderBefore, ['F-new', 'F-old']);
      await sleep(15);
      await h.client.request({
        op: 'inbox.post', callerActorId: 'agent1',
        message: { targetActorId: 'w-b', senderId: 'agent1', kind: 'issue_say', refId: a.id, payload: { issueId: a.id, text: 'internal', signal: 'quiet' } },
      });
      assert.deepEqual(queryOwnerLeftRail(h.db.raw).recent.map((i) => i.title), orderBefore);

      const issM = await mkIssue(h.client, 'M', { exposeToOwner: true });
      await aiSay(h.client, issM.id, 'Q v1', { needsReply: true, dedupKey: 'ask-1' });
      await aiSay(h.client, issM.id, 'Q v2', { needsReply: true, dedupKey: 'ask-1' });
      assert.equal(
        h.db.raw.prepare(`SELECT r.inbox_seq FROM owner_requests r LEFT JOIN inbox i ON i.seq = r.inbox_seq WHERE i.seq IS NULL AND r.resolved_at IS NULL`).all().length,
        0,
      );
      assert.equal(queryOwnerLeftRail(h.db.raw).pending.find((i) => i.id === issM.id)?.openRequestCount, 1);

      const issI = await mkIssue(h.client, 'I', { createdBy: 'user', exposeToOwner: true });
      await h.client.request({ op: 'issue.close', callerActorId: 'agent1', close: { issueId: issI.id, status: 'done', summary: 's1', idempotencyKey: 'k1' } });
      await h.client.request({ op: 'issue.update', issue: { id: issI.id, status: 'doing', assigneeId: 'agent1' } });
      await assert.rejects(
        () => h.client.request({ op: 'issue.close', callerActorId: 'agent1', close: { issueId: issI.id, status: 'done', summary: 's1', idempotencyKey: 'k1' } }),
        /CONFLICT|Idempotency key/,
      );
      assert.equal((h.db.raw.prepare(`SELECT status FROM issues WHERE id = ?`).get(issI.id) as { status: string }).status, 'doing');
      await h.client.request({ op: 'issue.close', callerActorId: 'agent1', close: { issueId: issI.id, status: 'cancelled' } });
      await h.client.request({ op: 'issue.update', callerActorId: 'agent1', issue: { id: issI.id, status: 'done', closeSummary: 'reclassified done' } });
      const railI = queryOwnerLeftRail(h.db.raw);
      assert.equal(railI.pending.some((i) => i.id === issI.id), false);
      const itemI = railI.recent.find((i) => i.id === issI.id)!;
      assert.ok(itemI);
      assert.equal(itemI.isUnread, false);
      assert.equal(itemI.attentionKind, null);
      assert.equal(itemI.latestClose?.status, 'done');
      // The rail keeps close metadata compact and projects the canonical text via result.
      assert.equal(itemI.result, 'reclassified done');
      assert.ok(itemI.lastActivityAt >= itemI.latestClose!.createdAt);
      assert.equal(railI.recent[0]?.id, issI.id);

      const issO = await mkIssue(h.client, 'O');
      const futureAt = Date.now() + 86_400_000;
      await aiSay(h.client, issO.id, 'ask tomorrow', { needsReply: true, deliverAt: futureAt });
      assert.equal((h.db.raw.prepare(`SELECT owner_exposed_at FROM issues WHERE id = ?`).get(issO.id) as { owner_exposed_at: number | null }).owner_exposed_at, null);
      assert.equal(queryOwnerLeftRail(h.db.raw).pending.some((i) => i.id === issO.id), false);

      const issO2 = await mkIssue(h.client, 'O2', { exposeToOwner: true });
      await h.client.request({ op: 'issue.owner_state', state: { issueId: issO2.id, lastReadSeq: 0, lastReadAt: Date.now() } });
      await aiSay(h.client, issO2.id, 'future question on exposed issue', { needsReply: true, deliverAt: futureAt });
      assert.equal(queryOwnerLeftRail(h.db.raw, { nowMs: Date.now() }).pending.some((i) => i.id === issO2.id), false);
      assert.equal(queryOwnerLeftRail(h.db.raw, { nowMs: futureAt + 1000 }).pending.find((i) => i.id === issO2.id)?.attentionKind, 'needs_reply');
    } finally {
      await h.cleanup();
    }
  });

 it('enforces dedup author/issue scoping, first-contact message latch, owner_signal parity, GC protection, and custom IDs', async () => {
    const h = await bootCoreModel('leaf-r2-core-');
    const rpc = <T = any>(op: string, payload: Record<string, unknown> = {}) => h.client.request<T>({ op, ...payload } as never);
    try {
      const a = (await mkIssue(h.client, 'A')).id;
      const b = (await mkIssue(h.client, 'B')).id;
      const qSeq = (await aiSay(h.client, a, 'Q1', { needsReply: true, dedupKey: 'weekly' })).inboxSeq;

      await assert.rejects(
        () => aiSay(h.client, b, 'Other', { dedupKey: 'weekly' }, 'w-b'),
        /PERMISSION_DENIED/,
      );
      await rpc('inbox.post', {
        message: { targetActorId: 'user', senderId: 'w-b', kind: 'issue_say', refId: b, dedupKey: 'weekly', payload: { text: 'Other' } },
      });
      await aiSay(h.client, b, 'Other issue', { dedupKey: 'weekly' });
      assert.equal((h.db.raw.prepare(`SELECT resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(qSeq) as { resolved_reason: string | null }).resolved_reason, null);
      assert.equal(railItem(h.db, a)?.openRequestCount, 1);

      const c = (await mkIssue(h.client, 'C')).id;
      await rpc('inbox.post', {
        callerActorId: 'agent1',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', refId: c, payload: { text: 'progress' } },
      });
      assert.equal(railItem(h.db, c)?.attentionKind, 'unread');

      const ownerReplySeq = (await ownerSay(h.client, a, 'answered Q1', { replyTo: 'Q1', seenSeq: qSeq })).inboxSeq;
      const q1Resolved = h.db.raw.prepare(`SELECT resolved_reason, resolved_source_seq FROM owner_requests WHERE inbox_seq = ?`).get(qSeq) as { resolved_reason: string | null; resolved_source_seq: number | null };
      assert.equal(q1Resolved.resolved_reason, 'answered');
      assert.equal(q1Resolved.resolved_source_seq, ownerReplySeq);
      assert.equal((h.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(a) as { owner_signal: string }).owner_signal, 'quiet');

      await aiSay(h.client, a, 'Q2', { needsReply: true });
      const q3Seq = (await aiSay(h.client, a, 'Q3', { needsReply: true })).inboxSeq;
      await ownerSay(h.client, a, 'answered Q2 only', {
        seenSeq: q3Seq, resolveRequests: [{ issueId: a, requestRef: 'Q2', reason: 'answered' }],
      });
      assert.equal((h.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(a) as { owner_signal: string }).owner_signal, 'needs_decision');
      await rpc('issue.request.resolve', { resolve: { issueId: a, requestRef: 'Q3', reason: 'answered' } });
      assert.equal((h.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(a) as { owner_signal: string }).owner_signal, 'quiet');

      const custom = (await mkIssue(h.client, 'Custom', { id: 'I-flat-1' })).id;
      await aiSay(h.client, custom, 'custom ask', { needsReply: true });
      assert.equal(railItem(h.db, custom)?.openRequestCount, 1);

      const gcAsk = (await mkIssue(h.client, 'GC Ask')).id;
      const gcSeq = (await rpc('inbox.post', {
        callerActorId: 'agent1',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', refId: gcAsk, needsReply: true, payload: { text: 'keep open' } },
      })).inboxSeq as number;
      await rpc('issue.owner_state', { state: { issueId: gcAsk, lastReadSeq: gcSeq } });
      await rpc('inbox.drain', { seqs: [gcSeq] });

      const gcClose = (await mkIssue(h.client, 'GC Close', { createdBy: 'user' })).id;
      await rpc('issue.close', { close: { issueId: gcClose, status: 'done', summary: 'first', closedBy: 'user' } });
      await rpc('issue.update', { issue: { id: gcClose, status: 'doing' } });
      await rpc('issue.close', { close: { issueId: gcClose, status: 'done', summary: '', closedBy: 'user' } });

      const gc = new RetentionGc(h.db);
      h.db.inTransaction(() => gc.pruneConsumedInboxInTx(Date.now() + 15 * 86_400_000));
      assert.equal((h.db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE ref_id = ? AND kind = 'issue.closed'`).get(gcClose) as { n: number }).n, 2);
      assert.equal((h.db.raw.prepare(`SELECT resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(gcSeq) as { resolved_reason: string | null }).resolved_reason, null);
      assert.ok(h.db.raw.prepare(`SELECT 1 FROM inbox WHERE seq = ?`).get(gcSeq));

      assert.equal(queryIssueDetail(h.db.raw, gcClose, 10)?.result, null);
      assert.equal(railItem(h.db, gcClose)?.result, null);
    } finally {
      await h.cleanup();
    }
  });

  it('delivers scheduled asks with zero errors, keeps cancelled schedule hidden, and never pre-reads earlier future rows', async () => {
    const errors: string[] = [];
    const h = await bootCoreModel('leaf-r2-sched-', { errorLogStream: { write: (s: string) => errors.push(s) } });
    try {
      const futureIss = (await mkIssue(h.client, 'Future')).id;
      const cancelIss = (await mkIssue(h.client, 'Cancel', { createdBy: 'user' })).id;
      const holeIss = (await mkIssue(h.client, 'Hole', { createdBy: 'user' })).id;

      const due = Date.now() + 350;
      await aiSay(h.client, futureIss, 'scheduled ask', { needsReply: true, deliverAt: due });
      const cancelSeq = (await aiSay(h.client, cancelIss, 'cancelled ask', { needsReply: true, deliverAt: due })).inboxSeq;
      await h.client.request({ op: 'inbox.drain', seqs: [cancelSeq] });

      const holeFutureSeq = (await aiSay(h.client, holeIss, 'delayed notice', { deliverAt: due })).inboxSeq;
      const holeImmediateSeq = (await aiSay(h.client, holeIss, 'immediate notice')).inboxSeq;
      await h.client.request({ op: 'issue.owner_state', state: { issueId: holeIss, lastReadSeq: holeImmediateSeq, lastReadAt: Date.now() } });

      assert.equal(railItem(h.db, futureIss), undefined);
      assert.equal(queryIssueOwnerRequests(h.db.raw, futureIss, { openOnly: true }).length, 0);
      assert.equal((h.db.raw.prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`).get(holeFutureSeq) as { console_seen_at: number | null }).console_seen_at, null);

      await sleep(due - Date.now() + 250);

      assert.equal(errors.length, 0, `timer must fire with zero errors, got ${errors[0]}`);
      assert.equal(railItem(h.db, futureIss)?.attentionKind, 'needs_reply');
      assert.equal(railItem(h.db, cancelIss)?.section, 'recent');
      assert.equal(railItem(h.db, holeIss)?.isUnread, true);
    } finally {
      await h.cleanup();
    }
  });
});

describe('Batch 2 Kernel: Issue-Worker Linking + issue_say event denoising', () => {
  const tempDirs: string[] = [];

  function makeTmpDir(prefix = 'leaf-batch2-kernel-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes explicit issueId, rejects I0/I007 & non-strings', () => {
    assert.equal(normalizeIssueId('I3514'), 'I3514');
    assert.equal(normalizeIssueId('  i42  '), 'I42');
    assert.equal(normalizeIssueId('I1234567'), 'I1234567');
    assert.equal(normalizeIssueId(null), null);
    assert.equal(normalizeIssueId(''), null);
    assert.equal(normalizeIssueId('   '), null);
    assert.equal(normalizeIssueId('3514'), undefined);
    assert.equal(normalizeIssueId('I0'), undefined);
    assert.equal(normalizeIssueId('I007'), undefined);
    assert.equal(normalizeIssueId('i00'), undefined);
    assert.equal(normalizeIssueId('I12345678'), undefined);
    assert.equal(normalizeIssueId('bad-issue'), undefined);
    assert.equal(normalizeIssueId('I3514a'), undefined);
    // Non-string runtime inputs must return undefined without throwing
    assert.equal(normalizeIssueId(1234), undefined);
    assert.equal(normalizeIssueId(true), undefined);
    assert.equal(normalizeIssueId({ id: 'I1' }), undefined);
    assert.equal(normalizeIssueId(['I1']), undefined);

  });

  it('persists, patches, clears, filters actors.issue_id and emits op=event touchOnly on issue_say', async () => {
    const dir = makeTmpDir();
    const stateDbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const kernel = await startKernel({
      stateDbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });

    const client = new KernelClient(socketPath);
    await client.connect();
    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle' },
      });

      // 1. Explicit issueId normalized to uppercase and emitted in sync_actions
      const up1 = await client.request<{ id: string; seq: number }>({
        op: 'actor.upsert',
        actor: { id: 'w-explicit', kind: 'worker', name: 'backend', parentId: 'root', issueId: ' i3514 ' },
      });
      const rec1 = await client.request<ActorRecord>({ op: 'actor.get', actorId: 'w-explicit' });
      assert.equal(rec1.issueId, 'I3514');
      const sync1 = kernel.db.raw
        .prepare(`SELECT payload FROM sync_actions WHERE seq = ?`)
        .get(up1.seq) as { payload: string };
      assert.equal(JSON.parse(sync1.payload).issueId, 'I3514');

      // 2. Subsequent upsert omitting issueId preserves existing issue_id
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-explicit', kind: 'worker', name: 'backend', parentId: 'root', status: 'running' },
      });
      const rec1After = await client.request<ActorRecord>({ op: 'actor.get', actorId: 'w-explicit' });
      assert.equal(rec1After.issueId, 'I3514');

      // 3. No implicit binding from worker name on brand-new insert
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-auto', kind: 'worker', name: 'fix_i3520', parentId: 'root' },
      });
      const recAuto = await client.request<ActorRecord>({ op: 'actor.get', actorId: 'w-auto' });
      assert.equal(recAuto.issueId, null);

      // Unsupported retired actor kinds are rejected fail-closed
      await assert.rejects(
        () =>
          client.request({
            op: 'actor.upsert',
            actor: { id: 'cmd-retired', kind: 'command' as unknown as 'worker', name: 'cmd-retired', parentId: 'root' },
          }),
        /Unsupported actor kind/,
      );

      // 4. actor.list returns issueId and normalizes filter.issueId (case-insensitive, invalid -> [])
      const listAll = await client.request<{ actors: ActorRecord[] }>({ op: 'actor.list' });
      assert.equal(listAll.actors.find((a) => a.id === 'w-explicit')?.issueId, 'I3514');
      assert.equal(listAll.actors.find((a) => a.id === 'w-auto')?.issueId, null);

      const listFilteredUpper = await client.request<{ actors: ActorRecord[] }>({
        op: 'actor.list',
        filter: { issueId: 'I3514' },
      });
      assert.deepEqual(listFilteredUpper.actors.map((a) => a.id), ['w-explicit']);

      const listFilteredLower = await client.request<{ actors: ActorRecord[] }>({
        op: 'actor.list',
        filter: { issueId: ' i3514 ' },
      });
      assert.deepEqual(listFilteredLower.actors.map((a) => a.id), ['w-explicit']);

      const listFilteredInvalid = await client.request<{ actors: ActorRecord[] }>({
        op: 'actor.list',
        filter: { issueId: 'not-valid' },
      });
      assert.deepEqual(listFilteredInvalid.actors, []);

      const listFilteredZero = await client.request<{ actors: ActorRecord[] }>({
        op: 'actor.list',
        filter: { issueId: 'I007' },
      });
      assert.deepEqual(listFilteredZero.actors, []);

      // 5. actor.patch with issueId: set/normalize, clear to null, reject invalid & non-string
      const patchSet = await client.request<{ id: string; updatedFields: string[]; actor: ActorRecord; seq: number }>({
        op: 'actor.patch',
        actorId: 'w-auto',
        patch: { issueId: ' i3530 ' },
      });
      assert.ok(patchSet.updatedFields.includes('issueId'));
      assert.equal(patchSet.actor.issueId, 'I3530');
      const patchSetSync = kernel.db.raw
        .prepare(`SELECT payload FROM sync_actions WHERE seq = ?`)
        .get(patchSet.seq) as { payload: string };
      assert.equal(JSON.parse(patchSetSync.payload).issueId, 'I3530');

      const patchClear = await client.request<{ id: string; updatedFields: string[]; actor: ActorRecord; seq: number }>({
        op: 'actor.patch',
        actorId: 'w-auto',
        patch: { issueId: null },
      });
      assert.equal(patchClear.actor.issueId, null);
      assert.equal((await client.request<ActorRecord>({ op: 'actor.get', actorId: 'w-auto' })).issueId, null);
      const patchClearSync = kernel.db.raw
        .prepare(`SELECT payload FROM sync_actions WHERE seq = ?`)
        .get(patchClear.seq) as { payload: string };
      assert.equal(JSON.parse(patchClearSync.payload).issueId, null);

      for (const badIssueId of ['not-valid', 'I0', 'I007', 1234, true, { id: 'I1' }]) {
        await assert.rejects(
          () =>
            client.request({
              op: 'actor.patch',
              actorId: 'w-auto',
              patch: { issueId: badIssueId as unknown as string },
            }),
          /Invalid issueId/,
        );
      }

      // 6. Explicit clear via actor.upsert persists NULL and emits issueId: null in sync_actions
      const upClear = await client.request<{ id: string; seq: number }>({
        op: 'actor.upsert',
        actor: { id: 'w-explicit', kind: 'worker', name: 'backend', parentId: 'root', issueId: null },
      });
      const recCleared = await client.request<ActorRecord>({ op: 'actor.get', actorId: 'w-explicit' });
      assert.equal(recCleared.issueId, null);
      const syncClear = kernel.db.raw
        .prepare(`SELECT payload FROM sync_actions WHERE seq = ?`)
        .get(upClear.seq) as { payload: string };
      assert.equal(JSON.parse(syncClear.payload).issueId, null);

      // 7. Invalid & non-string issueId rejected on actor.upsert
      for (const badIssueId of ['not-an-issue', 'I0', 'I007', 42, false, ['I3514']]) {
        await assert.rejects(
          () =>
            client.request({
              op: 'actor.upsert',
              actor: { id: 'w-bad', kind: 'worker', name: 'bad', issueId: badIssueId as unknown as string },
            }),
          /Invalid issueId/,
        );
      }

      // 8. issue_say updates issues.updated_at and emits op='event' with touchOnly: true (NOT 'upsert' or 'touch')
      await client.request({
        op: 'issue.create',
        issue: { id: 'I3514', num: 3514, title: 'Link workers and denoise history', assigneeId: 'root' },
      });
      const beforeRow = kernel.db.raw
        .prepare(`SELECT updated_at FROM issues WHERE id = 'I3514'`)
        .get() as { updated_at: number };

      await new Promise((r) => setTimeout(r, 10));
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I3514',
          payload: { text: 'Progress check?' },
        },
      });

      const afterRow = kernel.db.raw
        .prepare(`SELECT updated_at FROM issues WHERE id = 'I3514'`)
        .get() as { updated_at: number };
      assert.ok(afterRow.updated_at >= beforeRow.updated_at);

      const issueActions = kernel.db.raw
        .prepare(`SELECT op, payload FROM sync_actions WHERE entity_type = 'issue' AND entity_id = 'I3514' ORDER BY seq ASC`)
        .all() as Array<{ op: string; payload: string }>;
      assert.equal(issueActions.length, 2);
      assert.equal(issueActions[0].op, 'upsert');
      assert.equal(issueActions[1].op, 'event');
      const touchPayload = JSON.parse(issueActions[1].payload) as Record<string, unknown>;
      assert.equal(touchPayload.id, 'I3514');
      assert.equal(touchPayload.touchOnly, true);
      assert.equal(typeof touchPayload.updatedAt, 'number');
    } finally {
      await client.close();
      await kernel.stop();
    }
  });
});
