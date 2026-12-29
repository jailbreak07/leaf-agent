import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { queryOwnerLeftRail, ReadOnlyStoreContext } from '../../store/src/index.ts';
import type { IssueOwnerStateResult } from '../src/index.ts';
import { backfillDeliverablesIfNeeded } from '../src/store/deliverables-backfill.ts';
import { reconcileCanonicalSchema } from '../src/store/migrations.ts';
import { sleep, startTestKernel } from './helpers.ts';

async function startClosedDeliverableKernel(prefix: string) {
  return startTestKernel({
    prefix,
    serverOptions: { groupCommitMs: 2 },
    seed: (db) => {
      const now = Date.now();
      const dbDir = path.dirname(String(db.raw.location?.() ?? ''));
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'Master', 'idle', ?, -1, 0, ?), ('agent1', 'worker', 'Worker1', 'idle', ?, -1, 0, ?)`,
        )
        .run(dbDir, now, dbDir, now);
    },
  });
}

function writeDeliverableFile(baseDir: string, issueId: string, filename: string, html = '<h1>Report</h1>'): string {
  const filePath = path.join(baseDir, 'deliverables', issueId, filename);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, html, 'utf8');
  return filePath;
}

function queryMaxDeliverableAt(rawDb: DatabaseSync, filePath: string): number {
  const row = rawDb
    .prepare(`SELECT COALESCE(MAX(at), 0) AS max_at FROM deliverables WHERE file_path = ? AND removed_from_source = 0`)
    .get(filePath) as { max_at?: number } | undefined;
  return Number(row?.max_at ?? 0);
}

describe('closed unread issue auto-read when latest deliverable report is read via tabSeen', () => {
  it('advances lastReadSeq, marks inbox seen, and clears closedUnread when tabSeen covers latest deliverable (including short-path aliases)', async () => {
    const env = await startClosedDeliverableKernel('leaf-closed-deliv-read-');
    const ro = new ReadOnlyStoreContext({ dbPath: env.dbPath, tracesDir: env.tracesDir });
    try {
      const created = await env.client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Deliverable close auto-read', assigneeId: 'agent1', ownerSignal: 'quiet' },
      });
      const reportPath = writeDeliverableFile(env.dir, created.id, 'final-report.html');

      const notifyPost = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: created.id,
          ownerSignal: 'notify',
          payload: { text: `交付报告已出：![[${reportPath}]]` },
        },
      });
      await env.client.request({
        op: 'issue.update',
        issue: {
          id: created.id,
          status: 'done',
          closedBy: 'agent1',
          closeSummary: `已完成：![[${reportPath}]]`,
        },
      });

      const deliverableAt = queryMaxDeliverableAt(env.db.raw, reportPath);
      assert.ok(deliverableAt > 0);

      const railBefore = queryOwnerLeftRail(env.db.raw);
      assert.equal(railBefore.pending.some((item) => item.id === created.id && item.attentionKind === 'unread' && item.isUnread), true);

      // Report reading via short `deliverables/<issueId>/...` alias key (matching cross-entry Console/Gateway remapping)
      const shortKey = `deliverables/${created.id}/final-report.html`;
      const res = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: created.id,
        tabSeen: { [shortKey]: deliverableAt },
      });

      assert.equal(res.lastReadSeq, notifyPost.inboxSeq);
      assert.equal(res.manualUnread, false);
      assert.ok(res.lastReadAt > 0);
      assert.equal(res.tabSeen[shortKey], deliverableAt);

      const inboxRow = env.db.raw
        .prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`)
        .get(notifyPost.inboxSeq) as { console_seen_at: number | null };
      assert.ok(typeof inboxRow.console_seen_at === 'number' && inboxRow.console_seen_at > 0);

      const metaAfter = JSON.parse(
        (env.db.raw.prepare(`SELECT meta FROM issues WHERE id = ?`).get(created.id) as { meta: string }).meta,
      ) as Record<string, unknown>;
      assert.equal(metaAfter.closedUnread, undefined);
      const ownerState = ro.getOwnerIssueState(created.id);
      assert.ok(ownerState);
      assert.equal(ownerState.lastReadSeq, notifyPost.inboxSeq);
      assert.equal(ownerState.manualUnread, false);

      const railAfter = queryOwnerLeftRail(env.db.raw);
      assert.equal(railAfter.pending.some((item) => item.id === created.id), false);
      const recentItem = railAfter.recent.find((item) => item.id === created.id);
      assert.ok(recentItem);
      assert.equal(recentItem.isUnread, false);
      assert.equal(recentItem.attentionKind, null);
    } finally {
      ro.close();
      await env.cleanup();
    }
  });

  it('requires latest deliverable coverage across multi-version reports, marks delivered delayed messages seen, and supports Main Chat inbox-only deliverables', async () => {
    const env = await startClosedDeliverableKernel('leaf-closed-deliv-multi-');
    try {
      // Part A: Multi-version deliverable + delivered delayed inbox message
      const issueA = await env.client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Multi-version deliverable issue', assigneeId: 'agent1', ownerSignal: 'quiet' },
      });
      const draftPath = writeDeliverableFile(env.dir, issueA.id, 'draft-v1.html', '<h1>Draft</h1>');
      await env.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: issueA.id,
          ownerSignal: 'notify',
          payload: { text: `初版草稿：![[${draftPath}]]` },
        },
      });
      const draftAt = queryMaxDeliverableAt(env.db.raw, draftPath);
      assert.ok(draftAt > 0);

      await sleep(15);
      const finalPath = writeDeliverableFile(env.dir, issueA.id, 'final-v2.html', '<h1>Final</h1>');
      const finalPost = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: issueA.id,
          ownerSignal: 'notify',
          payload: { text: `终版报告：![[${finalPath}]]` },
        },
      });

      // Simulate an already-delivered delayed reminder (`deliver_at > created_at`) on the same issue
      const nowBeforeClose = Date.now();
      env.db.raw
        .prepare(`UPDATE inbox SET created_at = ?, deliver_at = ?, console_seen_at = NULL WHERE seq = ?`)
        .run(nowBeforeClose - 20, nowBeforeClose - 5, finalPost.inboxSeq);

      await env.client.request({
        op: 'issue.update',
        issue: {
          id: issueA.id,
          status: 'done',
          closedBy: 'agent1',
          closeSummary: `终版已结单：![[${finalPath}]]`,
        },
      });
      const finalAt = queryMaxDeliverableAt(env.db.raw, finalPath);
      assert.ok(finalAt > draftAt);

      // Reading only the superseded draft must NOT clear closedUnread
      const afterDraftOnly = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: issueA.id,
        tabSeen: { [draftPath]: draftAt },
      });
      assert.equal(afterDraftOnly.lastReadSeq, 0);
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === issueA.id && i.isUnread), true);

      // Reading final report with an outdated timestamp (< finalAt) must NOT clear closedUnread
      const afterStaleTs = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: issueA.id,
        tabSeen: { [finalPath]: finalAt - 1 },
      });
      assert.equal(afterStaleTs.lastReadSeq, 0);
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === issueA.id && i.isUnread), true);

      // Reading final report at `finalAt` clears closedUnread and marks delayed row seen
      const afterFinal = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: issueA.id,
        tabSeen: { [finalPath]: finalAt },
      });
      assert.ok(afterFinal.lastReadSeq >= finalPost.inboxSeq);
      const delayedRow = env.db.raw
        .prepare(`SELECT deliver_at, console_seen_at FROM inbox WHERE seq = ?`)
        .get(finalPost.inboxSeq) as { deliver_at: number; console_seen_at: number | null };
      assert.ok(delayedRow.console_seen_at !== null && delayedRow.console_seen_at >= delayedRow.deliver_at);
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === issueA.id), false);

      // Part B: Deliverable embedded only via Main Chat (`source_kind = 'inbox'`) targeting `deliverables/<issueId>/...`
      const issueB = await env.client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Main-chat deliverable close', assigneeId: 'agent1', ownerSignal: 'quiet' },
      });
      const mainChatReport = writeDeliverableFile(env.dir, issueB.id, 'overview.html', '<h1>Overview</h1>');
      const issueSayTextOnly = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: issueB.id,
          ownerSignal: 'notify',
          payload: { text: '结果已同步到主对话报告' },
        },
      });
      await env.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'chat',
          ownerSignal: 'notify',
          payload: { text: `请查看 ![[${issueB.id}]] 交付物：![[${mainChatReport}]]` },
        },
      });
      await env.client.request({
        op: 'issue.update',
        issue: { id: issueB.id, status: 'done', closedBy: 'agent1', closeSummary: '已完成' },
      });

      const inboxDeliverableAt = queryMaxDeliverableAt(env.db.raw, mainChatReport);
      assert.ok(inboxDeliverableAt > 0);
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === issueB.id && i.isUnread), true);

      const resB = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: issueB.id,
        tabSeen: { [mainChatReport]: inboxDeliverableAt },
      });
      assert.equal(resB.lastReadSeq, issueSayTextOnly.inboxSeq);
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === issueB.id), false);
    } finally {
      await env.cleanup();
    }
  });

  it('preserves manualUnread against stale tabSeen replays while clearing on genuine new deliverable reads, and guards 0-deliverable / open-request issues', async () => {
    const env = await startClosedDeliverableKernel('leaf-closed-deliv-guards-');
    try {
      const created = await env.client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Manual unread and guard contract', assigneeId: 'agent1', ownerSignal: 'quiet' },
      });
      const reportPath = writeDeliverableFile(env.dir, created.id, 'audit.html');
      const post = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: created.id,
          ownerSignal: 'notify',
          payload: { text: `审计报告：![[${reportPath}]]` },
        },
      });
      await env.client.request({
        op: 'issue.update',
        issue: { id: created.id, status: 'done', closedBy: 'agent1', closeSummary: `见报告 ![[${reportPath}]]` },
      });
      const reportAt = queryMaxDeliverableAt(env.db.raw, reportPath);

      // 1. Owner marks manualUnread BEFORE reading the report; reading the report for the first time clears both
      await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: created.id,
        manualUnread: true,
      });
      const firstRead = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: created.id,
        tabSeen: { [reportPath]: reportAt },
      });
      assert.equal(firstRead.manualUnread, false);
      assert.equal(firstRead.lastReadSeq, post.inboxSeq);
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);

      // 2. Owner marks manualUnread AFTER reading the report; replaying the old `reportAt` timestamp must NOT clobber manualUnread
      await sleep(10);
      const markedUnread = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: created.id,
        manualUnread: true,
      });
      assert.equal(markedUnread.manualUnread, true);
      assert.ok(markedUnread.updatedAt > reportAt);

      const staleReplay = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: created.id,
        tabSeen: { [reportPath]: reportAt },
      });
      assert.equal(staleReplay.manualUnread, true);
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id && i.manualUnread), true);

      // A newer reading action (`tabSeen` timestamp > `markedUnread.updatedAt`) clears manualUnread
      const freshReadTs = markedUnread.updatedAt + 50;
      const freshRead = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: created.id,
        tabSeen: { [reportPath]: freshReadTs },
      });
      assert.equal(freshRead.manualUnread, false);
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);

      // 3. 0-deliverable pure-text closed unread issue: arbitrary tabSeen must NOT clear closedUnread
      const textOnly = await env.client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Pure text closed unread', assigneeId: 'agent1', ownerSignal: 'quiet' },
      });
      await env.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: textOnly.id,
          ownerSignal: 'notify',
          payload: { text: '纯文字结论，无交付文件' },
        },
      });
      await env.client.request({
        op: 'issue.update',
        issue: { id: textOnly.id, status: 'done', closedBy: 'agent1', closeSummary: '纯文字结单' },
      });
      const unrelatedSeen = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: textOnly.id,
        tabSeen: { 'deliverables/other/unrelated.html': Date.now() },
      });
      assert.equal(unrelatedSeen.lastReadSeq, 0);
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === textOnly.id && i.isUnread), true);

      // 4. Open `owner_requests` row blocks tabSeen auto-read
      const withOpenReq = await env.client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Closed with unresolved owner request row', assigneeId: 'agent1', ownerSignal: 'quiet' },
      });
      const reqReport = writeDeliverableFile(env.dir, withOpenReq.id, 'decision.html');
      const reqPost = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: withOpenReq.id,
          ownerSignal: 'notify',
          payload: { text: `待确认报告：![[${reqReport}]]` },
        },
      });
      await env.client.request({
        op: 'issue.update',
        issue: { id: withOpenReq.id, status: 'done', closedBy: 'agent1', closeSummary: `![[${reqReport}]]` },
      });
      const reqReportAt = queryMaxDeliverableAt(env.db.raw, reqReport);
      env.db.raw
        .prepare(
          `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at, resolved_at)
           VALUES (?, ?, 1, 'agent1', 'Need explicit reply', ?, NULL)`,
        )
        .run(reqPost.inboxSeq, withOpenReq.id, Date.now());

      const blockedByOpenReq = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: withOpenReq.id,
        tabSeen: { [reqReport]: reqReportAt },
      });
      assert.equal(blockedByOpenReq.lastReadSeq, 0);
      const reqMeta = JSON.parse(
        (env.db.raw.prepare(`SELECT meta FROM issues WHERE id = ?`).get(withOpenReq.id) as { meta: string }).meta,
      ) as Record<string, unknown>;
      assert.equal(reqMeta.closedUnread, true);
    } finally {
      await env.cleanup();
    }
  });

  it('clears closedUnread via bounded issue read without tabSeen, and re-enters pending ONLY on genuinely newer post-read replies or content-changed deliverables', async () => {
    const env = await startClosedDeliverableKernel('leaf-closed-issue-read-reentry-');
    try {
      const created = await env.client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Closed FYI issue read & re-entry', assigneeId: 'agent1', ownerSignal: 'quiet' },
      });
      const reportV1 = writeDeliverableFile(env.dir, created.id, 'report-v1.html', '<h1>V1</h1>');

      const reply1 = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: created.id,
          ownerSignal: 'notify',
          payload: { text: `结论报告已交付：![[${reportV1}]]` },
        },
      });
      await env.client.request({
        op: 'issue.update',
        issue: {
          id: created.id,
          body: `交付报告：![[${reportV1}]]`,
          status: 'done',
          closedBy: 'agent1',
          closeSummary: '已完成交付',
        },
      });

      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id && i.isUnread),
        true,
        'closed FYI issue must stay in pending before Owner opens it',
      );

      // 1. Reading the closed issue itself (bounded lastReadSeq + lastReadAt, NO tabSeen) clears closedUnread
      const readAt1 = Date.now();
      const afterRead1 = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: created.id,
        lastReadSeq: reply1.inboxSeq,
        lastReadAt: readAt1,
      });
      assert.equal(afterRead1.lastReadSeq, reply1.inboxSeq);
      assert.ok(afterRead1.lastReadAt >= readAt1);
      assert.deepEqual(afterRead1.tabSeen, {});
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);
      assert.equal(
        queryOwnerLeftRail(env.db.raw).recent.some((i) => i.id === created.id && !i.isUnread),
        true,
      );

      // 2. Touching mtime (identical content hash) + title-only update (or unchanged-body update)
      //    when the same deliverable is linked in both issue_say and body MUST NOT resurrect into pending
      await sleep(15);
      const futureTouch = new Date(Date.now() + 5_000);
      fs.utimesSync(reportV1, futureTouch, futureTouch);
      await env.client.request({
        op: 'issue.update',
        issue: { id: created.id, title: 'Closed FYI issue read & re-entry (renamed)' },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id),
        false,
        'title-only update after mtime touch must NOT resurrect closed issue into pending',
      );
      await env.client.request({
        op: 'issue.update',
        issue: { id: created.id, body: `交付报告：![[${reportV1}]]` },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id),
        false,
        'body update with touch-only identical SHA-256 hash must NOT resurrect closed issue into pending',
      );

      // 3A. Brand-new non-quiet AI reply on the already-closed issue re-enters pending
      const reply2 = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: created.id,
          ownerSignal: 'notify',
          payload: { text: '补充一条最新核查结论。' },
        },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some(
          (i) => i.id === created.id && i.isUnread && i.attentionKind === 'unread',
        ),
        true,
        'new user-facing AI reply on closed issue must re-enter pending',
      );

      // Reading the new reply collapses it back to recent without touching Artifacts
      await env.client.request({
        op: 'issue.owner_state',
        issueId: created.id,
        lastReadSeq: reply2.inboxSeq,
        lastReadAt: Date.now(),
      });
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);

      // 3B. Editing HTML on disk -> running backfillDeliverablesIfNeeded -> issue.update(body)
      //     must STILL detect the real SHA-256 change (never masked by backfill!) and enter pending
      await sleep(15);
      fs.writeFileSync(reportV1, '<h1>V1 Revised Content</h1>', 'utf8');
      backfillDeliverablesIfNeeded(env.db.raw, { forceScan: true });
      await sleep(15);
      await env.client.request({
        op: 'issue.update',
        issue: {
          id: created.id,
          body: `交付报告：![[${reportV1}]]`,
        },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some(
          (i) => i.id === created.id && i.isUnread && i.attentionKind === 'unread',
        ),
        true,
        'HTML edit followed by backfillDeliverablesIfNeeded + issue.update(body) must enter pending',
      );

      // Clear via bounded read
      await env.client.request({
        op: 'issue.owner_state',
        issueId: created.id,
        lastReadSeq: reply2.inboxSeq,
        lastReadAt: Date.now(),
      });
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);

      // 3C. Binary (.pdf) deliverable attached, read, then PDF bytes modified -> issue.update(body) -> enters pending
      await sleep(15);
      const pdfPath = path.join(env.dir, 'deliverables', created.id, 'deck.pdf');
      fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n1 0 obj << /Title (V1) >> endobj\n%%EOF\n'));
      await env.client.request({
        op: 'issue.update',
        issue: {
          id: created.id,
          body: `交付报告：![[${reportV1}]]\nPDF 简报：[[${pdfPath}]]`,
        },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id && i.isUnread),
        true,
        'newly attached PDF deliverable must enter pending',
      );

      // Read & collapse
      await env.client.request({
        op: 'issue.owner_state',
        issueId: created.id,
        lastReadSeq: reply2.inboxSeq,
        lastReadAt: Date.now(),
      });
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);

      // Modify PDF bytes in place -> issue.update(body) -> must detect SHA-256 change and enter pending
      await sleep(15);
      fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n1 0 obj << /Title (V2 Updated) >> endobj\n%%EOF\n'));
      await env.client.request({
        op: 'issue.update',
        issue: {
          id: created.id,
          body: `交付报告：![[${reportV1}]]\nPDF 简报：[[${pdfPath}]]`,
        },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some(
          (i) => i.id === created.id && i.isUnread && i.attentionKind === 'unread',
        ),
        true,
        'in-place .pdf binary modification + issue.update(body) must enter pending',
      );

      // 4. Terminal transition done -> cancelled -> done on a deliverable-only closed unread issue
      //    must preserve closedUnread = true
      await env.client.request({
        op: 'issue.update',
        issue: {
          id: created.id,
          status: 'cancelled',
          closedBy: 'agent1',
        },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id && i.isUnread),
        true,
        'done -> cancelled transition must preserve deliverable-only closedUnread',
      );
      await env.client.request({
        op: 'issue.update',
        issue: {
          id: created.id,
          status: 'done',
          closedBy: 'agent1',
        },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id && i.isUnread),
        true,
        'cancelled -> done transition must preserve deliverable-only closedUnread',
      );

      // Final bounded read collapses cleanly into recent
      const afterReadFinal = await env.client.request<IssueOwnerStateResult>({
        op: 'issue.owner_state',
        issueId: created.id,
        lastReadSeq: reply2.inboxSeq,
        lastReadAt: Date.now(),
      });
      assert.ok(afterReadFinal.lastReadAt > 0);
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);
      assert.equal(
        queryOwnerLeftRail(env.db.raw).recent.some((i) => i.id === created.id && !i.isUnread),
        true,
      );
    } finally {
      await env.cleanup();
    }
  });

  it('latches closedUnread when issue.close embeds a first-time deliverable ONLY in the close summary', async () => {
    const env = await startClosedDeliverableKernel('leaf-close-summary-deliv-');
    try {
      const created = await env.client.request<{ id: string }>({
        op: 'issue.create',
        issue: {
          title: 'Close summary first-time report',
          assigneeId: 'agent1',
          exposeToOwner: true,
          ownerSignal: 'quiet',
        },
      });
      // Mark read prior to close so 0 unread inbox messages exist
      await env.client.request({
        op: 'issue.owner_state',
        issueId: created.id,
        lastReadSeq: 0,
        lastReadAt: Date.now(),
      });
      await sleep(15);

      const closeReport = writeDeliverableFile(env.dir, created.id, 'close-only-report.html', '<h1>Close Summary Report</h1>');
      await env.client.request({
        op: 'issue.close',
        close: {
          issueId: created.id,
          status: 'done',
          closedBy: 'agent1',
          summary: `已完成全部核验，最终报告见 ![[${closeReport}]]`,
        },
      });

      const rail = queryOwnerLeftRail(env.db.raw);
      assert.equal(
        rail.pending.some((i) => i.id === created.id && i.isUnread && i.attentionKind === 'unread'),
        true,
        'closing an issue with a first-time deliverable in close summary must latch closedUnread and enter pending',
      );
    } finally {
      await env.cleanup();
    }
  });

  it('seeds missing pre-upgrade version_hash baselines on upgrade without mutating at, and detects > 32 MiB binary tail edits', async () => {
    const env = await startClosedDeliverableKernel('leaf-upgrade-tail-hash-');
    try {
      const created = await env.client.request<{ id: string }>({
        op: 'issue.create',
        issue: {
          title: 'Pre-upgrade baseline & large binary tail hash',
          assigneeId: 'agent1',
          exposeToOwner: true,
          ownerSignal: 'quiet',
        },
      });
      const reportPath = writeDeliverableFile(env.dir, created.id, 'legacy-report.html', '<h1>Legacy V1</h1>');
      await env.client.request({
        op: 'issue.update',
        issue: { id: created.id, body: `历史交付物：![[${reportPath}]]` },
      });
      await env.client.request({
        op: 'issue.close',
        close: { issueId: created.id, status: 'done', closedBy: 'agent1', summary: '已完结。' },
      });
      // Mark read so it settles out of pending
      await env.client.request({
        op: 'issue.owner_state',
        issueId: created.id,
        lastReadSeq: 0,
        lastReadAt: Date.now() + 1,
      });
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);

      // 1. Simulate pre-upgrade DB row with version_hash IS NULL
      const beforeRow = env.db.raw
        .prepare(`SELECT at, version_hash FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND file_path = ? LIMIT 1`)
        .get(created.id, reportPath) as { at: number; version_hash: string | null } | undefined;
      assert.ok(beforeRow && beforeRow.at > 0);
      env.db.raw
        .prepare(`UPDATE deliverables SET version_hash = NULL WHERE source_kind = 'issue' AND source_id = ?`)
        .run(created.id);

      reconcileCanonicalSchema(env.db.raw);

      const seededRow = env.db.raw
        .prepare(`SELECT at, version_hash FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND file_path = ? LIMIT 1`)
        .get(created.id, reportPath) as { at: number; version_hash: string | null } | undefined;
      assert.ok(seededRow?.version_hash && seededRow.version_hash.length === 64, 'upgrade reconciliation must populate version_hash');
      assert.equal(seededRow?.at, beforeRow.at, 'seeding version_hash baseline must NEVER mutate deliverables.at');
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id),
        false,
        'seeding version_hash baseline must NOT resurrect closed issue into pending',
      );

      // First post-upgrade real edit + issue.update(body) must IMMEDIATELY detect oldHash !== newHash
      await sleep(15);
      fs.writeFileSync(reportPath, '<h1>First Post-Upgrade Real Edit</h1>', 'utf8');
      await env.client.request({
        op: 'issue.update',
        issue: { id: created.id, body: `历史交付物：![[${reportPath}]]` },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id && i.isUnread),
        true,
        'very first real file edit after upgrade must immediately enter pending',
      );

      // Mark read again before testing > 32 MiB binary tail hash
      await env.client.request({
        op: 'issue.owner_state',
        issueId: created.id,
        lastReadSeq: 0,
        lastReadAt: Date.now() + 1,
      });
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);

      // 2. Large (> 32 MiB) sparse PDF: in-place edit near the end (same total byte size) must change hash and enter pending
      const bigPdfPath = path.join(env.dir, 'deliverables', created.id, 'large-deck.pdf');
      const totalSize = 33 * 1024 * 1024;
      const tailOffset = totalSize - 32;
      const writeBigPdf = (tailTag: string) => {
        const fd = fs.openSync(bigPdfPath, 'w');
        try {
          fs.ftruncateSync(fd, totalSize);
          fs.writeSync(fd, Buffer.from('%PDF-1.7\n'), 0, 9, 0);
          fs.writeSync(fd, Buffer.from(tailTag.padEnd(24, ' ')), 0, 24, tailOffset);
        } finally {
          fs.closeSync(fd);
        }
      };
      writeBigPdf('%%EOF-TAIL-VERSION-1');
      await sleep(15);
      await env.client.request({
        op: 'issue.update',
        issue: { id: created.id, body: `历史交付物：![[${reportPath}]]\n大文件：[[${bigPdfPath}]]` },
      });
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id && i.isUnread), true);

      // Mark read
      await env.client.request({
        op: 'issue.owner_state',
        issueId: created.id,
        lastReadSeq: 0,
        lastReadAt: Date.now() + 1,
      });
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);

      // Touch-only on > 32 MiB PDF keeps hash unchanged -> stays read
      const futureTouch = new Date(Date.now() + 5_000);
      fs.utimesSync(bigPdfPath, futureTouch, futureTouch);
      await env.client.request({
        op: 'issue.update',
        issue: { id: created.id, body: `历史交付物：![[${reportPath}]]\n大文件：[[${bigPdfPath}]]` },
      });
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);

      // In-place tail edit beyond 32 MiB (same exact byte size) -> hash MUST change and re-enter pending
      await sleep(15);
      writeBigPdf('%%EOF-TAIL-VERSION-2');
      assert.equal(fs.statSync(bigPdfPath).size, totalSize);
      await env.client.request({
        op: 'issue.update',
        issue: { id: created.id, body: `历史交付物：![[${reportPath}]]\n大文件：[[${bigPdfPath}]]` },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id && i.isUnread),
        true,
        'in-place tail edit beyond 32 MiB on binary PDF must change version_hash and enter pending',
      );

      // 3. Upgrade reconciliation refreshes legacy head-only hash on > 32 MiB PDFs without mutating `at`,
      //    so a subsequent no-op issue.update does NOT falsely re-enter pending
      await env.client.request({
        op: 'issue.owner_state',
        issueId: created.id,
        lastReadSeq: 0,
        lastReadAt: Date.now() + 1,
      });
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);

      const pdfBeforeUpgrade = env.db.raw
        .prepare(`SELECT at, version_hash FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND file_path = ? LIMIT 1`)
        .get(created.id, bigPdfPath) as { at: number; version_hash: string | null } | undefined;
      assert.ok(pdfBeforeUpgrade && pdfBeforeUpgrade.at > 0 && pdfBeforeUpgrade.version_hash);
      assert.ok(
        pdfBeforeUpgrade.version_hash.startsWith('ht1:'),
        '> 32 MiB deliverable version_hash must use ht1:<sha256hex> format',
      );
      const headHasher = crypto.createHash('sha256');
      const headFd = fs.openSync(bigPdfPath, 'r');
      try {
        const chunk = Buffer.allocUnsafe(64 * 1024);
        let remaining = 32 * 1024 * 1024;
        let offset = 0;
        while (remaining > 0) {
          const n = fs.readSync(headFd, chunk, 0, Math.min(chunk.length, remaining), offset);
          if (n <= 0) break;
          headHasher.update(chunk.subarray(0, n));
          offset += n;
          remaining -= n;
        }
      } finally {
        fs.closeSync(headFd);
      }
      const legacyHeadOnlyHash = `${headHasher.digest('hex')}:${totalSize}`;
      env.db.raw
        .prepare(`UPDATE deliverables SET version_hash = ? WHERE source_kind = 'issue' AND source_id = ? AND file_path = ?`)
        .run(legacyHeadOnlyHash, created.id, bigPdfPath);

      reconcileCanonicalSchema(env.db.raw);

      const pdfAfterUpgrade = env.db.raw
        .prepare(`SELECT at, version_hash FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND file_path = ? LIMIT 1`)
        .get(created.id, bigPdfPath) as { at: number; version_hash: string | null } | undefined;
      assert.equal(
        pdfAfterUpgrade?.version_hash,
        pdfBeforeUpgrade.version_hash,
        'reconcileCanonicalSchema must migrate matching legacy head-only > 32 MiB hash to ht1:<sha256hex>',
      );
      assert.equal(
        pdfAfterUpgrade?.at,
        pdfBeforeUpgrade.at,
        'migrating > 32 MiB deliverable hash must NEVER mutate deliverables.at',
      );

      await sleep(15);
      await env.client.request({
        op: 'issue.update',
        issue: { id: created.id, body: `历史交付物：![[${reportPath}]]\n大文件：[[${bigPdfPath}]]` },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id),
        false,
        'no-op issue.update after > 32 MiB hash upgrade reconciliation must stay out of pending',
      );

      // 3b. Real tail edit on > 32 MiB file BEFORE restart/reconcileCanonicalSchema -> MUST NOT be swallowed;
      //     subsequent same-body issue.update must detect the tail edit and re-enter pending
      await sleep(15);
      writeBigPdf('%%EOF-TAIL-VERSION-3');
      reconcileCanonicalSchema(env.db.raw);
      const pdfAfterRestart = env.db.raw
        .prepare(`SELECT version_hash FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND file_path = ? LIMIT 1`)
        .get(created.id, bigPdfPath) as { version_hash: string | null } | undefined;
      assert.equal(
        pdfAfterRestart?.version_hash,
        pdfBeforeUpgrade.version_hash,
        'reconcileCanonicalSchema must NEVER overwrite an existing ht1: hash on restart',
      );
      await env.client.request({
        op: 'issue.update',
        issue: { id: created.id, body: `历史交付物：![[${reportPath}]]\n大文件：[[${bigPdfPath}]]` },
      });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id && i.isUnread),
        true,
        'tail-edit > 32 MiB -> restart reconciliation -> same-body issue.update must re-enter pending',
      );

      // Mark read again before testing backfill catch-up
      await env.client.request({
        op: 'issue.owner_state',
        issueId: created.id,
        lastReadSeq: 0,
        lastReadAt: Date.now() + 1,
      });
      assert.equal(queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id), false);

      // 4. Non-destructive backfill catch-up preserves existing deliverables.at instead of clobbering with newer issues.updated_at
      const origReportRow = env.db.raw
        .prepare(`SELECT at, version_hash FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND file_path = ? LIMIT 1`)
        .get(created.id, reportPath) as { at: number; version_hash: string | null } | undefined;
      assert.ok(origReportRow && origReportRow.at > 0);
      const futureIssueUpdatedAt = origReportRow.at + 60_000;
      env.db.raw
        .prepare(`UPDATE issues SET updated_at = ? WHERE id = ?`)
        .run(futureIssueUpdatedAt, created.id);
      env.db.raw.prepare(`DELETE FROM deliverables_meta WHERE key = 'backfill_v1'`).run();
      backfillDeliverablesIfNeeded(env.db.raw);

      const reportAfterBackfill = env.db.raw
        .prepare(`SELECT at, version_hash FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND file_path = ? LIMIT 1`)
        .get(created.id, reportPath) as { at: number; version_hash: string | null } | undefined;
      assert.equal(
        reportAfterBackfill?.at,
        origReportRow.at,
        'backfill catch-up must preserve existing deliverables.at when version_hash did not change',
      );
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((i) => i.id === created.id),
        false,
        'backfill catch-up after issue.updated_at bump must NOT resurrect read closed issue into pending',
      );
    } finally {
      await env.cleanup();
    }
  });

  it('does not migrate a bare hash after an exact-32 MiB file grows across the restart boundary', async () => {
    const env = await startClosedDeliverableKernel('leaf-exact-32m-boundary-');
    try {
      const created = await env.client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Exact boundary hash migration', assigneeId: 'agent1', exposeToOwner: true, ownerSignal: 'quiet' },
      });
      const reportPath = path.join(env.dir, 'deliverables', created.id, 'boundary.bin');
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, Buffer.alloc(32 * 1024 * 1024, 0x61));
      const body = `边界文件：![[${reportPath}]]`;
      await env.client.request({ op: 'issue.update', issue: { id: created.id, body } });
      await env.client.request({
        op: 'issue.close',
        close: { issueId: created.id, status: 'done', closedBy: 'agent1', summary: '已完成。' },
      });
      await env.client.request({ op: 'issue.owner_state', issueId: created.id, lastReadSeq: 0, lastReadAt: Date.now() + 1 });

      const before = env.db.raw
        .prepare(`SELECT version_hash FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND file_path = ? LIMIT 1`)
        .get(created.id, reportPath) as { version_hash: string | null } | undefined;
      assert.ok(before?.version_hash && /^[0-9a-f]{64}$/.test(before.version_hash), 'exactly 32 MiB uses a bare SHA-256');

      fs.appendFileSync(reportPath, Buffer.from('grown past the boundary'));
      reconcileCanonicalSchema(env.db.raw);
      const afterRestart = env.db.raw
        .prepare(`SELECT version_hash FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND file_path = ? LIMIT 1`)
        .get(created.id, reportPath) as { version_hash: string | null } | undefined;
      assert.equal(afterRestart?.version_hash, before?.version_hash, 'restart migration must not treat the bare hash as oversized legacy data');

      await env.client.request({ op: 'issue.update', issue: { id: created.id, body } });
      assert.equal(
        queryOwnerLeftRail(env.db.raw).pending.some((item) => item.id === created.id && item.isUnread),
        true,
        'appending after an exact-32 MiB baseline must be detected as a real content edit',
      );
    } finally {
      await env.cleanup();
    }
  });
});
