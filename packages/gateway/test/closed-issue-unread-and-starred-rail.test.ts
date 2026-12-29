import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { startGateway } from '../src/index.ts';
import { sleep } from './helpers/async.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

describe("Closed-issue unread preservation boundaries", () => {
  async function jsonReq(
    baseUrl: string,
    method: string,
    pathname: string,
    body?: unknown,
  ): Promise<{ status: number; json: any }> {
    const res = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        Authorization: 'Bearer owner-secret',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  }

  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function bootIsolatedStack(prefix: string) {
    const dir = makeTmpDir(prefix);
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2 });
    await kernel.start();
    const client = new KernelClient(socketPath);
    await client.connect();
    const gateway = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      authPassphrase: 'owner-secret',
    });
    const baseUrl = `http://127.0.0.1:${gateway.address().port}`;
    cleanups.push(async () => {
      await gateway.close().catch(() => {});
      await client.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const upsertActor = (actor: Record<string, unknown>) => client.request({ op: 'actor.upsert', actor });
    const createIssue = (issue: Record<string, unknown>) => client.request<{ id: string }>({ op: 'issue.create', issue });
    const postInbox = (message: Record<string, unknown>) =>
      client.request<{ inboxSeq: number; syncSeq: number }>({ op: 'inbox.post', message });
    return { dir, dbPath, tracesDir, db, kernel, client, gateway, baseUrl, upsertActor, createIssue, postInbox };
  }

  describe('closed-issue unread preservation & counterexample boundaries', () => {
    it('Counterexample 1: pre-upgrade historical closed issues with unread messages or stale manual_unread NEVER explode into pending, while explicit post-upgrade manual unread works cleanly', async () => {
      const { db, client, baseUrl, upsertActor } = await bootIsolatedStack('leaf-i5295-ce1-');
      await upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });

      const oldTs = Date.now() - 86_400_000 * 30;
      db.inTransaction(() => {
        const insIssue = db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, owner_exposed_at, meta)
           VALUES (?, ?, ?, '', ?, 2, 'agent1', ?, ?, ?, ?, '{}')`,
        );
        const insInbox = db.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, created_at)
           VALUES ('user', 'agent1', 'issue_say', ?, ?, 'normal', ?, ?, NULL, ?)`,
        );
        const insClose = db.raw.prepare(
          `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, created_at)
           VALUES (?, ?, 'Old closed summary', 'agent1', ?)`,
        );
        const insState = db.raw.prepare(
          `INSERT INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, starred, tab_seen_json, updated_at)
           VALUES (?, ?, ?, ?, 0, '{}', ?)`,
        );

        // 120 historical done/cancelled issues with unread AI->user messages (lastReadSeq=0 < latestVisibleSeq);
        // every issue explicitly posted to user stays visible in recent once closed (never exploding into pending),
        // while AI-only 0-message exposed rows (I202) remain excluded from both pending and recent.
        for (let i = 1; i <= 120; i += 1) {
          const ts = oldTs + i * 1_000;
          const st = i % 5 === 0 ? 'cancelled' : 'done';
          insIssue.run(`I${i}`, i, `Historical closed ${i}`, st, 'agent1', ts, ts + 500, ts);
          const text = i === 10 ? 'Historical delivery 10 ![[deliverables/I10/report.html]]' : `Historical delivery ${i}`;
          insInbox.run(`I${i}`, JSON.stringify({ text }), ts + 100, ts + 100, ts + 100);
          insClose.run(`I${i}`, st, ts + 500);
        }

        // Historical closed issue with STALE pre-upgrade manual_unread=1 set before closing
        insIssue.run('I201', 201, 'Historical stale manual_unread', 'done', 'user', oldTs, oldTs + 2_000, oldTs);
        insInbox.run('I201', JSON.stringify({ text: 'Old delivery 201' }), oldTs + 100, oldTs + 100, oldTs + 100);
        insState.run('I201', 0, oldTs + 200, 1, oldTs + 300);
        insClose.run('I201', 'done', oldTs + 2_000);

        // Historical AI-created exposed closed issue with 0 messages and lastReadAt=0 (must NOT fire hasUnseenAiExposure)
        insIssue.run('I202', 202, 'Historical 0-msg AI closed', 'done', 'agent1', oldTs, oldTs + 3_000, oldTs);
        insClose.run('I202', 'done', oldTs + 3_000);
      });

      const rail0 = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail?includeAllClosed=1');
      assert.equal(rail0.status, 200);
      assert.equal(rail0.json.pending.length, 0, 'Historical closed issues must NEVER explode into pending on upgrade');
      assert.equal(rail0.json.counts.unread, 0);
      assert.equal(rail0.json.counts.pendingUnread, 0);
      assert.equal(rail0.json.counts.recent, 121);
      assert.equal(rail0.json.recent.some((it: any) => it.id === 'I202'), false, '0-message AI closed issue without user posts must stay out of recent');
      assert.equal(
        rail0.json.recent.every((it: any) => !it.isUnread && !it.manualUnread && it.attentionKind === null),
        true,
      );

      // Starring a historical closed issue that had stale manual_unread=1 must NOT resurrect manual_unread
      const starRes = await jsonReq(baseUrl, 'POST', '/api/issues/I201/read', { starred: true });
      assert.equal(starRes.status, 200);
      const railAfterStar = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail?includeAllClosed=1');
      assert.equal(railAfterStar.json.pending.length, 0, 'Starring stale historical closed issue must not resurrect unread');
      const i201AfterStar = railAfterStar.json.recent.find((it: any) => it.id === 'I201');
      assert.equal(i201AfterStar?.starred, true);
      assert.equal(i201AfterStar?.isUnread, false);

      // Flipping a historical closed issue from done -> cancelled by AI must NOT resurrect pre-upgrade unread
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: 'I1', status: 'cancelled', summary: 'Reclassified as cancelled', idempotencyKey: 'ce1-reclass-1' },
      });
      const railAfterReclass = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail?includeAllClosed=1');
      assert.equal(railAfterReclass.json.pending.length, 0, 'Reclassifying historical closed issue must not resurrect unread');

      // Explicit Owner action: marking a historical closed issue unread surfaces ONLY that one issue
      const markUnread = await jsonReq(baseUrl, 'POST', '/api/issues/I10/unread', {});
      assert.equal(markUnread.status, 200);
      assert.equal(markUnread.json.manualUnread, true);
      const railOneManual = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail?includeAllClosed=1');
      assert.deepEqual(
        railOneManual.json.pending.map((it: any) => [it.id, it.status, it.attentionKind, it.manualUnread, it.isUnread]),
        [['I10', 'cancelled', 'unread', true, true]],
      );
      assert.equal(railOneManual.json.counts.unread, 1);

      // Clearing manualUnread (even without advancing lastReadSeq past old seq) sinks I10 back to recent without reviving old unread
      const clearManual = await jsonReq(baseUrl, 'POST', '/api/issues/I10/read', { clearManualUnread: true });
      assert.equal(clearManual.status, 200);
      assert.equal(clearManual.json.manualUnread, false);
      const railAfterClear = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail?includeAllClosed=1');
      assert.equal(railAfterClear.json.pending.length, 0);
      assert.equal(railAfterClear.json.counts.unread, 0);
      const i10Recent = railAfterClear.json.recent.find((it: any) => it.id === 'I10');
      assert.equal(i10Recent?.isUnread, false);
      assert.equal(i10Recent?.manualUnread, false);
    });

    it('Counterexample 2: pure internal closes, exposed closes without unread AI delivery, and Owner-initiated closes NEVER create fake unread reminders', async () => {
      const { db, client, baseUrl, upsertActor, createIssue, postInbox } = await bootIsolatedStack('leaf-i5295-ce2-');
      await upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });
      await upsertActor({ id: 'worker1', kind: 'worker', name: 'Worker 1', parentId: 'agent1', status: 'idle' });

      // 2a: Pure internal engineering issue closed by AI -> completely hidden from owner-rail
      const internal = await createIssue({ title: 'Internal refactor', createdBy: 'agent1', assigneeId: 'worker1', priority: 1 });
      await postInbox({ targetActorId: 'worker1', senderId: 'agent1', kind: 'issue_say', refId: internal.id, payload: { text: 'Internal work note' } });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: internal.id, status: 'done', summary: 'Internal PR merged', idempotencyKey: 'ce2-internal' },
      });

      // 2b-i: Exposed issue with 0 AI->user messages closed by AI (issue.closed alone must NOT trigger unread)
      const zeroMsg = await createIssue({ title: 'Exposed zero-message task', createdBy: 'agent1', assigneeId: 'agent1', exposeToOwner: true });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: zeroMsg.id, status: 'done', summary: 'Closed silently', idempotencyKey: 'ce2-zero' },
      });

      // 2b-ii: Exposed issue where Owner already read AI delivery BEFORE AI closes
      const alreadyRead = await createIssue({ title: 'Already read before AI close', createdBy: 'user', assigneeId: 'agent1' });
      const readMsg = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: alreadyRead.id, payload: { text: 'Result already seen by user' } });
      assert.equal((await jsonReq(baseUrl, 'POST', `/api/issues/${alreadyRead.id}/read`, { seenSeq: readMsg.inboxSeq })).status, 200);
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: alreadyRead.id, status: 'done', summary: 'Done after user read', idempotencyKey: 'ce2-read' },
      });

      // 2b-iii: Exposed issue with ONLY quiet/cc AI->user rows closed by AI
      const quietOnly = await createIssue({ title: 'Quiet/CC only issue', createdBy: 'user', assigneeId: 'agent1' });
      await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: quietOnly.id, ownerSignal: 'quiet', payload: { text: 'Quiet log', signal: 'quiet' } });
      await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: quietOnly.id, payload: { text: 'CC note', cc: true } });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: quietOnly.id, status: 'done', summary: 'Done with quiet only', idempotencyKey: 'ce2-quiet' },
      });

      // 2c-i: Exposed issue with UNREAD AI delivery closed by OWNER themselves (`POST /close`)
      const ownerClosed = await createIssue({ title: 'Owner closes unread issue', createdBy: 'user', assigneeId: 'agent1' });
      await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: ownerClosed.id, payload: { text: 'Unread AI reply before Owner close' } });
      assert.equal((await jsonReq(baseUrl, 'POST', `/api/issues/${ownerClosed.id}/close`, { summary: 'Closed by Owner' })).status, 200);

      // 2c-ii: Open issue manually marked unread by Owner, then closed by Owner via PUT
      const ownerClosedManual = await createIssue({ title: 'Owner closes manually-unread issue', createdBy: 'user', assigneeId: 'agent1' });
      assert.equal((await jsonReq(baseUrl, 'POST', `/api/issues/${ownerClosedManual.id}/unread`, {})).status, 200);
      assert.equal((await jsonReq(baseUrl, 'PUT', `/api/issues/${ownerClosedManual.id}`, { status: 'done', closeSummary: 'Closed via PUT' })).status, 200);
      const manualRow = db.raw.prepare(`SELECT manual_unread FROM owner_issue_state WHERE issue_id = ?`).get(ownerClosedManual.id) as { manual_unread: number } | undefined;
      assert.equal(manualRow?.manual_unread ?? 0, 0, 'Owner close must clear persisted manual_unread');

      const rail = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(rail.status, 200);
      assert.equal(rail.json.pending.length, 0, `Expected 0 pending items, got: ${JSON.stringify(rail.json.pending.map((i: any) => i.id))}`);
      assert.equal(rail.json.counts.unread, 0);
      const allIds = [...rail.json.pending, ...rail.json.recent].map((i: any) => i.id);
      assert.equal(allIds.includes(internal.id), false, 'Pure internal issue must never enter owner-rail');
      assert.equal(allIds.includes(zeroMsg.id), false, 'AI-only 0-message closed issue without owner activity or deliverable stays out of rail');
      for (const id of [alreadyRead.id, quietOnly.id, ownerClosed.id, ownerClosedManual.id]) {
        const item = rail.json.recent.find((i: any) => i.id === id);
        assert.ok(item, `Expected ${id} in recent`);
        assert.equal(item.isUnread, false, `${id} must not be unread`);
        assert.equal(item.manualUnread, false, `${id} must not have manualUnread`);
        assert.equal(item.attentionKind, null, `${id} must have null attentionKind`);
      }
    });

    it('Counterexample 3: AI close after unread delivery preserves unread in pending, reading sinks immediately to recent, and Owner can re-mark closed issues unread anytime', async () => {
      const { db, client, baseUrl, upsertActor, createIssue, postInbox } = await bootIsolatedStack('leaf-i5295-ce3-');
      await upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });

      // 3a & 3b: Core scenario with two unread AI messages followed immediately by AI close
      const delivered = await createIssue({ title: 'I5240-like postmortem delivery', createdBy: 'agent1', assigneeId: 'agent1', priority: 1 });
      const m1 = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: delivered.id, payload: { text: 'Deliverable part 1' } });
      const m2 = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: delivered.id, payload: { text: `Deliverable part 2 (final) ![[deliverables/${delivered.id}/report.html]]` } });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: delivered.id, status: 'done', summary: 'Postmortem delivered', idempotencyKey: 'ce3-close-1' },
      });

      // Open P1 needs_reply issue to verify priority-tier ordering (needs_reply strictly precedes closed unread)
      const openNeedsReply = await createIssue({ title: 'Open P1 decision', createdBy: 'agent1', assigneeId: 'agent1', priority: 1 });
      await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: openNeedsReply.id, needsReply: true, payload: { text: 'Need your approval?' } });

      const railAfterClose = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railAfterClose.status, 200);
      assert.deepEqual(
        railAfterClose.json.pending.map((it: any) => [it.id, it.status, it.attentionKind, it.isUnread, it.openRequestCount]),
        [
          [openNeedsReply.id, 'todo', 'needs_reply', true, 1],
          [delivered.id, 'done', 'unread', true, 0],
        ],
      );
      assert.equal(railAfterClose.json.counts.pendingNeedsReply, 1);
      assert.equal(railAfterClose.json.counts.pendingUnread, 1);
      assert.equal(railAfterClose.json.counts.unread, 2);

      // Partial scroll to m1 keeps closed issue unread in pending
      const partialRead = await jsonReq(baseUrl, 'POST', `/api/issues/${delivered.id}/read`, { seenSeq: m1.inboxSeq });
      assert.equal(partialRead.status, 200);
      const railAfterPartial = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      const deliveredPartial = railAfterPartial.json.pending.find((it: any) => it.id === delivered.id);
      assert.ok(deliveredPartial, 'Partial read must keep closed issue in pending until latestVisibleSeq is read');
      assert.equal(deliveredPartial.isUnread, true);
      assert.equal(deliveredPartial.lastReadSeq, m1.inboxSeq);

      // Full read to m2 immediately clears unread and sinks to recent
      const fullRead = await jsonReq(baseUrl, 'POST', `/api/issues/${delivered.id}/read`, { seenSeq: m2.inboxSeq });
      assert.equal(fullRead.status, 200);
      const railAfterFullRead = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railAfterFullRead.json.pending.some((it: any) => it.id === delivered.id), false);
      const deliveredRecent = railAfterFullRead.json.recent.find((it: any) => it.id === delivered.id);
      assert.ok(deliveredRecent, 'Fully read closed issue must sink immediately to recent');
      assert.equal(deliveredRecent.isUnread, false);
      assert.equal(deliveredRecent.attentionKind, null);
      assert.equal(deliveredRecent.lastReadSeq, m2.inboxSeq);
      assert.equal(railAfterFullRead.json.counts.pendingUnread, 0);

      // Re-marking the closed issue unread immediately brings it back to pending (never needs_reply)
      const remarkUnread = await jsonReq(baseUrl, 'POST', `/api/issues/${delivered.id}/unread`, {});
      assert.equal(remarkUnread.status, 200);
      assert.equal(remarkUnread.json.manualUnread, true);
      const railRemarked = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      const deliveredRemarked = railRemarked.json.pending.find((it: any) => it.id === delivered.id);
      assert.ok(deliveredRemarked, 'Manually re-marked closed issue must return to pending');
      assert.equal(deliveredRemarked.status, 'done');
      assert.equal(deliveredRemarked.attentionKind, 'unread');
      assert.equal(deliveredRemarked.manualUnread, true);
      assert.equal(deliveredRemarked.isUnread, true);
      assert.equal(deliveredRemarked.openRequestCount, 0);

      // Clearing manual unread returns it cleanly to recent
      assert.equal((await jsonReq(baseUrl, 'POST', `/api/issues/${delivered.id}/read`, { clearManualUnread: true })).status, 200);
      const railClearedAgain = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railClearedAgain.json.pending.some((it: any) => it.id === delivered.id), false);
      assert.equal(railClearedAgain.json.recent.some((it: any) => it.id === delivered.id && !it.isUnread), true);

      // 3c: Empty-body `POST /read {}` on an unread closed issue advances lastReadSeq and sinks to recent
      const emptyReadTarget = await createIssue({ title: 'Empty-body mark read closed issue', createdBy: 'agent1', assigneeId: 'agent1' });
      const em1 = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: emptyReadTarget.id, payload: { text: `Standalone deliverable ![[deliverables/${emptyReadTarget.id}/report.html]]` } });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: emptyReadTarget.id, status: 'done', summary: 'Done', idempotencyKey: 'ce3-empty-read' },
      });
      assert.ok((await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail')).json.pending.some((it: any) => it.id === emptyReadTarget.id));
      const emptyReadRes = await jsonReq(baseUrl, 'POST', `/api/issues/${emptyReadTarget.id}/read`, {});
      assert.equal(emptyReadRes.status, 200);
      assert.equal(emptyReadRes.json.lastReadSeq, em1.inboxSeq, 'Empty-body /read on unread closed issue must advance lastReadSeq');
      const railAfterEmptyRead = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railAfterEmptyRead.json.pending.some((it: any) => it.id === emptyReadTarget.id), false);
      assert.equal(railAfterEmptyRead.json.recent.some((it: any) => it.id === emptyReadTarget.id && !it.isUnread), true);

      // 3e: Closing an issue that had an unread needs_reply resolves openRequests to 0 and demotes to attentionKind='unread'
      const needsReplyClosed = await createIssue({ title: 'Unread needs_reply closed by AI', createdBy: 'agent1', assigneeId: 'agent1', priority: 2 });
      const q1 = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: needsReplyClosed.id, needsReply: true, payload: { text: 'Question + resolved answer' } });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: needsReplyClosed.id, status: 'done', summary: 'Resolved', idempotencyKey: 'ce3-nr-close' },
      });
      const railNrClosed = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      const nrItem = railNrClosed.json.pending.find((it: any) => it.id === needsReplyClosed.id);
      assert.ok(nrItem);
      assert.equal(nrItem.attentionKind, 'unread', 'Closed issue must NEVER have attentionKind=needs_reply');
      assert.equal(nrItem.openRequestCount, 0);
      assert.equal(nrItem.isUnread, true);
      await jsonReq(baseUrl, 'POST', `/api/issues/${needsReplyClosed.id}/read`, { seenSeq: q1.inboxSeq });
      assert.equal((await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail')).json.pending.some((it: any) => it.id === needsReplyClosed.id), false);

      // 3g: Open issue with active manualUnread preserved across AI close, and reopen strips closedUnread meta flags
      const manualPreserved = await createIssue({ title: 'Manual unread before AI close', createdBy: 'user', assigneeId: 'agent1' });
      await jsonReq(baseUrl, 'POST', `/api/issues/${manualPreserved.id}/unread`, {});
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: manualPreserved.id, status: 'done', summary: 'AI finished', idempotencyKey: 'ce3-manual-close' },
      });
      const manualItem = (await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail')).json.pending.find((it: any) => it.id === manualPreserved.id);
      assert.ok(manualItem);
      assert.equal(manualItem.manualUnread, true);
      assert.equal(manualItem.isUnread, true);

      // Reopen strips closedUnread / closedManualUnread flags cleanly while keeping normal open manual_unread behavior
      assert.equal((await jsonReq(baseUrl, 'POST', `/api/issues/${manualPreserved.id}/reopen`, {})).status, 200);
      const metaRow = db.raw.prepare(`SELECT meta FROM issues WHERE id = ?`).get(manualPreserved.id) as { meta: string };
      const parsedMeta = JSON.parse(metaRow.meta) as Record<string, unknown>;
      assert.equal(parsedMeta.closedUnread, undefined);
      assert.equal(parsedMeta.closedManualUnread, undefined);
    });

    it('Edge cases: matured delayed unread delivery survives AI close until seen, while future undelivered scheduled messages are cancelled cleanly on close', async () => {
      const { client, baseUrl, upsertActor, createIssue, postInbox } = await bootIsolatedStack('leaf-i5295-delayed-');
      await upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });

      // Case A: delayed message matures BEFORE close with console_seen_at IS NULL even though lastReadSeq > delayedSeq
      const maturedIssue = await createIssue({ title: 'Matured delayed before close', createdBy: 'user', assigneeId: 'agent1' });
      const delayed = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: maturedIssue.id, deliverAt: Date.now() + 120, payload: { text: 'Delayed deliverable' } });
      const immediate = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: maturedIssue.id, payload: { text: 'Immediate note' } });
      assert.ok(delayed.inboxSeq < immediate.inboxSeq);
      assert.equal((await jsonReq(baseUrl, 'POST', `/api/issues/${maturedIssue.id}/read`, { seenSeq: immediate.inboxSeq })).status, 200);
      await sleep(220);

      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: maturedIssue.id, status: 'done', summary: 'Closed after delayed matured', idempotencyKey: 'ce-delayed-1' },
      });
      const railMatured = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.ok(railMatured.json.pending.some((it: any) => it.id === maturedIssue.id && it.isUnread && it.attentionKind === 'unread'));

      // Reading delayed.inboxSeq marks console_seen_at and sinks to recent
      await jsonReq(baseUrl, 'POST', `/api/issues/${maturedIssue.id}/read`, { seenSeq: delayed.inboxSeq });
      const railMaturedCleared = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railMaturedCleared.json.pending.some((it: any) => it.id === maturedIssue.id), false);

      // Case B: future undelivered scheduled message on an already-read issue is cancelled on close -> must NOT be unread
      const futureIssue = await createIssue({ title: 'Future scheduled cancelled on close', createdBy: 'user', assigneeId: 'agent1' });
      await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: futureIssue.id, deliverAt: Date.now() + 60_000, payload: { text: 'Future scheduled note' } });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: futureIssue.id, status: 'done', summary: 'Closed before scheduled deliverAt', idempotencyKey: 'ce-future-1' },
      });
      const railFuture = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railFuture.json.pending.some((it: any) => it.id === futureIssue.id), false);
      assert.ok(railFuture.json.recent.some((it: any) => it.id === futureIssue.id && !it.isUnread));
    });

    it('Owner-state projections (/api/issues/:id, /api/issues?state=closed, /api/bootstrap, /api/sync) preserve unread delivery across AI close while keeping cancelled/0-msg closes quiet', async () => {
      const { db, client, baseUrl, upsertActor, createIssue, postInbox } = await bootIsolatedStack('leaf-i5295-proj-');
      await upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });

      const boot0 = await jsonReq(baseUrl, 'GET', '/api/bootstrap');
      assert.equal(boot0.status, 200);
      const sinceSeq = boot0.json.seq as number;

      // 1. AI delivers unread result on I901 and immediately closes (done)
      const doneUnread = await createIssue({ id: 'I901', num: 901, title: 'Done with unread delivery', createdBy: 'agent1', assigneeId: 'agent1' });
      const say901 = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: doneUnread.id, payload: { issueId: doneUnread.id, text: 'Final report ready' } });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: doneUnread.id, status: 'done', summary: 'Report delivered', idempotencyKey: 'proj-close-901' },
      });

      // 2. AI cancels I902 with 0 Owner-visible deliveries (only system issue.closed row)
      const cancelledQuiet = await createIssue({ id: 'I902', num: 902, title: 'Cancelled without delivery', createdBy: 'user', assigneeId: 'agent1' });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: cancelledQuiet.id, status: 'cancelled', summary: 'Duplicate', idempotencyKey: 'proj-close-902' },
      });

      // Verify /api/issues/:id, /api/issues?state=closed, /api/bootstrap?includeClosed=1, and /api/sync
      const detail901 = await jsonReq(baseUrl, 'GET', '/api/issues/I901');
      assert.equal(detail901.status, 200);
      assert.equal(detail901.json.latestUnreadSeq, say901.inboxSeq, 'I901 detail must expose say901 seq (not 0 and not issue.closed seq)');
      assert.equal(detail901.json.lastReadSeq, 0);

      const detail902 = await jsonReq(baseUrl, 'GET', '/api/issues/I902');
      assert.equal(detail902.status, 200);
      assert.equal(detail902.json.latestUnreadSeq, 0, 'Cancelled issue without delivery must not project issue.closed as unread');
      assert.equal(detail902.json.manualUnread, false);

      const closedList = await jsonReq(baseUrl, 'GET', '/api/issues?state=closed');
      assert.equal(closedList.status, 200);
      const list901 = closedList.json.issues.find((i: any) => i.id === 'I901');
      const list902 = closedList.json.issues.find((i: any) => i.id === 'I902');
      assert.equal(list901?.latestUnreadSeq, say901.inboxSeq);
      assert.equal(list902?.latestUnreadSeq, 0);

      const bootClosed = await jsonReq(baseUrl, 'GET', '/api/bootstrap?includeClosed=1');
      assert.equal(bootClosed.status, 200);
      const boot901 = bootClosed.json.openIssues.find((i: any) => i.id === 'I901');
      const boot902 = bootClosed.json.openIssues.find((i: any) => i.id === 'I902');
      assert.equal(boot901?.latestUnreadSeq, say901.inboxSeq);
      assert.equal(boot902?.latestUnreadSeq, 0);

      const syncRes = await jsonReq(baseUrl, 'GET', `/api/sync?since=${sinceSeq}`);
      assert.equal(syncRes.status, 200);
      const sync901 = [...syncRes.json.actions].reverse().find((a: any) => a.entityType === 'issue' && a.entityId === 'I901');
      const sync902 = [...syncRes.json.actions].reverse().find((a: any) => a.entityType === 'issue' && a.entityId === 'I902');
      assert.equal(sync901?.payload?.latestUnreadSeq, say901.inboxSeq);
      assert.equal(sync902?.payload?.latestUnreadSeq, 0);

      // Direct Kernel RPC issue.owner_state advancing lastReadSeq (without manualUnread: false) clears meta.closedUnread cleanly
      await client.request({
        op: 'issue.owner_state',
        state: { issueId: 'I901', lastReadSeq: say901.inboxSeq },
      });
      const metaAfterRead = JSON.parse(
        (db.raw.prepare(`SELECT meta FROM issues WHERE id = 'I901'`).get() as { meta: string }).meta,
      ) as Record<string, unknown>;
      assert.equal(metaAfterRead.closedUnread, undefined);
      const detail901After = await jsonReq(baseUrl, 'GET', '/api/issues/I901');
      assert.equal(detail901After.json.latestUnreadSeq, 0);
      assert.equal(detail901After.json.lastReadSeq, say901.inboxSeq);
    });

    it('Closed FYI issue with deliverables collapses via POST /read without tabSeen, re-enters pending on genuinely newer post-read reply or deliverable, and collapses again on view', async () => {
      const { dir, client, baseUrl, upsertActor, createIssue, postInbox } = await bootIsolatedStack('leaf-closed-fyi-collapse-');
      await upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });

      const reportV1 = path.join(dir, 'deliverables', 'I950', 'summary-v1.html');
      fs.mkdirSync(path.dirname(reportV1), { recursive: true });
      fs.writeFileSync(reportV1, '<h1>Summary V1</h1>', 'utf8');

      const created = await createIssue({
        id: 'I950',
        num: 950,
        title: 'Closed FYI with deliverable report',
        body: `结论报告：![[${reportV1}]]`,
        createdBy: 'agent1',
        assigneeId: 'agent1',
      });
      const reply1 = await postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: created.id,
        payload: { text: `交付已完成，请查收：![[${reportV1}]]` },
      });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: created.id, status: 'done', summary: '已完成并交付', idempotencyKey: 'fyi-close-950' },
      });

      // Stays in pending before Owner opens it
      const railBefore = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railBefore.json.pending.some((i: any) => i.id === created.id && i.isUnread), true);

      // Reading the issue conclusion (seenSeq only, NO tabSeen) immediately collapses out of pending into recent
      const read1 = await jsonReq(baseUrl, 'POST', `/api/issues/${created.id}/read`, { seenSeq: reply1.inboxSeq });
      assert.equal(read1.status, 200);
      assert.deepEqual(read1.json.tabSeenAt, {});
      assert.ok(read1.json.lastReadAt > 0);
      const railAfterRead1 = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railAfterRead1.json.pending.some((i: any) => i.id === created.id), false);
      assert.equal(railAfterRead1.json.recent.some((i: any) => i.id === created.id && !i.isUnread), true);

      // Post-read brand-new AI reply on the closed issue re-enters pending
      const reply2 = await postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: created.id,
        payload: { text: '补充一条后续核验结果' },
      });
      const railAfterReply2 = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railAfterReply2.json.pending.some((i: any) => i.id === created.id && i.isUnread), true);

      // Reading reply2 collapses again
      assert.equal((await jsonReq(baseUrl, 'POST', `/api/issues/${created.id}/read`, { seenSeq: reply2.inboxSeq })).status, 200);
      assert.equal((await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail')).json.pending.some((i: any) => i.id === created.id), false);

      // Post-read brand-new deliverable (no new inbox message) re-enters pending
      await sleep(15);
      const reportV2 = path.join(dir, 'deliverables', 'I950', 'summary-v2.html');
      fs.writeFileSync(reportV2, '<h1>Summary V2</h1>', 'utf8');
      await client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: {
          id: created.id,
          body: `结论报告：![[${reportV1}]]\n新增版本：![[${reportV2}]]`,
        },
      });
      const railAfterDeliv2 = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railAfterDeliv2.json.pending.some((i: any) => i.id === created.id && i.isUnread), true);

      // Viewing the closed issue again (bounded lastReadSeq + lastReadAt + clearManualUnread: false) collapses cleanly into recent
      assert.equal(
        (
          await jsonReq(baseUrl, 'POST', `/api/issues/${created.id}/read`, {
            lastReadSeq: reply2.inboxSeq,
            lastReadAt: Date.now(),
            clearManualUnread: false,
          })
        ).status,
        200,
      );
      const railAfterRead2 = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railAfterRead2.json.pending.some((i: any) => i.id === created.id), false);
      assert.equal(railAfterRead2.json.recent.some((i: any) => i.id === created.id && !i.isUnread), true);
    });

    it('Bounded auto-read (clearManualUnread: false) NEVER swallows in-flight replies, in-flight deliverable updates, or POST /unread manualUnread', async () => {
      const { dir, client, baseUrl, upsertActor, createIssue, postInbox } = await bootIsolatedStack('leaf-bounded-autoread-');
      await upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir });

      const reportPath = path.join(dir, 'deliverables', 'I951', 'report.html');
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, '<h1>V1</h1>', 'utf8');

      const created = await createIssue({
        id: 'I951',
        num: 951,
        title: 'Bounded auto-read race protection',
        body: `交付报告：![[${reportPath}]]`,
        createdBy: 'agent1',
        assigneeId: 'agent1',
      });
      const reply1 = await postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: created.id,
        payload: { text: '首条结论' },
      });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: created.id, status: 'done', summary: '已结单', idempotencyKey: 'bounded-close-951' },
      });

      const snapshotAt1 = Date.now();
      await sleep(20);

      // Race A: In-flight reply2 arrives BEFORE late bounded auto-read covering only reply1
      const reply2 = await postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: created.id,
        payload: { text: '晚到但很关键的补充回复' },
      });
      const lateReadA = await jsonReq(baseUrl, 'POST', `/api/issues/${created.id}/read`, {
        lastReadSeq: reply1.inboxSeq,
        lastReadAt: snapshotAt1,
        clearManualUnread: false,
      });
      assert.equal(lateReadA.status, 200);
      assert.equal(lateReadA.json.lastReadSeq, reply1.inboxSeq, 'bounded auto-read must NOT promote past its lastReadSeq');
      const railAfterRaceA = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(
        railAfterRaceA.json.pending.some((i: any) => i.id === created.id && i.isUnread),
        true,
        'in-flight reply2 must NOT be swallowed by late bounded auto-read',
      );

      // Catch up to reply2
      const snapshotAt2 = Date.now();
      assert.equal(
        (
          await jsonReq(baseUrl, 'POST', `/api/issues/${created.id}/read`, {
            lastReadSeq: reply2.inboxSeq,
            lastReadAt: snapshotAt2,
            clearManualUnread: false,
          })
        ).status,
        200,
      );
      assert.equal((await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail')).json.pending.some((i: any) => i.id === created.id), false);

      // Race B: In-flight deliverable edit arrives AFTER snapshotAt2 BEFORE late bounded auto-read
      await sleep(20);
      fs.writeFileSync(reportPath, '<h1>V2 Modified In-Flight</h1>', 'utf8');
      await client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: created.id, body: `交付报告：![[${reportPath}]]` },
      });
      const lateReadB = await jsonReq(baseUrl, 'POST', `/api/issues/${created.id}/read`, {
        lastReadSeq: reply2.inboxSeq,
        lastReadAt: snapshotAt2,
        clearManualUnread: false,
      });
      assert.equal(lateReadB.status, 200);
      assert.equal(
        lateReadB.json.lastReadAt,
        snapshotAt2,
        'bounded auto-read must NOT clamp lastReadAt up to an unrendered in-flight deliverable timestamp',
      );
      const railAfterRaceB = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(
        railAfterRaceB.json.pending.some((i: any) => i.id === created.id && i.isUnread),
        true,
        'in-flight deliverable edit must NOT be swallowed by late bounded auto-read',
      );

      // Catch up to V2 deliverable
      const snapshotAt3 = Date.now();
      assert.equal(
        (
          await jsonReq(baseUrl, 'POST', `/api/issues/${created.id}/read`, {
            lastReadSeq: reply2.inboxSeq,
            lastReadAt: snapshotAt3,
            clearManualUnread: false,
          })
        ).status,
        200,
      );
      assert.equal((await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail')).json.pending.some((i: any) => i.id === created.id), false);

      // Race C: Owner clicks POST /unread BEFORE a late bounded auto-read lands
      assert.equal((await jsonReq(baseUrl, 'POST', `/api/issues/${created.id}/unread`, {})).status, 200);
      const lateReadC = await jsonReq(baseUrl, 'POST', `/api/issues/${created.id}/read`, {
        lastReadSeq: reply2.inboxSeq,
        lastReadAt: Date.now(),
        clearManualUnread: false,
      });
      assert.equal(lateReadC.status, 200);
      assert.equal(lateReadC.json.manualUnread, true, 'bounded auto-read must preserve manualUnread');
      const railAfterRaceC = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(
        railAfterRaceC.json.pending.some((i: any) => i.id === created.id && i.isUnread && i.manualUnread),
        true,
        'POST /unread must NOT be wiped by late bounded auto-read',
      );

      // Explicit user "Mark as read" (POST /read {}) DOES clear manualUnread and sink to recent
      const explicitClear = await jsonReq(baseUrl, 'POST', `/api/issues/${created.id}/read`, {});
      assert.equal(explicitClear.status, 200);
      assert.equal(explicitClear.json.manualUnread, false);
      const railAfterExplicit = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railAfterExplicit.json.pending.some((i: any) => i.id === created.id), false);
    });

    it('moves AI-created closed issues with body-only or close-summary deliverables from pending into recent after read while keeping pure internal issues excluded', async () => {
      const { dir, client, baseUrl, upsertActor, createIssue, postInbox } = await bootIsolatedStack('leaf-body-deliv-recent-');
      await upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });
      await upsertActor({ id: 'worker1', kind: 'worker', name: 'Worker 1', parentId: 'agent1', status: 'idle' });

      // 1. AI-created issue with deliverable ONLY in issues.body + plain-text AI reply (no owner messages / requests)
      const bodyOnly = await createIssue({
        title: 'AI issue with body-only deliverable',
        createdBy: 'agent1',
        assigneeId: 'agent1',
        exposeToOwner: true,
        priority: 1,
      });
      const bodyReportDir = path.join(dir, 'deliverables', bodyOnly.id);
      fs.mkdirSync(bodyReportDir, { recursive: true });
      const bodyReportPath = path.join(bodyReportDir, 'body-report.html');
      fs.writeFileSync(bodyReportPath, '<h1>Body Only Report</h1>', 'utf8');
      await client.request({
        op: 'issue.update',
        issue: { id: bodyOnly.id, body: `核心结论见报告：![[${bodyReportPath}]]` },
      });
      const plainReply = await postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: bodyOnly.id,
        payload: { text: '已经完成核验，结论已写在工单概览里。' },
      });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: bodyOnly.id, status: 'done', summary: '核验完成并结单。', idempotencyKey: 'body-deliv-close' },
      });

      // 2. AI-created issue with deliverable ONLY in close summary (0 replies, no owner requests)
      const summaryOnly = await createIssue({
        title: 'AI issue with close-summary-only deliverable',
        createdBy: 'agent1',
        assigneeId: 'agent1',
        exposeToOwner: true,
        ownerSignal: 'quiet',
        priority: 1,
      });
      const summaryReportDir = path.join(dir, 'deliverables', summaryOnly.id);
      fs.mkdirSync(summaryReportDir, { recursive: true });
      const summaryReportPath = path.join(summaryReportDir, 'summary-report.html');
      fs.writeFileSync(summaryReportPath, '<h1>Summary Only Report</h1>', 'utf8');
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: {
          issueId: summaryOnly.id,
          status: 'done',
          summary: `最终结论报告：![[${summaryReportPath}]]`,
          idempotencyKey: 'summary-deliv-close',
        },
      });

      // 3. Pure internal engineering issue (zero deliverables, zero --to user exposure)
      const internalOnly = await createIssue({
        title: 'Pure internal cleanup',
        createdBy: 'agent1',
        assigneeId: 'worker1',
        priority: 2,
      });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: internalOnly.id, status: 'done', summary: 'Internal cleanup done', idempotencyKey: 'internal-only-close' },
      });

      // Before read: both deliverable issues are in pending; internal issue is absent
      const beforeRail = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail?includeAllClosed=1');
      assert.equal(beforeRail.status, 200);
      const pendingBeforeIds = beforeRail.json.pending.map((it: any) => it.id);
      assert.ok(pendingBeforeIds.includes(bodyOnly.id), 'body-only deliverable closed issue must start in pending');
      assert.ok(pendingBeforeIds.includes(summaryOnly.id), 'close-summary deliverable closed issue must start in pending');
      assert.equal(pendingBeforeIds.includes(internalOnly.id), false);

      // Owner reads both issues with bounded auto-read cursors
      const bodyItem = beforeRail.json.pending.find((it: any) => it.id === bodyOnly.id);
      const summaryItem = beforeRail.json.pending.find((it: any) => it.id === summaryOnly.id);
      assert.equal(
        (await jsonReq(baseUrl, 'POST', `/api/issues/${bodyOnly.id}/read`, {
          lastReadSeq: plainReply.inboxSeq,
          lastReadAt: bodyItem.lastActivityAt,
          clearManualUnread: false,
        })).status,
        200,
      );
      assert.equal(
        (await jsonReq(baseUrl, 'POST', `/api/issues/${summaryOnly.id}/read`, {
          lastReadSeq: 0,
          lastReadAt: summaryItem.lastActivityAt,
          clearManualUnread: false,
        })).status,
        200,
      );

      // After read: both move cleanly from pending into recent (never vanishing), while internal issue stays excluded
      const afterRail = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail?includeAllClosed=1');
      assert.equal(afterRail.status, 200);
      assert.equal(afterRail.json.pending.length, 0, 'both read closed issues must leave pending');
      const recentIds = afterRail.json.recent.map((it: any) => it.id);
      assert.ok(recentIds.includes(bodyOnly.id), 'body-only deliverable issue must move into recent after read');
      assert.ok(recentIds.includes(summaryOnly.id), 'close-summary deliverable issue must move into recent after read');
      assert.equal(recentIds.includes(internalOnly.id), false, 'pure internal issue must stay excluded from recent');
    });

    it('keeps plain-text AI->user closed delivery issues in recent after read while excluding pure internal closes', async () => {
      const { client, baseUrl, upsertActor, createIssue, postInbox } = await bootIsolatedStack('leaf-plain-text-user-post-recent-');
      await upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });
      await upsertActor({ id: 'worker1', kind: 'worker', name: 'Worker 1', parentId: 'agent1', status: 'idle' });

      // 1. AI-created issue with ONLY plain-text `issue_say --to user` (no deliverables, no needsReply, no Owner reply), then closed done
      const plainDelivered = await createIssue({
        title: 'Plain-text user delivery closed by AI',
        createdBy: 'agent1',
        assigneeId: 'agent1',
        priority: 1,
      });
      const deliveryPost = await postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: plainDelivered.id,
        payload: { text: '部署与联调已全部完成，所有账号已重置为干净状态，可直接交付使用。' },
      });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: plainDelivered.id, status: 'done', idempotencyKey: 'plain-text-delivery-close' },
      });

      // 2. Pure internal issue: AI creates, comments internally to worker, and closes silently
      const pureInternal = await createIssue({
        title: 'Internal worker refactor',
        createdBy: 'agent1',
        assigneeId: 'worker1',
        priority: 2,
      });
      await postInbox({
        targetActorId: 'worker1',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: pureInternal.id,
        payload: { text: 'Internal implementation note' },
      });
      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: pureInternal.id, status: 'done', idempotencyKey: 'pure-internal-silent-close' },
      });

      // Before Owner reads: plain-text delivery sits in pending as unread; pure internal is completely absent
      const beforeRail = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail?includeAllClosed=1');
      assert.equal(beforeRail.status, 200);
      const pendingItem = beforeRail.json.pending.find((it: any) => it.id === plainDelivered.id);
      assert.ok(pendingItem, 'unread plain-text user delivery must appear in pending');
      assert.equal(pendingItem.attentionKind, 'unread');
      assert.equal(pendingItem.isUnread, true);
      assert.ok(pendingItem.ownerExposedAt > 0);
      assert.equal(
        [...beforeRail.json.pending, ...beforeRail.json.recent].some((it: any) => it.id === pureInternal.id),
        false,
        'pure internal issue must never enter pending or recent',
      );

      // Owner reads the closed plain-text delivery (matching bounded auto-read cursor)
      const readRes = await jsonReq(baseUrl, 'POST', `/api/issues/${plainDelivered.id}/read`, {
        lastReadSeq: deliveryPost.inboxSeq,
        lastReadAt: pendingItem.lastActivityAt,
        clearManualUnread: false,
      });
      assert.equal(readRes.status, 200);

      // After Owner reads: must sink into recent (never vanish), with natural delivery/close timestamp
      const afterRail = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail?includeAllClosed=1');
      assert.equal(afterRail.status, 200);
      assert.equal(afterRail.json.pending.some((it: any) => it.id === plainDelivered.id), false);
      const recentItem = afterRail.json.recent.find((it: any) => it.id === plainDelivered.id);
      assert.ok(recentItem, 'read plain-text AI->user closed issue must remain in recent');
      assert.equal(recentItem.section, 'recent');
      assert.equal(recentItem.isUnread, false);
      assert.equal(recentItem.attentionKind, null);
      assert.ok(recentItem.ownerExposedAt > 0);
      assert.ok(recentItem.lastActivityAt >= recentItem.ownerExposedAt);
      assert.equal(
        [...afterRail.json.pending, ...afterRail.json.recent].some((it: any) => it.id === pureInternal.id),
        false,
        'pure internal issue must remain excluded from pending and recent',
      );
    });
  });
});

describe("Starred persistence, cancelled archive visibility, and deliverable reply API", () => {
  async function jsonReq(baseUrl: string, method: string, pathname: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        Authorization: 'Bearer owner-secret',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() as any };
  }

  describe('server starred persistence, cancelled archive/rail visibility, and deliverable reply validation', () => {
    it('persists starred true/false via POST /api/issues/:id/read across detail, list, owner-rail, bootstrap, and sync without clobbering manualUnread', async t => {
      const gw = await startGatewayStack({
        prefix: 'leaf-i5452-star-',
        gatewayOptions: { authPassphrase: 'owner-secret' },
      });
      t.after(gw.cleanup);

      const now = Date.now();
      gw.db.raw.prepare("INSERT INTO actors (id, name, kind, status, updated_at) VALUES ('agent1', 'Master', 'root', 'idle', ?)").run(now);
      gw.db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, owner_exposed_at, meta)
         VALUES ('I1', 1, 'Star target issue', '', 'doing', 1, 'agent1', 'user', ?, ?, ?, '{}')`,
      ).run(now - 2_000, now - 1_000, now - 1_000);
      gw.db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, created_at)
         VALUES ('user', 'agent1', 'issue_say', 'I1', ?, 'normal', ?, ?, NULL, ?)`,
      ).run(JSON.stringify({ text: 'Progress update' }), now - 500, now - 500, now - 500);

      // Mark manually unread first, then star — starring must NOT clear manualUnread or advance lastReadSeq.
      const unreadRes = await jsonReq(gw.baseUrl, 'POST', '/api/issues/I1/unread', {});
      assert.equal(unreadRes.status, 200);
      assert.equal(unreadRes.json.manualUnread, true);

      const badStar = await jsonReq(gw.baseUrl, 'POST', '/api/issues/I1/read', { starred: 'yes' });
      assert.equal(badStar.status, 400);

      const starOn = await jsonReq(gw.baseUrl, 'POST', '/api/issues/I1/read', { starred: true });
      assert.equal(starOn.status, 200);
      assert.equal(starOn.json.ok, true);
      assert.equal(starOn.json.starred, true);
      assert.equal(starOn.json.manualUnread, true);
      assert.equal(starOn.json.lastReadSeq, 0);

      const detailOn = await jsonReq(gw.baseUrl, 'GET', '/api/issues/I1');
      assert.equal(detailOn.status, 200);
      assert.equal(detailOn.json.issue.starred, true);

      const listOn = await jsonReq(gw.baseUrl, 'GET', '/api/issues?state=all&limit=20');
      assert.equal(listOn.status, 200);
      assert.equal(listOn.json.issues.find((i: any) => i.id === 'I1')?.starred, true);

      const railOn = await jsonReq(gw.baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railOn.status, 200);
      const railItemOn = [...railOn.json.pending, ...railOn.json.recent].find((i: any) => i.id === 'I1');
      assert.equal(railItemOn?.starred, true);
      assert.equal(railItemOn?.manualUnread, true);

      const bootOn = await jsonReq(gw.baseUrl, 'GET', '/api/bootstrap');
      assert.equal(bootOn.status, 200);
      assert.equal(bootOn.json.openIssues.find((i: any) => i.id === 'I1')?.starred, true);

      // Explicitly unstar via server and confirm every view reports starred: false while keeping manualUnread: true.
      const starOff = await jsonReq(gw.baseUrl, 'POST', '/api/issues/I1/read', { starred: false });
      assert.equal(starOff.status, 200);
      assert.equal(starOff.json.starred, false);
      assert.equal(starOff.json.manualUnread, true);

      const detailOff = await jsonReq(gw.baseUrl, 'GET', '/api/issues/I1');
      assert.equal(detailOff.json.issue.starred, false);

      const railOff = await jsonReq(gw.baseUrl, 'GET', '/api/issues/owner-rail');
      const railItemOff = [...railOff.json.pending, ...railOff.json.recent].find((i: any) => i.id === 'I1');
      assert.equal(railItemOff?.starred, false);

      const bootOff = await jsonReq(gw.baseUrl, 'GET', '/api/bootstrap');
      assert.equal(bootOff.json.openIssues.find((i: any) => i.id === 'I1')?.starred, false);

      const syncOff = await jsonReq(gw.baseUrl, 'GET', `/api/sync?since=${Math.max(0, Number(starOff.json.seq) - 1)}`);
      const syncedOffAction = (syncOff.json.actions as any[]).find(
        (a) => a.entityType === 'issue' && a.entityId === 'I1' && a.op === 'upsert',
      );
      assert.equal(syncedOffAction?.payload?.starred, false);

      // Verify sync-vnext-compat fallback path when owner_issue_state row is missing during sync event hydration.
      const starAgain = await jsonReq(gw.baseUrl, 'POST', '/api/issues/I1/read', { starred: true });
      assert.equal(starAgain.status, 200);
      gw.db.raw.prepare("DELETE FROM owner_issue_state WHERE issue_id = 'I1'").run();
      const syncFallback = await jsonReq(gw.baseUrl, 'GET', `/api/sync?since=${Math.max(0, Number(starAgain.json.seq) - 1)}`);
      assert.equal(syncFallback.status, 200);
      const syncedStarAction = (syncFallback.json.actions as any[]).find(
        (a) => a.entityType === 'issue' && a.entityId === 'I1' && a.op === 'upsert',
      );
      assert.equal(syncedStarAction?.payload?.starred, true);
    });

    it('includes cancelled issues in state=closed archive and keeps starred cancelled issues in owner-rail past the default closed cap', async t => {
      const gw = await startGatewayStack({
        prefix: 'leaf-i5452-cancelled-',
        gatewayOptions: { authPassphrase: 'owner-secret' },
      });
      t.after(gw.cleanup);

      const baseTs = Date.now() - 300_000;
      gw.db.raw.prepare("INSERT INTO actors (id, name, kind, status, updated_at) VALUES ('agent1', 'Master', 'root', 'idle', ?)").run(baseTs);
      gw.db.inTransaction(() => {
        const insIssue = gw.db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, owner_exposed_at, meta)
           VALUES (?, ?, ?, '', ?, 2, 'agent1', 'user', ?, ?, ?, '{}')`,
        );
        const insClose = gw.db.raw.prepare(
          `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, created_at) VALUES (?, ?, 'Closed', 'agent1', ?)`,
        );
        // I1 is an older cancelled issue that sits behind 205 newer done issues (> DEFAULT_OWNER_RAIL_CLOSED_RECENT_LIMIT=200).
        insIssue.run('I1', 1, 'Older cancelled issue', 'cancelled', baseTs, baseTs + 10, baseTs);
        insClose.run('I1', 'cancelled', baseTs + 10);
        for (let i = 2; i <= 206; i += 1) {
          const ts = baseTs + i * 1_000;
          insIssue.run(`I${i}`, i, `Newer done issue ${i}`, 'done', ts, ts + 50, ts);
          insClose.run(`I${i}`, 'done', ts + 50);
        }
      });

      // Star the older cancelled issue I1.
      const starRes = await jsonReq(gw.baseUrl, 'POST', '/api/issues/I1/read', { starred: true });
      assert.equal(starRes.status, 200);
      assert.equal(starRes.json.starred, true);

      // state=closed returns BOTH done and cancelled issues (with server starred state).
      const closedList = await jsonReq(gw.baseUrl, 'GET', '/api/issues?state=closed&sort=updated&limit=250');
      assert.equal(closedList.status, 200);
      const cancelledRow = closedList.json.issues.find((i: any) => i.id === 'I1');
      assert.ok(cancelledRow, 'state=closed must include cancelled issue I1');
      assert.equal(cancelledRow.status, 'cancelled');
      assert.equal(cancelledRow.starred, true);

      // state=done stays strictly done-only for legacy callers.
      const doneOnlyList = await jsonReq(gw.baseUrl, 'GET', '/api/issues?state=done&sort=updated&limit=250');
      assert.equal(doneOnlyList.status, 200);
      assert.equal(doneOnlyList.json.issues.some((i: any) => i.id === 'I1'), false);

      // owner-rail preserves starred cancelled I1 in recent even though 205 newer done issues exist.
      const rail = await jsonReq(gw.baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(rail.status, 200);
      const starredCancelledRail = rail.json.recent.find((i: any) => i.id === 'I1');
      assert.ok(starredCancelledRail, 'owner-rail must retain starred cancelled issue beyond the closed cap');
      assert.equal(starredCancelledRail.status, 'cancelled');
      assert.equal(starredCancelledRail.starred, true);

      // Unstarring I1 removes its starred bit across detail, state=closed, and drops it past the owner-rail closed cap.
      const unstarRes = await jsonReq(gw.baseUrl, 'POST', '/api/issues/I1/read', { starred: false });
      assert.equal(unstarRes.status, 200);
      assert.equal(unstarRes.json.starred, false);

      const closedAfter = await jsonReq(gw.baseUrl, 'GET', '/api/issues?state=closed&sort=updated&limit=250');
      assert.equal(closedAfter.json.issues.find((i: any) => i.id === 'I1')?.starred, false);
      const railAfter = await jsonReq(gw.baseUrl, 'GET', '/api/issues/owner-rail');
      assert.equal(railAfter.json.recent.some((i: any) => i.id === 'I1'), false);
    });

    it('keeps attachment, quote, retry and cancelled issue support on the deliverable reply API', async t => {
      const gw = await startGatewayStack({ prefix: 'leaf-i5452-page-', createWorkDir: true });
      t.after(gw.cleanup);

      const file = path.join(gw.workDir, 'proposal.html');
      const now = Date.now();
      fs.writeFileSync(file, '<!doctype html><p>Proposal</p>');
      gw.db.raw.prepare("INSERT INTO actors (id, name, kind, status, updated_at) VALUES ('agent1', 'Master', 'root', 'idle', ?)").run(now);
      const seedIssue = (id: string, num: number, status: 'cancelled' | 'doing') => {
        gw.db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, assignee_id, created_at, updated_at, owner_exposed_at)
           VALUES (?, ?, ?, ?, ?, 'agent1', ?, ?, ?)`,
        ).run(id, num, `Issue ${id}`, `![[${file}]]`, status, now, now, now);
        gw.db.raw.prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role,
            message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
           VALUES ('issue', ?, 0, ?, 'proposal.html', 'html', 'embed', ?, 'agent1', ?, 0, ?, ?, 0)`,
        ).run(id, file, `body:${id}`, now + num, `Issue ${id}`, now);
      };
      seedIssue('I1', 1, 'cancelled');
      seedIssue('I2', 2, 'doing');

      const replyUrl = `${gw.baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/page/reply`;
      const postRaw = (payload: Record<string, unknown>) =>
        fetch(replyUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Origin: gw.baseUrl },
          body: JSON.stringify({ issueId: 'I2', text: 'check', ...payload }),
        });

      const body = {
        issueId: 'I1', text: 'Review attachments', clientMutationId: 'review-attachments',
        images: ['/api/images/shot.png'], files: ['/api/files/spec.pdf'], replyTo: 'inbox:42',
      };
      const first = await postRaw(body);
      assert.equal(first.status, 200);
      const retry = await postRaw(body);
      assert.equal(retry.status, 200);
      assert.equal((await retry.json()).inboxSeq, (await first.json()).inboxSeq);
      assert.equal(gw.db.raw.prepare("SELECT status FROM issues WHERE id = 'I1'").get()?.status, 'doing');
      const inbox = gw.db.raw.prepare("SELECT payload FROM inbox WHERE ref_id = 'I1' AND sender_id = 'user'").all();
      assert.equal(inbox.length, 1);
      const payload = JSON.parse(String(inbox[0]!.payload));
      assert.deepEqual(payload.images, body.images);
      assert.deepEqual(payload.files, body.files);
      assert.equal(payload.replyTo, body.replyTo);

      for (const bad of [
        { images: ['blob:http://127.0.0.1/x'] },
        { images: ['/api/images/../secret'] },
        { images: ['https://example.com/a.png'] },
        { files: ['/api/images/wrong-prefix.png'] },
        { files: ['/api/files/..'] },
        { replyTo: '' },
        { replyTo: 'inbox:1\nbad' },
        { replyTo: 'x'.repeat(257) },
      ]) {
        const r = await postRaw(bad);
        assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
      }
    });
  });
});
