import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { computeDeliverableCap, readDeliverablePageAsset } from '../src/deliverables.ts';
import { openDeliverablePageAssetStream } from '../src/deliverables/readers.ts';
import { GatewayServer } from '../src/index.ts';
import { resolveDeliverablePageStatePath } from '../src/routes/deliverables-page.ts';
import { fetchJson } from './helpers/http.ts';

type InboxRow = {
  seq: number;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  ref_id: string | null;
  payload: string;
  read_urgency: string;
}

describe('Deliverables /page/reply and /page/state parity', () => {
  let tmpDir: string;
  let workDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let settingsPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gateway: GatewayServer;
  let baseUrl: string;

  let htmlFileA: string;
  let htmlFileB: string;
  let issueHtmlFile: string;
  let exitedAuthorHtmlFile: string;

  const EDITOR_TOKEN = 'test-editor-token-2b';
  const OWNER_PASSPHRASE = 'test-owner-passphrase-2b';
  const OWNER_HEADERS = {
    Authorization: `Bearer ${OWNER_PASSPHRASE}`,
    'Content-Type': 'application/json',
  };
  const AUTH_HEADERS = {
    Authorization: `Bearer ${EDITOR_TOKEN}`,
    'Content-Type': 'application/json',
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-deliv-page-reply-'));
    workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');
    settingsPath = path.join(tmpDir, 'settings.json');

    htmlFileA = path.join(workDir, 'report-a.html');
    htmlFileB = path.join(workDir, 'report-b.html');
    issueHtmlFile = path.join(workDir, 'issue-form.html');
    exitedAuthorHtmlFile = path.join(workDir, 'exited-author.html');

    fs.writeFileSync(htmlFileA, '<!doctype html><html><body><h1>Report A</h1></body></html>\n');
    fs.writeFileSync(htmlFileB, '<!doctype html><html><body><h1>Report B</h1></body></html>\n');
    fs.writeFileSync(issueHtmlFile, '<!doctype html><html><body><h1>Issue Form</h1></body></html>\n');
    fs.writeFileSync(exitedAuthorHtmlFile, '<!doctype html><html><body><h1>Old Report</h1></body></html>\n');

    kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    kernelDb.inTransaction(() => {
      const insActor = kernelDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, 'idle', 'gemini-4-neon', '.', -1, 0, now);
      insActor.run('proj-alpha', 'worker', 'alpha', 'root', 'proj-alpha', 'idle', 'gemini-4-neon', '.', 10000, 0, now);
      insActor.run('worker-live', 'worker', 'worker-live', 'proj-alpha', 'proj-alpha', 'idle', 'gemini-4-neon', '.', 5000, 0, now);
      insActor.run('worker-done', 'worker', 'worker-done', 'proj-alpha', 'proj-alpha', 'exited', 'gemini-4-neon', '.', 5000, 0, now);

      // Seed deliverable origin for htmlFileA with 2 versions (two distinct messages)
      const insMsg = kernelDb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insMsg.run(
        'message101',
        'worker-live',
        'assistant',
        'message',
        `Draft v1 [[${htmlFileA}]]`,
        now - 2000,
        JSON.stringify({ to: 'user', kind: 'report' }),
      );
      insMsg.run(
        'message102',
        'worker-live',
        'assistant',
        'message',
        `Final v2 [[${htmlFileA}]]`,
        now - 1000,
        JSON.stringify({ to: 'user', kind: 'report' }),
      );
      // Seed deliverable origin whose author exited -> should route to proj-alpha
      insMsg.run(
        'message103',
        'worker-done',
        'assistant',
        'message',
        `Done report [[${exitedAuthorHtmlFile}]]`,
        now - 500,
        JSON.stringify({ to: 'user', kind: 'report' }),
      );

      // Seed an issue referencing issueHtmlFile in its body -> origin message is body:I42
      const insIssue = kernelDb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insIssue.run(
        'I42',
        42,
        'Review interactive form',
        `Please fill out [[${issueHtmlFile}]]`,
        'todo',
        2,
        'worker-live',
        now - 1500,
        now - 1500,
        JSON.stringify({}),
      );

      // Materialize authoritative deliverables table rows matching Kernel's live indexing
      const insDeliv = kernelDb.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
         VALUES (?, ?, ?, ?, ?, 'html', 'link', ?, ?, ?, ?, ?, ?, 0)`,
      );
      insDeliv.run('hist', 'message101', 0, htmlFileA, path.basename(htmlFileA), 'message101', 'worker-live', now - 2000, 1, 'Draft v1', now - 2000);
      insDeliv.run('hist', 'message102', 0, htmlFileA, path.basename(htmlFileA), 'message102', 'worker-live', now - 1000, 1, 'Final v2', now - 1000);
      insDeliv.run('hist', 'message103', 0, exitedAuthorHtmlFile, path.basename(exitedAuthorHtmlFile), 'message103', 'worker-done', now - 500, 1, 'Done report', now - 500);
      insDeliv.run('issue', 'I42', 0, issueHtmlFile, path.basename(issueHtmlFile), 'body:I42', 'proj-alpha', now - 1500, 0, 'Review interactive form', now - 1500);
    });

    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();

    gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      settingsPath,
      workFileRoots: [workDir],
      requireAuth: true,
      authPassphrase: OWNER_PASSPHRASE,
      editorToken: EDITOR_TOKEN,
      ssePollMs: 15,
      sseHeartbeatMs: 5000,
    });
    const addr = await gateway.start();
    baseUrl = addr.url;
  });

  afterEach(async () => {
    await gateway.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('POST /api/deliverables/:path/:v/page/reply', () => {
    const reply = (file: string, fields: Record<string, unknown>) =>
      fetchJson(`${baseUrl}/api/deliverables/${encodeURIComponent(file)}/1/page/reply`, {
        method: 'POST', headers: OWNER_HEADERS, body: JSON.stringify({ text: '决定 A', ...fields }),
      });

    it('closed issues accept follow-up replies and reopen automatically, including stale tabs and legacy links', async () => {
      const sent = { issueId: 'I42', clientMutationId: 'page-confirmed' };
      const original = await reply(issueHtmlFile, sent);
      assert.equal(original.status, 200);
      let userReplyCount = 1;
      for (const status of ['done', 'cancelled']) {
        for (const fields of [{}, { issueId: 'I42', clientMutationId: `page-stale-${status}` }]) {
          kernelDb.raw.prepare("UPDATE issues SET status = ? WHERE id = 'I42'").run(status);
          const reopened = await reply(issueHtmlFile, fields);
          assert.equal(reopened.status, 200);
          assert.equal(reopened.body.ok, true);
          assert.equal(kernelDb.raw.prepare("SELECT status FROM issues WHERE id = 'I42'").get()?.status, 'doing');
          userReplyCount += 1;
        }
        // A lost receipt must remain recoverable even after the assistant closes the issue again.
        kernelDb.raw.prepare("UPDATE issues SET status = ? WHERE id = 'I42'").run(status);
        assert.equal((await reply(issueHtmlFile, sent)).body.inboxSeq, original.body.inboxSeq);
        assert.equal(kernelDb.raw.prepare("SELECT status FROM issues WHERE id = 'I42'").get()?.status, status);
        assert.equal(kernelDb.raw.prepare("SELECT count(*) AS n FROM inbox WHERE sender_id='user'").get()?.n, userReplyCount);
      }
    });

    it('accepts explicit root routing and seen request sequences, while rejecting malformed values', async () => {
      const routed = await reply(issueHtmlFile, { issueId: 'I42', route: 'root', seenRequestSeqs: [1, 7] });
      assert.equal(routed.status, 200);
      const row = kernelDb.raw
        .prepare('SELECT target_actor_id FROM inbox WHERE seq = ?')
        .get(Number(routed.body.inboxSeq)) as { target_actor_id: string };
      assert.equal(row.target_actor_id, 'root');

      for (const fields of [
        { route: 'assignee' },
        { route: 1 },
        { seenRequestSeqs: null },
        { seenRequestSeqs: [0] },
        { seenRequestSeqs: [1.5] },
        { seenRequestSeqs: ['1'] },
      ]) {
        assert.equal((await reply(issueHtmlFile, fields)).status, 400);
      }
    });

    it('a mutation is durable across concurrent sends, inbox drain and reassignment', async () => {
      const mutation = { issueId: 'I42', clientMutationId: 'page-retry' };
      const [first, concurrent] = await Promise.all([reply(issueHtmlFile, mutation), reply(issueHtmlFile, mutation)]);
      assert.equal(first.status, 200);
      assert.equal(concurrent.body.inboxSeq, first.body.inboxSeq);
      assert.equal(first.body.clientMutationId, mutation.clientMutationId);
      kernelDb.raw.prepare('UPDATE inbox SET drained_at = ? WHERE seq = ?').run(Date.now(), Number(first.body.inboxSeq));
      kernelDb.raw.exec("UPDATE issues SET assignee_id = 'root' WHERE id = 'I42'");
      const retry = await reply(issueHtmlFile, mutation);
      assert.equal(retry.status, 200);
      assert.equal(retry.body.to, 'worker-live');
      assert.equal(retry.body.inboxSeq, first.body.inboxSeq);
      assert.equal((await reply(issueHtmlFile, { ...mutation, text: '决定 B' })).status, 409);
      assert.equal((await reply(issueHtmlFile, { ...mutation, cut: true })).status, 409);
      assert.equal((await reply(htmlFileA, { clientMutationId: mutation.clientMutationId })).status, 409);
      assert.equal(kernelDb.raw.prepare("SELECT count(*) AS n FROM inbox WHERE sender_id='user'").get()?.n, 1);
    });

    it('valid comment origins work, missing, ambiguous and changed issue bindings never fall through', async () => {
      const created = await fetchJson(baseUrl + '/api/issues', {
        method: 'POST', headers: OWNER_HEADERS,
        body: JSON.stringify({ id: 'I1', num: 1, title: 'Other issue', body: 'Other', assignee_id: 'root' }),
      });
      assert.equal(created.status, 201);
      const mutation = { issueId: 'I1', clientMutationId: 'page-target' };
      assert.equal((await reply(issueHtmlFile, mutation)).status, 409);
      assert.equal((await reply(issueHtmlFile, { issueId: null })).status, 409);
      const comment = await fetchJson(baseUrl + '/api/issues/I1/say', {
        method: 'POST', headers: OWNER_HEADERS, body: JSON.stringify({ text: `![[${issueHtmlFile}]]` }),
      });
      assert.equal(comment.status, 200);
      assert.equal((await reply(issueHtmlFile, {})).status, 409);
      const posted = await reply(issueHtmlFile, mutation);
      assert.equal(posted.status, 200);
      const row = kernelDb.raw.prepare('SELECT ref_id, payload FROM inbox WHERE seq = ?').get(Number(posted.body.inboxSeq))!;
      assert.equal(row.ref_id, 'I1');
      assert.equal(JSON.parse(String(row.payload)).about, 'inbox:' + (comment.body.input as { seq: number }).seq);
      assert.equal((await reply(issueHtmlFile, { ...mutation, issueId: 'I42' })).status, 409);
      kernelDb.raw.exec("UPDATE deliverables SET removed_from_source = 1 WHERE source_kind = 'issue' AND source_id = 'I1'");
      assert.equal((await reply(issueHtmlFile, { issueId: 'I1', clientMutationId: 'retired' })).status, 409);
      assert.equal(kernelDb.raw.prepare("SELECT count(*) AS n FROM inbox WHERE json_extract(payload,'$.text') = '决定 A'").get()?.n, 1);
    });

    it('non-issue replies also deduplicate, validate keys and retain the original recipient', async () => {
      for (const fields of [{ issueId: 42 }, { issueId: '' }, { issueId: 'I42?other' }, { clientMutationId: 1 },
        { clientMutationId: '  ' }, { clientMutationId: 'x'.repeat(513) }]) {
        assert.equal((await reply(htmlFileA, fields)).status, 400);
      }
      const mutation = { issueId: null, clientMutationId: 'non-issue' };
      const first = await reply(htmlFileA, mutation);
      assert.equal(first.status, 200);
      assert.equal((await reply(exitedAuthorHtmlFile, mutation)).status, 409);
      kernelDb.raw.exec("UPDATE actors SET status='exited' WHERE id='worker-live'");
      const retry = await reply(htmlFileA, mutation);
      assert.equal(retry.status, 200);
      assert.equal(retry.body.to, first.body.to);
      assert.equal(retry.body.inboxSeq, first.body.inboxSeq);
      assert.equal(kernelDb.raw.prepare("SELECT count(*) AS n FROM inbox WHERE sender_id='user'").get()?.n, 1);
    });

    it('enforces user auth, non-empty text, max length, and deliverable/version existence', async () => {
      const encoded = encodeURIComponent(htmlFileA);

      // 1. Unauthenticated -> 401
      const unauth = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello' }),
      });
      assert.equal(unauth.status, 401);

      // 1b. Editor session -> 403 FORBIDDEN (cannot impersonate Owner via page/reply)
      const editorReply = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/reply`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ text: 'editor attempt' }),
      });
      assert.equal(editorReply.status, 403);
      assert.equal(editorReply.body.code, 'FORBIDDEN');

      // 2. Empty / whitespace text -> 400
      const empty = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: '   \n\t  ' }),
      });
      assert.equal(empty.status, 400);

      // 3. Oversized text (> 20,000 chars, aligned with Console leaf.reply() bridge limit) -> 400
      const tooLong = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: 'a'.repeat(20_001) }),
      });
      assert.equal(tooLong.status, 400);
      assert.equal(tooLong.body.code, 'BAD_REQUEST');
      assert.equal(tooLong.body.maxChars, 20_000);
      assert.equal(tooLong.body.length, 20_001);

      // 4. Unknown deliverable file -> 404
      const unknownPath = encodeURIComponent(path.join(workDir, 'missing.html'));
      const notFoundFile = await fetchJson(`${baseUrl}/api/deliverables/${unknownPath}/1/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: 'valid reply' }),
      });
      assert.equal(notFoundFile.status, 404);

      // 5. Unknown / out-of-range version -> 404
      const badVersionHigh = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/99/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: 'valid reply' }),
      });
      assert.equal(badVersionHigh.status, 404);

      const badVersionZero = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/0/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: 'valid reply' }),
      });
      assert.equal(badVersionZero.status, 404);

      const badVersionNan = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/abc/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: 'valid reply' }),
      });
      assert.equal(badVersionNan.status, 404);

      // No inbox rows should have been written by any rejected request
      const rows = kernelDb.raw.prepare('SELECT * FROM inbox').all() as InboxRow[];
      assert.equal(rows.length, 0);
    });

    it('forwards reply to active author actor and falls back to project when author exited', async () => {
      // 1. Active author (worker-live)
      const encodedA = encodeURIComponent(htmlFileA);
      const resA = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/2/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: '  Looks good, ship option B  ', cut: false }),
      });
      assert.equal(resA.status, 200);
      assert.equal(resA.body.ok, true);
      assert.equal(resA.body.to, 'worker-live');
      assert.equal(typeof resA.body.input, 'string');
      assert.match(String(resA.body.input), /^inbox:\d+$/);
      assert.equal(typeof resA.body.inboxSeq, 'number');
      assert.equal(typeof resA.body.seq, 'number');
      const routedA = resA.body.routed as Record<string, unknown>;
      assert.equal(routedA.to, 'worker-live');
      assert.equal(routedA.why, 'author');
      assert.equal(routedA.author, 'worker-live');

      const inboxA = kernelDb.raw
        .prepare('SELECT * FROM inbox WHERE seq = ?')
        .get(resA.body.inboxSeq as number) as InboxRow;
      assert.ok(inboxA);
      assert.equal(inboxA.target_actor_id, 'worker-live');
      assert.equal(inboxA.sender_id, 'user');
      assert.equal(inboxA.kind, 'deliverable_reply');
      assert.equal(inboxA.ref_id, 'message102');
      assert.equal(inboxA.read_urgency, 'now');
      const payloadA = JSON.parse(inboxA.payload) as Record<string, unknown>;
      assert.equal(payloadA.text, 'Looks good, ship option B');
      assert.equal(payloadA.version, 2);
      assert.equal(payloadA.file, htmlFileA);

      // 2. Exited author (worker-done) -> falls back to project (proj-alpha)
      const encodedExited = encodeURIComponent(exitedAuthorHtmlFile);
      const resExited = await fetchJson(`${baseUrl}/api/deliverables/${encodedExited}/1/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: 'Follow up on old report' }),
      });
      assert.equal(resExited.status, 200);
      assert.equal(resExited.body.ok, true);
      assert.equal(resExited.body.to, 'proj-alpha');
      const routedExited = resExited.body.routed as Record<string, unknown>;
      assert.equal(routedExited.to, 'proj-alpha');
      assert.equal(routedExited.why, 'project');
      assert.equal(routedExited.author, 'worker-done');

      const inboxExited = kernelDb.raw
        .prepare('SELECT * FROM inbox WHERE seq = ?')
        .get(resExited.body.inboxSeq as number) as InboxRow;
      assert.equal(inboxExited.target_actor_id, 'proj-alpha');
      assert.equal(inboxExited.kind, 'deliverable_reply');
    });

    it('routes issue-body deliverable replies as issue_say to the issue target', async () => {
      const encodedIssue = encodeURIComponent(issueHtmlFile);
      const res = await fetchJson(`${baseUrl}/api/deliverables/${encodedIssue}/1/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: 'Approved with minor edits' }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.to, 'worker-live');
      assert.equal(res.body.issue, 'I42');
      assert.match(String(res.body.input), /^inbox:\d+$/);
      const routed = res.body.routed as Record<string, unknown>;
      assert.equal(routed.to, 'worker-live');
      assert.equal(routed.why, 'issue');

      const inboxRow = kernelDb.raw
        .prepare('SELECT * FROM inbox WHERE seq = ?')
        .get(res.body.inboxSeq as number) as InboxRow;
      assert.ok(inboxRow);
      assert.equal(inboxRow.target_actor_id, 'worker-live');
      assert.equal(inboxRow.sender_id, 'user');
      assert.equal(inboxRow.kind, 'issue_say');
      assert.equal(inboxRow.ref_id, 'I42');
      const payload = JSON.parse(inboxRow.payload) as Record<string, unknown>;
      assert.equal(payload.text, 'Approved with minor edits');
      assert.equal(payload.issueId, 'I42');
    });

    it('routes issue-comment deliverable replies (origin inbox:<seq>) to the owning issue and exposes them in GET /api/issues/I1', async () => {
      const commentHtmlFile = path.join(workDir, 'comment-report.html');
      fs.writeFileSync(commentHtmlFile, '<!doctype html><html><body><h1>Comment Report</h1></body></html>\n');

      // 1. Create issue I1 assigned to worker-live
      const created = await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({
          id: 'I1',
          num: 1,
          title: 'Review comment-shared deliverable',
          body: 'Initial issue description without deliverable',
          assignee_id: 'worker-live',
          created_by: 'root',
        }),
      });
      assert.equal(created.status, 201);

      // 2. Share HTML deliverable inside an issue comment (populates deliverables with message_id = inbox:<seq>)
      const commentRes = await fetchJson(`${baseUrl}/api/issues/I1/say`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: `请审阅方案对比：![[${commentHtmlFile}]]` }),
      });
      assert.equal(commentRes.status, 200);
      const commentInput = commentRes.body.input as Record<string, unknown>;
      const commentSeq = Number(commentInput?.seq);
      assert.ok(Number.isSafeInteger(commentSeq) && commentSeq > 0);

      // Warm GET /api/issues/I1 cache before submitting the standalone page reply
      const beforeDetail = await fetchJson(`${baseUrl}/api/issues/I1`, { headers: OWNER_HEADERS });
      assert.equal(beforeDetail.status, 200);

      // 3. Submit reply from standalone deliverable page
      const encodedCommentHtml = encodeURIComponent(commentHtmlFile);
      const replyText = '在交付物页面直接提交的批复：同意方案B';
      const replyRes = await fetchJson(`${baseUrl}/api/deliverables/${encodedCommentHtml}/1/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: replyText }),
      });
      assert.equal(replyRes.status, 200);
      assert.equal(replyRes.body.ok, true);
      assert.equal(replyRes.body.to, 'worker-live');
      assert.equal(replyRes.body.issue, 'I1');
      assert.match(String(replyRes.body.input), /^inbox:\d+$/);
      const routed = replyRes.body.routed as Record<string, unknown>;
      assert.equal(routed.to, 'worker-live');
      assert.equal(routed.why, 'issue');

      // 4. Verify persisted inbox row targets I1 as issue_say
      const inboxRow = kernelDb.raw
        .prepare('SELECT * FROM inbox WHERE seq = ?')
        .get(replyRes.body.inboxSeq as number) as InboxRow;
      assert.ok(inboxRow);
      assert.equal(inboxRow.target_actor_id, 'worker-live');
      assert.equal(inboxRow.sender_id, 'user');
      assert.equal(inboxRow.kind, 'issue_say');
      assert.equal(inboxRow.ref_id, 'I1');
      const payload = JSON.parse(inboxRow.payload) as Record<string, unknown>;
      assert.equal(payload.text, replyText);
      assert.equal(payload.issueId, 'I1');
      assert.match(String(payload.about), /^inbox:\d+$/);
      const originSeq = Number(String(payload.about).slice('inbox:'.length));
      const originCommentRow = kernelDb.raw
        .prepare('SELECT ref_id FROM inbox WHERE seq = ?')
        .get(originSeq) as { ref_id: string | null } | undefined;
      assert.equal(originCommentRow?.ref_id, 'I1');
      assert.equal(payload.source, 'deliverable_page_reply');

      // 5. Verify GET /api/issues/I1 immediately returns the reply (cache invalidated)
      const afterDetail = await fetchJson(`${baseUrl}/api/issues/I1`, { headers: OWNER_HEADERS });
      assert.equal(afterDetail.status, 200);
      const replies = (afterDetail.body.replies ?? []) as Array<Record<string, unknown>>;
      const matched = replies.find((r) => r.text === replyText);
      assert.ok(matched, `Expected page/reply text in GET /api/issues/I1 replies, got: ${JSON.stringify(replies)}`);
      assert.equal(matched.about, 'I1');

      // 6. Control: non-issue inbox deliverable (ref_id IS NULL) still routes as deliverable_reply
      const mainChatHtml = path.join(workDir, 'main-chat-report.html');
      fs.writeFileSync(mainChatHtml, '<!doctype html><html><body><h1>Main Chat Report</h1></body></html>\n');
      const now = Date.now();
      let mainInboxSeq = 0;
      kernelDb.inTransaction(() => {
        const info = kernelDb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at)
             VALUES ('user', 'worker-live', 'report', NULL, ?, ?, ?)`,
          )
          .run(JSON.stringify({ text: `主对话报告 ![[${mainChatHtml}]]` }), now, now);
        mainInboxSeq = Number(info.lastInsertRowid);
        kernelDb.raw
          .prepare(
            `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
             VALUES ('inbox', ?, 0, ?, ?, 'html', 'embed', ?, 'worker-live', ?, 1, '主对话报告', ?, 0)`,
          )
          .run(String(mainInboxSeq), mainChatHtml, path.basename(mainChatHtml), `inbox:${mainInboxSeq}`, now, now);
      });

      const mainReply = await fetchJson(`${baseUrl}/api/deliverables/${encodeURIComponent(mainChatHtml)}/1/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: '主对话交付物批复' }),
      });
      assert.equal(mainReply.status, 200);
      assert.equal(mainReply.body.issue, undefined);
      assert.equal((mainReply.body.routed as Record<string, unknown>).why, 'author');
      const mainReplyRow = kernelDb.raw
        .prepare('SELECT * FROM inbox WHERE seq = ?')
        .get(mainReply.body.inboxSeq as number) as InboxRow;
      assert.equal(mainReplyRow.kind, 'deliverable_reply');
      assert.equal(mainReplyRow.ref_id, `inbox:${mainInboxSeq}`);
    });
  });

  describe('GET & PUT /api/deliverables/:path/:v/page/state', () => {
    it('private draft state is not visible to an editor or a different signed-in session', async () => {
      const page = baseUrl + '/api/deliverables/' + encodeURIComponent(issueHtmlFile) + '/1/page';
      async function login() {
        const res = await fetch(baseUrl + '/api/session', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Origin: baseUrl },
          body: JSON.stringify({ passphrase: OWNER_PASSPHRASE }),
        });
        assert.equal(res.status, 200);
        return res.headers.get('set-cookie')!.split(';')[0]!;
      }
      const session = await login();
      const view = await fetch(page + '?standalone=1&issueId=I42', { headers: { Cookie: session } });
      const cookie = view.headers.get('set-cookie')!.split(';')[0]!;
      const epoch = String(kernelDb.raw.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch'").get()!.val);
      const url = page + '/state?part=draft&issueId=I42';
      const headers = { Cookie: session + '; ' + cookie, 'X-Leaf-Draft': epoch, 'Content-Type': 'application/json', Origin: baseUrl };
      const put = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({ raw: '待确认', revision: 1 }) });
      assert.equal(put.status, 200);
      assert.equal((await fetchJson(url, { headers })).body.state.raw, '待确认');
      // Without trustProxy enabled, spoofed forwarding headers fail closed (403)
      const untrustedForwardedPut = await fetch(url, {
        method: 'PUT',
        headers: {
          ...headers,
          Origin: `https://${new URL(baseUrl).host}`,
          'X-Forwarded-Host': new URL(baseUrl).host,
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ raw: '未授信代理草稿', revision: 2 }),
      });
      assert.equal(untrustedForwardedPut.status, 403);
      const editor = { ...headers, ...AUTH_HEADERS, Cookie: cookie };
      assert.equal((await fetch(url, { headers: editor })).status, 403);
      const other = { ...headers, Cookie: await login() + '; ' + cookie };
      assert.equal((await fetchJson(url, { headers: other })).body.state, null);

      // Behind a trusted loopback HTTPS reverse proxy, standalone draft PUT/GET succeeds
      const proxyGw = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        settingsPath,
        workFileRoots: [workDir],
        requireAuth: true,
        authPassphrase: OWNER_PASSPHRASE,
        editorToken: EDITOR_TOKEN,
        trustProxy: 'loopback',
        ssePollMs: 15,
        sseHeartbeatMs: 5000,
      });
      const proxyAddr = await proxyGw.start();
      try {
        const proxyOrigin = 'https://leaf.example.test';
        const proxyHost = 'leaf.example.test';
        const loginRes = await fetch(`${proxyAddr.url}/api/session`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: proxyAddr.url,
          },
          body: JSON.stringify({ passphrase: OWNER_PASSPHRASE }),
        });
        assert.equal(loginRes.status, 200);
        const proxySession = loginRes.headers.get('set-cookie')!.split(';')[0]!;
        const proxyPage = `${proxyAddr.url}/api/deliverables/${encodeURIComponent(issueHtmlFile)}/1/page`;
        const proxyView = await fetch(`${proxyPage}?standalone=1&issueId=I42`, {
          headers: {
            Cookie: proxySession,
            'X-Forwarded-Host': proxyHost,
            'X-Forwarded-Proto': 'https',
          },
        });
        const proxyDraftCookie = proxyView.headers.get('set-cookie')!.split(';')[0]!;
        const proxyStateUrl = `${proxyPage}/state?part=draft&issueId=I42`;
        const proxyHeaders = {
          Cookie: `${proxySession}; ${proxyDraftCookie}`,
          'X-Leaf-Draft': epoch,
          'Content-Type': 'application/json',
          Origin: proxyOrigin,
          'X-Forwarded-Host': proxyHost,
          'X-Forwarded-Proto': 'https',
        };
        const forwardedPut = await fetch(proxyStateUrl, {
          method: 'PUT',
          headers: proxyHeaders,
          body: JSON.stringify({ raw: '反向代理草稿', revision: 2 }),
        });
        assert.equal(forwardedPut.status, 200);
        assert.equal((await fetchJson(proxyStateUrl, { headers: proxyHeaders })).body.state.raw, '反向代理草稿');
      } finally {
        await proxyGw.close();
      }
    });

    it('enforces read/user auth and validates JSON, payload shape, part, size, and existence', async () => {
      const encoded = encodeURIComponent(htmlFileA);

      // 1. Unauthenticated GET & PUT -> 401
      const unauthGet = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/state`);
      assert.equal(unauthGet.status, 401);
      const unauthPut = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/state`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: { a: 1 } }),
      });
      assert.equal(unauthPut.status, 401);

      // 2. Malformed JSON -> 400
      const badJsonRes = await fetch(`${baseUrl}/api/deliverables/${encoded}/1/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: '{not-valid-json',
      });
      assert.equal(badJsonRes.status, 400);

      // 3. Non-object state (array / primitive / missing) -> 400
      const arrayState = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ state: [1, 2, 3] }),
      });
      assert.equal(arrayState.status, 400);

      const nullState = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ state: null }),
      });
      assert.equal(nullState.status, 400);

      // 4. Invalid part -> 400
      const badPartPut = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ part: 'unknown', state: { x: 1 } }),
      });
      assert.equal(badPartPut.status, 400);

      const badPartGet = await fetchJson(
        `${baseUrl}/api/deliverables/${encoded}/1/page/state?part=unknown`,
        { headers: { Authorization: `Bearer ${EDITOR_TOKEN}` } },
      );
      assert.equal(badPartGet.status, 400);

      // 5. Extra unexpected keys -> 400
      const extraKeys = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ state: { ok: true }, extra: 'nope' }),
      });
      assert.equal(extraKeys.status, 400);

      // 6. Oversized state (> 32 KiB) -> 413
      const oversized = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/1/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ state: { big: 'x'.repeat(33 * 1024) } }),
      });
      assert.equal(oversized.status, 413);

      // 7. Unknown deliverable / version -> 404
      const missingEncoded = encodeURIComponent(path.join(workDir, 'nope.html'));
      const missingGet = await fetchJson(`${baseUrl}/api/deliverables/${missingEncoded}/1/page/state`, {
        headers: { Authorization: `Bearer ${EDITOR_TOKEN}` },
      });
      assert.equal(missingGet.status, 404);

      const badVerGet = await fetchJson(`${baseUrl}/api/deliverables/${encoded}/99/page/state`, {
        headers: { Authorization: `Bearer ${EDITOR_TOKEN}` },
      });
      assert.equal(badVerGet.status, 404);
    });

    it('persists, isolates state per deliverable version/issue/part, enforces revision CAS, and survives Gateway restarts', async () => {
      const encodedA = encodeURIComponent(htmlFileA);
      const encodedB = encodeURIComponent(htmlFileB);
      const readHeaders = { Authorization: `Bearer ${EDITOR_TOKEN}` };

      // Initially null
      const initial = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/1/page/state`, {
        headers: readHeaders,
      });
      assert.equal(initial.status, 200);
      assert.deepEqual(initial.body, { ok: true, state: null });

      // Save v1 page state with revision 1
      const putV1 = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/1/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ state: { draft: 'v1 answer', count: 1 }, revision: 1 }),
      });
      assert.equal(putV1.status, 200);
      assert.deepEqual(putV1.body, { ok: true, state: { draft: 'v1 answer', count: 1 }, revision: 1 });

      // Reading v2 is isolated from v1 (different deliverable version)
      const getV2Isolated = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/2/page/state`, {
        headers: readHeaders,
      });
      assert.deepEqual(getV2Isolated.body, { ok: true, state: null });

      // Updating v2 stores independent v2 state
      const putV2 = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/2/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ state: { draft: 'v2 answer', count: 2 }, revision: 1 }),
      });
      assert.equal(putV2.status, 200);
      assert.deepEqual(putV2.body, { ok: true, state: { draft: 'v2 answer', count: 2 }, revision: 1 });

      // Stale revision on v1 returns 409 CONFLICT with currentRevision & state
      const staleV1 = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/1/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ state: { draft: 'stale overwrite' }, revision: 1 }),
      });
      assert.equal(staleV1.status, 409);
      assert.deepEqual(staleV1.body, {
        ok: false,
        code: 'CONFLICT',
        error: 'Stale page state revision',
        currentRevision: 1,
        state: { draft: 'v1 answer', count: 1 },
      });

      // Advancing v1 to revision 2 succeeds
      const putV1Rev2 = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/1/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ state: { draft: 'v1 updated', count: 3 }, revision: 2 }),
      });
      assert.equal(putV1Rev2.status, 200);
      assert.deepEqual(putV1Rev2.body, { ok: true, state: { draft: 'v1 updated', count: 3 }, revision: 2 });

      // Save v1 fields part (isolated from page part)
      const putFields = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/1/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ part: 'fields', state: { q1: 'yes', notes: 'saved' } }),
      });
      assert.equal(putFields.status, 200);

      // Save report B v1 state (isolated from report A)
      const putB = await fetchJson(`${baseUrl}/api/deliverables/${encodedB}/1/page/state`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ state: { other: true } }),
      });
      assert.equal(putB.status, 200);

      // Issue-scoped isolation (?issueId=I10 vs ?issueId=I11)
      const putIssue10 = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/1/page/state?issueId=I10`, {
        method: 'PUT',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ state: { issueScoped: 10 }, revision: 1 }),
      });
      assert.equal(putIssue10.status, 200);
      const getIssue11 = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/1/page/state?issueId=I11`, {
        headers: readHeaders,
      });
      assert.deepEqual(getIssue11.body, { ok: true, state: null });

      // Read back before restart
      const getV1 = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/1/page/state`, {
        headers: readHeaders,
      });
      assert.deepEqual(getV1.body, { ok: true, state: { draft: 'v1 updated', count: 3 }, revision: 2 });

      const getV2 = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/2/page/state`, {
        headers: readHeaders,
      });
      assert.deepEqual(getV2.body, { ok: true, state: { draft: 'v2 answer', count: 2 }, revision: 1 });

      const getFields = await fetchJson(
        `${baseUrl}/api/deliverables/${encodedA}/1/page/state?part=fields`,
        { headers: readHeaders },
      );
      assert.deepEqual(getFields.body, { ok: true, state: { q1: 'yes', notes: 'saved' } });

      const getB = await fetchJson(`${baseUrl}/api/deliverables/${encodedB}/1/page/state`, {
        headers: readHeaders,
      });
      assert.deepEqual(getB.body, { ok: true, state: { other: true } });

      // Restart Gateway against the same data dir and verify persistence on disk
      await gateway.close();
      gateway = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        settingsPath,
        workFileRoots: [workDir],
        requireAuth: true,
        authPassphrase: OWNER_PASSPHRASE,
        editorToken: EDITOR_TOKEN,
        ssePollMs: 15,
        sseHeartbeatMs: 5000,
      });
      const restarted = await gateway.start();
      baseUrl = restarted.url;

      const afterRestartV1 = await fetchJson(`${baseUrl}/api/deliverables/${encodedA}/1/page/state`, {
        headers: readHeaders,
      });
      assert.equal(afterRestartV1.status, 200);
      assert.deepEqual(afterRestartV1.body, { ok: true, state: { draft: 'v1 updated', count: 3 }, revision: 2 });

      const afterRestartFieldsV1 = await fetchJson(
        `${baseUrl}/api/deliverables/${encodedA}/1/page/state?part=fields`,
        { headers: readHeaders },
      );
      assert.equal(afterRestartFieldsV1.status, 200);
      assert.deepEqual(afterRestartFieldsV1.body, { ok: true, state: { q1: 'yes', notes: 'saved' } });
    });

    it('enforces checkIssueDbEpoch on POST /api/deliverables/:path/:v/page/reply when dbEpoch or X-Leaf-DB-Epoch is provided', async () => {
      const encodedIssue = encodeURIComponent(issueHtmlFile);
      const bootRes = await fetchJson<{ dbEpoch?: string }>(`${baseUrl}/api/bootstrap`, { headers: OWNER_HEADERS });
      assert.equal(bootRes.status, 200);
      const currentEpoch = bootRes.body.dbEpoch;
      assert.ok(typeof currentEpoch === 'string' && currentEpoch.length > 0);

      const beforeCount = (kernelDb.raw.prepare('SELECT COUNT(*) AS cnt FROM inbox').get() as { cnt: number }).cnt;

      // 1. Stale dbEpoch in body -> 409 DB_EPOCH_MISMATCH without persisting inbox row
      const staleBody = await fetchJson<{ ok: boolean; code: string }>(`${baseUrl}/api/deliverables/${encodedIssue}/1/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: 'stale reply', issueId: 'I42', dbEpoch: 'stale-epoch-1' }),
      });
      assert.equal(staleBody.status, 409);
      assert.equal(staleBody.body.code, 'DB_EPOCH_MISMATCH');

      // 2. Stale X-Leaf-DB-Epoch header -> 409 DB_EPOCH_MISMATCH
      const staleHeader = await fetchJson<{ ok: boolean; code: string }>(`${baseUrl}/api/deliverables/${encodedIssue}/1/page/reply`, {
        method: 'POST',
        headers: { ...OWNER_HEADERS, 'X-Leaf-DB-Epoch': 'stale-epoch-2' },
        body: JSON.stringify({ text: 'stale header reply', issueId: 'I42' }),
      });
      assert.equal(staleHeader.status, 409);
      assert.equal(staleHeader.body.code, 'DB_EPOCH_MISMATCH');

      // 3. Conflicting header vs body dbEpoch -> 409 DB_EPOCH_MISMATCH
      const conflict = await fetchJson<{ ok: boolean; code: string }>(`${baseUrl}/api/deliverables/${encodedIssue}/1/page/reply`, {
        method: 'POST',
        headers: { ...OWNER_HEADERS, 'X-Leaf-DB-Epoch': currentEpoch },
        body: JSON.stringify({ text: 'conflict reply', issueId: 'I42', dbEpoch: 'other-epoch' }),
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.code, 'DB_EPOCH_MISMATCH');

      // 4. Malformed empty dbEpoch -> 400 INVALID_ARGUMENT
      const emptyEpoch = await fetchJson<{ ok: boolean; code: string }>(`${baseUrl}/api/deliverables/${encodedIssue}/1/page/reply`, {
        method: 'POST',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ text: 'empty epoch reply', issueId: 'I42', dbEpoch: '  ' }),
      });
      assert.equal(emptyEpoch.status, 400);
      assert.equal(emptyEpoch.body.code, 'INVALID_ARGUMENT');

      const afterRejectedCount = (kernelDb.raw.prepare('SELECT COUNT(*) AS cnt FROM inbox').get() as { cnt: number }).cnt;
      assert.equal(afterRejectedCount, beforeCount, 'Rejected epoch-mismatched replies must not insert inbox rows');

      // 5. Matching current dbEpoch in body + header -> 200 OK
      const valid = await fetchJson<{ ok: boolean; issue?: string }>(`${baseUrl}/api/deliverables/${encodedIssue}/1/page/reply`, {
        method: 'POST',
        headers: { ...OWNER_HEADERS, 'X-Leaf-DB-Epoch': currentEpoch },
        body: JSON.stringify({ text: 'current epoch reply', issueId: 'I42', dbEpoch: currentEpoch }),
      });
      assert.equal(valid.status, 200);
      assert.equal(valid.body.ok, true);
      assert.equal(valid.body.issue, 'I42');
    });
  });
});

describe('R1-G2 Issues approval guards & Deliverables RFC 6266 / cap / rate-limit / state sharing', () => {
  let tmpDir: string;
  let workDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let settingsPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gateway: GatewayServer;
  let baseUrl: string;

  let htmlFile: string;
  let chineseMdFile: string;
  let chineseHtmlFile: string;
  let chineseTxtFile: string;

  const OWNER_PASSPHRASE = 'r1-g2-owner-passphrase';
  const EDITOR_TOKEN = 'r1-g2-editor-token';
  const SESSION_SECRET = 'r1-g2-session-secret-0123456789abcdef';

  const OWNER_JSON_HEADERS = {
    Authorization: `Bearer ${OWNER_PASSPHRASE}`,
    'Content-Type': 'application/json',
  };
  const EDITOR_JSON_HEADERS = {
    Authorization: `Bearer ${EDITOR_TOKEN}`,
    'Content-Type': 'application/json',
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r1-g2-'));
    workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');
    settingsPath = path.join(tmpDir, 'settings.json');

    htmlFile = path.join(workDir, 'interactive.html');
    chineseMdFile = path.join(workDir, '交付报告.md');
    chineseHtmlFile = path.join(workDir, '交付报告.html');
    chineseTxtFile = path.join(workDir, '未命名附件.txt');

    fs.writeFileSync(htmlFile, '<!doctype html><html><body><h1>Interactive</h1></body></html>\n');
    fs.writeFileSync(chineseMdFile, '# 交付报告\n\n内容正常。\n');
    fs.writeFileSync(chineseHtmlFile, '<!doctype html><html><body><h1>交付报告</h1></body></html>\n');
    fs.writeFileSync(chineseTxtFile, '你好，世界！\n');

    kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    kernelDb.inTransaction(() => {
      const insActor = kernelDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, 'idle', 'gemini-4-neon', '.', -1, 0, now);
      insActor.run('proj-r1', 'worker', 'proj-r1', 'root', 'proj-r1', 'idle', 'gemini-4-neon', '.', 10000, 0, now);
      insActor.run('worker-r1', 'worker', 'worker-r1', 'proj-r1', 'proj-r1', 'idle', 'gemini-4-neon', '.', 5000, 0, now);

      // Seed 2 deliverable versions for htmlFile so v1 and v2 are both valid
      const insMsg = kernelDb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insMsg.run(
        'message201',
        'worker-r1',
        'assistant',
        'message',
        `Draft v1 [[${htmlFile}]]`,
        now - 2000,
        JSON.stringify({ to: 'user', kind: 'report' }),
      );
      insMsg.run(
        'message202',
        'worker-r1',
        'assistant',
        'message',
        `Final v2 [[${htmlFile}]]`,
        now - 1000,
        JSON.stringify({ to: 'user', kind: 'report' }),
      );
      const insDeliv = kernelDb.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
         VALUES ('hist', ?, 0, ?, ?, 'html', 'link', ?, 'worker-r1', ?, 1, ?, ?, 0)`,
      );
      insDeliv.run('message201', htmlFile, path.basename(htmlFile), 'message201', now - 2000, 'Draft v1', now - 2000);
      insDeliv.run('message202', htmlFile, path.basename(htmlFile), 'message202', now - 1000, 'Final v2', now - 1000);
    });

    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();

    gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      settingsPath,
      workFileRoots: [workDir],
      requireAuth: true,
      authPassphrase: OWNER_PASSPHRASE,
      editorToken: EDITOR_TOKEN,
      sessionSecret: SESSION_SECRET,
      ssePollMs: 15,
      sseHeartbeatMs: 5000,
    });
    const addr = await gateway.start();
    baseUrl = addr.url;
  });

  afterEach(async () => {
    await gateway.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. Blocks non-owner PUT tampering with title, body, result, or stage on a pending-approval issue (403 FORBIDDEN)', async () => {
    // Owner creates a pending-approval issue
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: OWNER_JSON_HEADERS,
      body: JSON.stringify({
        id: 'I-pend-1',
        num: 501,
        title: 'Approve prod deploy',
        body: 'Original approval details',
        assignee_id: 'root', created_by: 'user',
        stage: 'doing',
      }),
    });
    assert.equal(created.status, 201);

    // Non-owner (editor) attempts to tamper with title, body, result, stage (top-level and via meta) -> 403 FORBIDDEN
    const tamperPayloads: Array<Record<string, unknown>> = [
      { title: 'Tampered title' },
      { body: 'Tampered body' },
      { result: 'Forged approved result' },
      { stage: 'approved' },
      { meta: { result: 'Forged meta result' } },
      { meta: { stage: 'done' } },
    ];
    for (const payload of tamperPayloads) {
      const res = await fetchJson(`${baseUrl}/api/issues/I-pend-1`, {
        method: 'PUT',
        headers: EDITOR_JSON_HEADERS,
        body: JSON.stringify(payload),
      });
      assert.equal(
        res.status,
        403,
        `Expected 403 for editor tamper payload ${JSON.stringify(payload)}, got ${res.status}`,
      );
      assert.equal(res.body.code, 'FORBIDDEN');
    }

    // Verify issue content remained untouched
    const detail = await fetchJson(`${baseUrl}/api/issues/I-pend-1`, {
      headers: { Authorization: `Bearer ${OWNER_PASSPHRASE}` },
    });
    assert.equal(detail.status, 200);
    const issue = detail.body.issue as Record<string, unknown>;
    assert.equal(issue.title, 'Approve prod deploy');
    assert.equal(issue.body, 'Original approval details');
    assert.equal((issue.meta as Record<string, unknown>).stage, 'doing');
    assert.equal((issue.meta as Record<string, unknown>).result, undefined);

    // Owner CAN legitimately edit title, body, result, stage on pending-approval issue
    const ownerEdit = await fetchJson(`${baseUrl}/api/issues/I-pend-1`, {
      method: 'PUT',
      headers: OWNER_JSON_HEADERS,
      body: JSON.stringify({
        title: 'Owner updated title',
        body: 'Owner updated body',
        result: 'Owner note',
        stage: 'final-check',
      }),
    });
    assert.equal(ownerEdit.status, 200);

    // Normal non-approval issue edits by editor still work
    const normalCreated = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: OWNER_JSON_HEADERS,
      body: JSON.stringify({
        id: 'I-norm-1',
        num: 502,
        title: 'Normal task', created_by: 'worker-r1',
        body: 'Task body',
        assignee_id: 'worker-r1',
      }),
    });
    assert.equal(normalCreated.status, 201);

    const editorNormalEdit = await fetchJson(`${baseUrl}/api/issues/I-norm-1`, {
      method: 'PUT',
      headers: EDITOR_JSON_HEADERS,
      body: JSON.stringify({
        title: 'Editor updated normal task',
        body: 'Updated body',
        result: 'Completed',
        stage: 'done',
      }),
    });
    assert.equal(editorNormalEdit.status, 200);
  });

  it('2. Blocks non-owner PUT and POST /reopen from reopening an owner-assigned closed issue (403 FORBIDDEN)', async () => {
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: OWNER_JSON_HEADERS,
      body: JSON.stringify({
        id: 'I-appr-1',
        num: 503,
        title: 'Budget signoff',
        assignee_id: 'root', created_by: 'user',
        meta: { created_by: 'worker-r1' },
      }),
    });
    assert.equal(created.status, 201);

    // Owner closes the owner-assigned issue
    const closed = await fetchJson(`${baseUrl}/api/issues/I-appr-1/close`, {
      method: 'POST',
      headers: OWNER_JSON_HEADERS,
      body: JSON.stringify({ reason: 'done', result: 'Signed off' }),
    });
    assert.equal(closed.status, 200);
    assert.equal((closed.body.issue as Record<string, unknown>).status, 'done');

    // Non-owner attempts to reopen via PUT status/state -> 403 FORBIDDEN
    for (const payload of [{ status: 'todo' }, { state: 'todo' }, { status: 'doing' }]) {
      const res = await fetchJson(`${baseUrl}/api/issues/I-appr-1`, {
        method: 'PUT',
        headers: EDITOR_JSON_HEADERS,
        body: JSON.stringify(payload),
      });
      assert.equal(
        res.status,
        403,
        `Expected 403 for editor reopen PUT ${JSON.stringify(payload)}, got ${res.status}`,
      );
      assert.equal(res.body.code, 'FORBIDDEN');
    }

    // Non-owner attempts to reopen via POST /reopen -> 403 FORBIDDEN
    const reopenVerb = await fetchJson(`${baseUrl}/api/issues/I-appr-1/reopen`, {
      method: 'POST',
      headers: EDITOR_JSON_HEADERS,
      body: JSON.stringify({}),
    });
    assert.equal(reopenVerb.status, 403);
    assert.equal(reopenVerb.body.code, 'FORBIDDEN');

    // Owner CAN reopen an approved closed issue
    const ownerReopen = await fetchJson(`${baseUrl}/api/issues/I-appr-1`, {
      method: 'PUT',
      headers: OWNER_JSON_HEADERS,
      body: JSON.stringify({ state: 'todo' }),
    });
    assert.equal(ownerReopen.status, 200);
    assert.equal((ownerReopen.body.issue as Record<string, unknown>).status, 'todo');
  });

  it('3. Deliverable /raw download with Chinese filenames returns 200 with RFC 6266 ASCII filename= and filename*=UTF-8 headers', async () => {
    const readHeaders = { Authorization: `Bearer ${EDITOR_TOKEN}` };

    // Active MIME (HTML) with Chinese filename -> attachment with RFC 6266 (previously threw ERR_INVALID_CHAR 500)
    const htmlRes = await fetch(
      `${baseUrl}/api/deliverables/${encodeURIComponent(chineseHtmlFile)}/1/raw`,
      { headers: readHeaders },
    );
    assert.equal(htmlRes.status, 200);
    const htmlCd = htmlRes.headers.get('content-disposition') ?? '';
    assert.match(htmlCd, /^attachment;\s*filename="[\x20-\x7e]+"/);
    assert.ok(
      htmlCd.includes(`filename*=UTF-8''${encodeURIComponent('交付报告.html')}`),
      `Expected RFC 5987 header for 交付报告.html, got: ${htmlCd}`,
    );

    // Non-active MIME (Markdown & TXT) with ?download=1 and Chinese filenames -> 200 + RFC 6266
    for (const [filePath, fileName] of [
      [chineseMdFile, '交付报告.md'],
      [chineseTxtFile, '未命名附件.txt'],
    ] as const) {
      const dlRes = await fetch(
        `${baseUrl}/api/deliverables/${encodeURIComponent(filePath)}/1/raw?download=1`,
        { headers: readHeaders },
      );
      assert.equal(dlRes.status, 200, `Expected 200 for ${fileName}`);
      const cd = dlRes.headers.get('content-disposition') ?? '';
      assert.match(cd, /^attachment;\s*filename="[\x20-\x7e]+"/);
      assert.ok(
        cd.includes(`filename*=UTF-8''${encodeURIComponent(fileName)}`),
        `Expected RFC 5987 header for ${fileName}, got: ${cd}`,
      );
    }
  });

  it('4. page/reply & page/state enforce ?cap= verification (403), strict payload validation (400), rate limiting (429), and cross-version state sharing', async () => {
    const encoded = encodeURIComponent(htmlFile);
    const readHeaders = { Authorization: `Bearer ${EDITOR_TOKEN}` };
    const fetchPageCap = async (version: number, headers: Record<string, string>): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/deliverables/${encoded}/${version}/page`, { headers });
      assert.equal(res.status, 200);
      const html = await res.text();
      const match = /<base href="\/api\/deliverables\/[^/]+\/\d+\/page\/([A-Za-z0-9._-]+)\/">/.exec(html);
      assert.ok(match?.[1], 'Expected signed cap in /page <base href>');
      return match[1];
    };
    const ownerCapV1 = await fetchPageCap(1, { Authorization: `Bearer ${OWNER_PASSPHRASE}` });
    const editorCapV1 = await fetchPageCap(1, readHeaders);
    const editorCapV2 = await fetchPageCap(2, readHeaders);
    // Unbound local-mode cap must also be rejected under requireAuth=true
    const unboundCapV1 = computeDeliverableCap(SESSION_SECRET, htmlFile, 1);
    const unboundCapReply = await fetchJson(
      `${baseUrl}/api/deliverables/${encoded}/1/page/reply?cap=${unboundCapV1}`,
      {
        method: 'POST',
        headers: OWNER_JSON_HEADERS,
        body: JSON.stringify({ text: 'unbound cap' }),
      },
    );
    assert.equal(unboundCapReply.status, 403);
    assert.equal(unboundCapReply.body.code, 'FORBIDDEN');

    // 4a. Invalid ?cap= token -> 403 FORBIDDEN on page/reply and page/state (GET & PUT)
    const badCapReply = await fetchJson(
      `${baseUrl}/api/deliverables/${encoded}/1/page/reply?cap=deadbeef`,
      {
        method: 'POST',
        headers: OWNER_JSON_HEADERS,
        body: JSON.stringify({ text: 'hello' }),
      },
    );
    assert.equal(badCapReply.status, 403);
    assert.equal(badCapReply.body.code, 'FORBIDDEN');

    const badCapGetState = await fetchJson(
      `${baseUrl}/api/deliverables/${encoded}/1/page/state?cap=deadbeef`,
      { headers: readHeaders },
    );
    assert.equal(badCapGetState.status, 403);
    assert.equal(badCapGetState.body.code, 'FORBIDDEN');

    const badCapPutState = await fetchJson(
      `${baseUrl}/api/deliverables/${encoded}/1/page/state?cap=deadbeef`,
      {
        method: 'PUT',
        headers: EDITOR_JSON_HEADERS,
        body: JSON.stringify({ state: { step: 1 } }),
      },
    );
    assert.equal(badCapPutState.status, 403);
    assert.equal(badCapPutState.body.code, 'FORBIDDEN');

    // Empty ?cap= is also rejected with 403
    const emptyCapReply = await fetchJson(
      `${baseUrl}/api/deliverables/${encoded}/1/page/reply?cap=`,
      {
        method: 'POST',
        headers: OWNER_JSON_HEADERS,
        body: JSON.stringify({ text: 'hello' }),
      },
    );
    assert.equal(emptyCapReply.status, 403);
    assert.equal(emptyCapReply.body.code, 'FORBIDDEN');

    // 4b. Unexpected extra fields on page/reply and page/state -> 400 BAD_REQUEST
    const extraReplyField = await fetchJson(
      `${baseUrl}/api/deliverables/${encoded}/1/page/reply?cap=${ownerCapV1}`,
      {
        method: 'POST',
        headers: OWNER_JSON_HEADERS,
        body: JSON.stringify({ text: 'hello', unexpected: true }),
      },
    );
    assert.equal(extraReplyField.status, 400);
    assert.equal(extraReplyField.body.code, 'BAD_REQUEST');

    const extraStateField = await fetchJson(
      `${baseUrl}/api/deliverables/${encoded}/1/page/state?cap=${editorCapV1}`,
      {
        method: 'PUT',
        headers: EDITOR_JSON_HEADERS,
        body: JSON.stringify({ state: { a: 1 }, extraField: 'nope' }),
      },
    );
    assert.equal(extraStateField.status, 400);
    assert.equal(extraStateField.body.code, 'BAD_REQUEST');

    // 4c. Valid ?cap= works and page/state is isolated per version (v1 vs v2)
    const putV1 = await fetchJson(
      `${baseUrl}/api/deliverables/${encoded}/1/page/state?cap=${editorCapV1}`,
      {
        method: 'PUT',
        headers: EDITOR_JSON_HEADERS,
        body: JSON.stringify({ state: { selectedTab: 'summary', checked: [1, 2] }, revision: 1 }),
      },
    );
    assert.equal(putV1.status, 200);
    assert.deepEqual(putV1.body, {
      ok: true,
      state: { selectedTab: 'summary', checked: [1, 2] },
      revision: 1,
    });

    const getV1 = await fetchJson(
      `${baseUrl}/api/deliverables/${encoded}/1/page/state?cap=${editorCapV1}`,
      { headers: readHeaders },
    );
    assert.equal(getV1.status, 200);
    assert.deepEqual(getV1.body, {
      ok: true,
      state: { selectedTab: 'summary', checked: [1, 2] },
      revision: 1,
    });

    const getV2 = await fetchJson(
      `${baseUrl}/api/deliverables/${encoded}/2/page/state?cap=${editorCapV2}`,
      { headers: readHeaders },
    );
    assert.equal(getV2.status, 200);
    assert.deepEqual(getV2.body, {
      ok: true,
      state: null,
    });

    // 4d. Rate limiting on page/reply burst -> eventually returns 429 RATE_LIMITED
    let hitRateLimit = false;
    for (let i = 0; i < 20; i += 1) {
      const res = await fetchJson(
        `${baseUrl}/api/deliverables/${encoded}/1/page/reply?cap=${ownerCapV1}`,
        {
          method: 'POST',
          headers: OWNER_JSON_HEADERS,
          body: JSON.stringify({ text: `burst reply ${i}` }),
        },
      );
      if (res.status === 429) {
        assert.equal(res.body.code, 'RATE_LIMITED');
        hitRateLimit = true;
        break;
      }
      assert.equal(res.status, 200, `Unexpected status ${res.status} on reply ${i}`);
    }
    assert.equal(hitRateLimit, true, 'Expected 429 RATE_LIMITED on page/reply burst');
  });
});

describe('R92 Artifacts Library status filter & targeted cache invalidation', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let settingsPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gateway: GatewayServer;
  let baseUrl: string;

  const OWNER_PASSPHRASE = 'test-owner-r92';
  const OWNER_HEADERS = {
    Authorization: `Bearer ${OWNER_PASSPHRASE}`,
    'Content-Type': 'application/json',
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r92-artifacts-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');
    settingsPath = path.join(tmpDir, 'settings.json');

    kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    kernelDb.inTransaction(() => {
      kernelDb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
        )
        .run(now);
    });

    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();

    gateway = new GatewayServer({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      settingsPath,
      host: '127.0.0.1',
      port: 0,
      requireAuth: true,
      authPassphrase: OWNER_PASSPHRASE,
      ssePollMs: 15,
      sseHeartbeatMs: 5000,
    });
    const addr = await gateway.start();
    baseUrl = addr.url;
  });

  afterEach(async () => {
    await gateway.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('status=pending_reply returns all 20 pending-reply artifacts even when 220 newer closed reports exist', async () => {
    const baseTime = Date.now() - 10_000_000;
    kernelDb.inTransaction(() => {
      const insIssue = kernelDb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, ?, ?, 2, 'root', ?, ?, ?, '{}')`,
      );
      const insInbox = kernelDb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at)
         VALUES ('user', 'root', 'issue_say', ?, ?, ?, ?)`,
      );
      const insReq = kernelDb.raw.prepare(
        `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
         VALUES (?, ?, 1, 'root', ?, ?)`,
      );
      const insDeliv = kernelDb.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, human_exposed_at, removed_from_source)
         VALUES ('issue', ?, 1, ?, ?, 'md', 'embed', ?, 'root', ?, 0, ?, 0)`,
      );

      // 20 older doing issues with open owner_requests
      for (let i = 1; i <= 20; i += 1) {
        const id = `I${i}`;
        const ts = baseTime + i * 1000;
        const rel = `deliverables/${id}/work-${i}.md`;
        insIssue.run(id, i, `Pending ${i}`, `Report ![[${rel}]]`, 'doing', ts, ts, ts);
        const info = insInbox.run(id, JSON.stringify({ text: `Need reply on ${id}` }), ts, ts);
        insReq.run(Number(info.lastInsertRowid), id, `Need reply on ${id}`, ts);
        insDeliv.run(id, rel, `work-${i}.md`, `body:${id}`, ts, ts);
      }

      // 220 newer closed issues
      for (let i = 21; i <= 240; i += 1) {
        const id = `I${i}`;
        const ts = baseTime + i * 1000;
        const rel = `deliverables/${id}/closed-${i}.md`;
        insIssue.run(id, i, `Closed ${i}`, `Closed report ![[${rel}]]`, 'done', ts, ts, ts);
        insDeliv.run(id, rel, `closed-${i}.md`, `body:${id}`, ts, ts);
      }
    });

    const allRes = await fetchJson(`${baseUrl}/api/artifacts?limit=200`, { headers: OWNER_HEADERS });
    assert.equal(allRes.status, 200);
    const allItems = allRes.body.items as Array<{ issueId: string; issueStatus: string }>;
    assert.equal(allItems.length, 200);
    assert.ok(allItems.every((it) => it.issueStatus === 'done'));

    const pendingRes = await fetchJson(`${baseUrl}/api/artifacts?status=pending_reply&limit=200`, {
      headers: OWNER_HEADERS,
    });
    assert.equal(pendingRes.status, 200);
    const pendingItems = pendingRes.body.items as Array<{
      issueId: string;
      issueStatus: string;
      openRequestCount?: number;
    }>;
    assert.equal(pendingItems.length, 20);
    assert.deepEqual(
      new Set(pendingItems.map((it) => it.issueId)),
      new Set(Array.from({ length: 20 }, (_, idx) => `I${idx + 1}`)),
    );
    assert.ok(pendingItems.every((it) => it.openRequestCount === 1));

    const openRes = await fetchJson(`${baseUrl}/api/artifacts?status=open&limit=200`, {
      headers: OWNER_HEADERS,
    });
    assert.equal(openRes.status, 200);
    assert.equal((openRes.body.items as unknown[]).length, 0);
  });

  it('prefers active owners for shared paths without moving other paths or widening scoped searches', async () => {
    const now = Date.now() - 1000;
    const shared = 'deliverables/I1/shared.md';
    const other = 'deliverables/I2/other.md';
    kernelDb.inTransaction(() => {
      const insert = kernelDb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, ?, ?, 2, ?, ?, ?, '{}')`,
      );
      const add = (n: number, status: string, path: string, label: string) =>
        insert.run(`I${n}`, n, label, `![[${path}|${label}]]`, status, now, now + n, now);
      add(1, 'doing', shared, 'Decision');
      add(2, 'doing', other, 'Active');
      add(3, 'done', other, 'Finished');
      add(4, 'done', 'deliverables/I4/independent.md', 'Independent');
      add(5, 'done', shared, 'Archived');
      const request = kernelDb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at)
         VALUES ('user', 'root', 'issue_say', 'I1', '{"text":"Review"}', ?, ?)`,
      ).run(now, now);
      kernelDb.raw.prepare(
        `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
         VALUES (?, 'I1', 1, 'root', 'Review', ?)`,
      ).run(request.lastInsertRowid, now);
    });
    const get = async (query: string) => {
      const res = await fetchJson<{ items: { issueId: string; label: string; openRequestCount?: number }[]; hasMore: boolean }>(
        `${baseUrl}/api/artifacts?${query}`, { headers: OWNER_HEADERS },
      );
      assert.equal(res.status, 200);
      return { ids: res.body.items.map(it => it.issueId), ...res.body };
    };
    const all = await get('limit=200');
    assert.deepEqual(all.ids, ['I1', 'I4', 'I2']);
    assert.equal(all.items[0].openRequestCount, 1);
    assert.equal(all.items[0].label, 'Decision');
    const first = await get('limit=1');
    assert.deepEqual(first.ids, ['I1']);
    assert.equal(first.hasMore, true);
    assert.deepEqual((await get('limit=1&offset=1')).ids, ['I4']);
    assert.deepEqual((await get('limit=1&offset=2')).ids, ['I2']);
    assert.deepEqual((await get('status=pending_reply')).ids, ['I1']);
    assert.deepEqual((await get('status=open')).ids, ['I2']);
    assert.deepEqual((await get('status=closed')).ids, ['I5', 'I4', 'I3']);
    assert.deepEqual((await get('q=Archived')).ids, ['I5']);
    assert.deepEqual((await get(`path=${shared}`)).ids, ['I1']);
    assert.deepEqual((await get(`path=${shared}&issueId=I5`)).ids, ['I5']);
  });

  it('pages unique paths after filtering and resolves exact visible issue/path pairs beyond the first page', async () => {
    const now = Date.now();
    const shared = 'deliverables/I1/shared.md';
    kernelDb.inTransaction(() => {
      const insert = kernelDb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, ?, 'doing', 2, ?, ?, ?, '{}')`,
      );
      const add = (n: number, path: string, visible = true) =>
        insert.run(`I${n}`, n, `Report ${n}`, `![[${path}]]`, now, now + n, visible ? now : null);
      add(1, shared);
      add(2, 'deliverables/I2/old.md');
      add(3, shared);
      for (let n = 4; n <= 203; n++) add(n, `deliverables/I${n}/new.html`);
      add(204, shared, false);
    });
    const get = async (query: string) => {
      const res = await fetchJson(`${baseUrl}/api/artifacts?${query}`, { headers: OWNER_HEADERS });
      assert.equal(res.status, 200);
      return { ids: (res.body.items as { issueId: string }[]).map(it => it.issueId), more: res.body.hasMore };
    };
    const first = await get('limit=200');
    assert.equal(first.ids.length, 200);
    assert.equal(first.more, true);
    assert.deepEqual(await get('limit=200&offset=200'), { ids: ['I3', 'I2'], more: false });
    assert.deepEqual(await get('kind=md&limit=1'), { ids: ['I3'], more: true });
    assert.deepEqual(await get('kind=md&limit=1&offset=1'), { ids: ['I2'], more: false });
    assert.deepEqual(await get(`path=${shared}`), { ids: ['I3'], more: false });
    assert.deepEqual(await get(`path=${shared}&issueId=I1`), { ids: ['I1'], more: false });
    assert.deepEqual(await get(`path=${shared}&issueId=I204`), { ids: [], more: false });
    assert.deepEqual(await get(`path=${shared}&issueId=I2`), { ids: [], more: false });
    assert.deepEqual(await get('path=deliverables/I2/old.md&issueId=I2'), { ids: ['I2'], more: false });
  });

  it('preserves /api/artifacts cache across unrelated issue PATCH and avoids full scan of hidden deliverables', async () => {
    const now = Date.now();
    const bigExcerpt = '摘'.repeat(512);
    kernelDb.inTransaction(() => {
      const insIssue = kernelDb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, ?, ?, 2, 'root', ?, ?, ?, '{}')`,
      );
      const insDeliv = kernelDb.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, human_exposed_at, removed_from_source, content_excerpt)
         VALUES ('issue', ?, 1, ?, ?, 'md', 'embed', ?, 'root', ?, 0, ?, 0, ?)`,
      );

      // 1 visible artifact issue
      insIssue.run('I1', 1, 'Visible Report', 'See ![[deliverables/I1/visible.md]]', 'doing', now, now, now);
      insDeliv.run('I1', 'deliverables/I1/visible.md', 'visible.md', 'body:I1', now, now, bigExcerpt);

      // 1 unrelated exposed issue without any artifacts
      insIssue.run('I9000', 9000, 'No Attachments v0', 'Plain text issue', 'doing', now, now, now);

      // 2,000 hidden internal issues + deliverables with 512-char excerpts
      for (let i = 2; i <= 2001; i += 1) {
        const id = `I${i}`;
        const rel = `deliverables/${id}/internal-${i}.md`;
        insIssue.run(id, i, `Internal ${i}`, `Internal ![[${rel}]]`, 'done', now - i, now - i, null);
        insDeliv.run(id, rel, `internal-${i}.md`, `body:${id}`, now - i, null, bigExcerpt);
      }
    });

    // Spy on store.listHumanEmbeddedArtifacts to verify true response-cache hits
    const store = (gateway as unknown as { store: { listHumanEmbeddedArtifacts: (...args: unknown[]) => unknown } }).store;
    const origList = store.listHumanEmbeddedArtifacts.bind(store);
    let computeCount = 0;
    store.listHumanEmbeddedArtifacts = (...args: unknown[]) => {
      computeCount += 1;
      return origList(...args);
    };

    const first = await fetch(`${baseUrl}/api/artifacts?limit=200`, { headers: OWNER_HEADERS });
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.ok(etag);
    const firstBody = (await first.json()) as { items: Array<{ issueId: string; issueTitle: string }> };
    assert.equal(firstBody.items.length, 1);
    assert.equal(firstBody.items[0]!.issueId, 'I1');
    assert.equal(computeCount, 1);

    // Rename unrelated issue 3 times -> artifacts cache must stay warm (304, 0 recomputations)
    for (let k = 1; k <= 3; k += 1) {
      const patchRes = await fetchJson(`${baseUrl}/api/issues/I9000`, {
        method: 'PATCH',
        headers: OWNER_HEADERS,
        body: JSON.stringify({ title: `No Attachments v${k}` }),
      });
      assert.equal(patchRes.status, 200);

      const recheck = await fetch(`${baseUrl}/api/artifacts?limit=200`, {
        headers: { ...OWNER_HEADERS, 'If-None-Match': etag },
      });
      assert.equal(recheck.status, 304);
      assert.equal(computeCount, 1, `Expected cache hit after unrelated PATCH #${k}`);
    }

    // Priority-only updates omit meta and leave the visible artifact unchanged.
    const priorityPatch = await fetchJson(`${baseUrl}/api/issues/I1`, {
      method: 'PATCH',
      headers: OWNER_HEADERS,
      body: JSON.stringify({ priority: 1 }),
    });
    assert.equal(priorityPatch.status, 200);

    // Rename the artifact-bearing issue -> cache MUST invalidate and return updated title
    const patchVisible = await fetchJson(`${baseUrl}/api/issues/I1`, {
      method: 'PATCH',
      headers: OWNER_HEADERS,
      body: JSON.stringify({ title: 'Visible Report Renamed' }),
    });
    assert.equal(patchVisible.status, 200);

    const afterVisiblePatch = await fetch(`${baseUrl}/api/artifacts?limit=200`, {
      headers: { ...OWNER_HEADERS, 'If-None-Match': etag },
    });
    assert.equal(afterVisiblePatch.status, 200);
    const updatedBody = (await afterVisiblePatch.json()) as { items: Array<{ issueTitle: string }> };
    assert.equal(updatedBody.items[0]!.issueTitle, 'Visible Report Renamed');
    assert.equal(computeCount, 2);

    // Unrelated internal inbox churn must NOT bust the artifacts cache
    const etag2 = afterVisiblePatch.headers.get('etag');
    assert.ok(etag2);
    kernelDb.inTransaction(() => {
      for (let i = 0; i < 10; i += 1) {
        kernelDb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES ('agent1', 'root', 'message', 'I2', '{"text":"internal churn"}', 'normal', ?, ?, ?)`,
          )
          .run(now + 10_000 + i, now + 10_000 + i, now + 10_000 + i);
      }
    });
    const afterInternalChurn = await fetch(`${baseUrl}/api/artifacts?limit=200`, {
      headers: { ...OWNER_HEADERS, 'If-None-Match': etag2 },
    });
    assert.equal(afterInternalChurn.status, 304);
    assert.equal(computeCount, 2, 'Expected 0 recomputations after internal inbox churn');

    // Exact ?path= reverse lookup & ?q= pushdown
    const byPath = await fetchJson(`${baseUrl}/api/artifacts?path=${encodeURIComponent('deliverables/I1/visible.md')}`, {
      headers: OWNER_HEADERS,
    });
    assert.equal(byPath.status, 200);
    assert.equal((byPath.body.items as Array<{ issueId: string }>).length, 1);
    assert.equal((byPath.body.items as Array<{ issueId: string }>)[0]!.issueId, 'I1');

    const byQHit = await fetchJson(`${baseUrl}/api/artifacts?q=${encodeURIComponent('Renamed')}`, {
      headers: OWNER_HEADERS,
    });
    assert.equal(byQHit.status, 200);
    assert.equal((byQHit.body.items as Array<{ issueId: string }>).length, 1);

    // Cold miss with a non-matching query over 2,000 hidden deliverables stays fast
    const t0 = performance.now();
    const missRes = await fetchJson(`${baseUrl}/api/artifacts?q=nonexistent-needle-r92&limit=200`, {
      headers: OWNER_HEADERS,
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(missRes.status, 200);
    assert.equal((missRes.body.items as unknown[]).length, 0);
    assert.ok(elapsedMs < 150, `Expected fast filtered scan over 2,000 hidden deliverables, got ${elapsedMs.toFixed(2)}ms`);
  });

  it('page/state supports legacy path fallback on ENOENT, serialized async concurrent writes, and 120/60s write rate limiting', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-page-state-cas-'));
    const workDir = path.join(tmpDir, 'work');
    const htmlPath = path.join(workDir, 'deliverables', 'I99', 'board.html');
    fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
    fs.writeFileSync(htmlPath, '<!doctype html><html><body>board</body></html>', 'utf8');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const kdb = openKernelDb(dbPath);
    const ksrv = new KernelServer(kdb, { socketPath, tracesDir, dataDir: tmpDir, env: {} });
    await ksrv.start();
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      settingsPath,
      workFileRoots: [workDir],
    });
    const started = await gw.start();
    try {
      const enc = encodeURIComponent(htmlPath);
      const headers = { Origin: started.url, 'Content-Type': 'application/json' };

      // 1. Seed a legacy unversioned file at resolveDeliverablePageStatePath (4-arg) and verify GET falls back cleanly
      const boot = await fetchJson<{ dbEpoch?: string }>(`${started.url}/api/bootstrap`);
      const dbEpoch = boot.body.dbEpoch;
      assert.ok(typeof dbEpoch === 'string' && dbEpoch.length > 0);
      const legacyFile = resolveDeliverablePageStatePath(settingsPath, htmlPath, 'page', dbEpoch);
      fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
      fs.writeFileSync(legacyFile, JSON.stringify({ state: { migrated: 'from-legacy' }, updatedAt: 1 }), { mode: 0o600 });

      const getLegacy = await fetchJson(`${started.url}/api/deliverables/${enc}/1/page/state`);
      assert.equal(getLegacy.status, 200);
      assert.deepEqual(getLegacy.body, { ok: true, state: { migrated: 'from-legacy' } });

      // 2. Concurrent monotonic revision PUTs serialize cleanly (no lost/corrupt writes; stale/equal revisions get 409)
      const concurrent = await Promise.all([
        fetchJson(`${started.url}/api/deliverables/${enc}/1/page/state`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ state: { step: 1 }, revision: 1 }),
        }),
        fetchJson(`${started.url}/api/deliverables/${enc}/1/page/state`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ state: { step: 1, dup: true }, revision: 1 }),
        }),
      ]);
      const statuses = concurrent.map((r) => r.status).sort();
      assert.deepEqual(statuses, [200, 409], 'one duplicate revision must succeed (200) and the other must conflict (409)');

      // 3. Enforce 120 writes / 60s rate limit -> excess writes return 429 RATE_LIMITED
      let got429 = false;
      for (let rev = 2; rev <= 130; rev += 1) {
        const res = await fetchJson(`${started.url}/api/deliverables/${enc}/1/page/state`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ state: { rev }, revision: rev }),
        });
        if (res.status === 429) {
          assert.equal((res.body as { code?: string }).code, 'RATE_LIMITED');
          got429 = true;
          break;
        }
        assert.equal(res.status, 200);
      }
      assert.equal(got429, true, 'expected 429 RATE_LIMITED after 120 page/state writes within 60s');
    } finally {
      await gw.close();
      await ksrv.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves strong ETag and 304 Not Modified for ?frame=1 and ?standalone=1 while enforcing auth, session, cap-scope, skin, and file/issue invalidation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-deliv-304-'));
    const workDir = path.join(tmpDir, 'work');
    const htmlPath = path.join(workDir, 'deliverables', 'I77', 'summary.html');
    fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
    fs.writeFileSync(htmlPath, '<!doctype html><html><body><h1>Summary v1</h1></body></html>', 'utf8');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const passphrase = 'etag-auth-passphrase';
    let fakeNowMs = 1_780_000_000_000;
    const kdb = openKernelDb(dbPath);
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`)
        .run(fakeNowMs);
      kdb.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
           VALUES ('I77', 77, 'Deliverable ETag Check', ?, 'doing', 1, 'root', ?, ?, ?, '{}')`,
        )
        .run(`![[${htmlPath}|Summary Report]]`, fakeNowMs, fakeNowMs, fakeNowMs);
      kdb.raw
        .prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
           VALUES ('issue', 'I77', 0, ?, 'summary.html', 'html', 'embed', 'body:I77', 'root', ?, 0, 'Deliverable ETag Check', ?, 0)`,
        )
        .run(htmlPath, fakeNowMs, fakeNowMs);
    });
    const ksrv = new KernelServer(kdb, { socketPath, tracesDir, dataDir: tmpDir, env: {} });
    await ksrv.start();
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      settingsPath,
      workFileRoots: [workDir],
      requireAuth: true,
      authPassphrase: passphrase,
      deliverableCapTtlMs: 60_000,
      now: () => fakeNowMs,
    });
    const started = await gw.start();
    try {
      const loginSession = async (): Promise<string> => {
        const res = await fetch(`${started.url}/api/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: started.url },
          body: JSON.stringify({ passphrase }),
        });
        assert.equal(res.status, 200);
        return res.headers.get('set-cookie')!.split(';')[0]!;
      };

      const sessionA = await loginSession();
      const sessionB = await loginSession();
      const pageBase = `${started.url}/api/deliverables/${encodeURIComponent(htmlPath)}/1/page`;

      // 1. ?frame=1 returns strong ETag + Cache-Control: private, no-cache and hits 304 on repeat
      const frame1 = await fetch(`${pageBase}?frame=1`, { headers: { Cookie: sessionA } });
      assert.equal(frame1.status, 200);
      assert.equal(frame1.headers.get('cache-control'), 'private, no-cache');
      const frameEtag = frame1.headers.get('etag') ?? '';
      assert.match(frameEtag, /^"frame-[0-9a-f]{32}"$/);
      assert.ok((await frame1.text()).includes('Summary v1'));

      const frame304 = await fetch(`${pageBase}?frame=1`, {
        headers: { Cookie: sessionA, 'If-None-Match': frameEtag },
      });
      assert.equal(frame304.status, 304);
      assert.equal(frame304.headers.get('etag'), frameEtag);
      assert.equal(frame304.headers.get('cache-control'), 'private, no-cache');
      assert.match(frame304.headers.get('content-security-policy') ?? '', /sandbox allow-scripts/);
      assert.equal(await frame304.text(), '');

      // 2. Security: unauthenticated caller NEVER gets 304; cross-session caller NEVER gets 304; cap rotation invalidates ETag
      const frameUnauth = await fetch(`${pageBase}?frame=1`, {
        headers: { 'If-None-Match': frameEtag },
      });
      assert.equal(frameUnauth.status, 401);

      const frameSessionB = await fetch(`${pageBase}?frame=1`, {
        headers: { Cookie: sessionB, 'If-None-Match': frameEtag },
      });
      assert.equal(frameSessionB.status, 200, 'cross-session request must never reuse another session ETag');
      assert.notEqual(frameSessionB.headers.get('etag'), frameEtag);

      fakeNowMs += 5_000; // cap clock advances -> fresh cap token -> ETag rotates
      const frameAfterClock = await fetch(`${pageBase}?frame=1`, {
        headers: { Cookie: sessionA, 'If-None-Match': frameEtag },
      });
      assert.equal(frameAfterClock.status, 200);
      const frameEtag2 = frameAfterClock.headers.get('etag') ?? '';
      assert.notEqual(frameEtag2, frameEtag);

      // File edit invalidates ?frame=1 ETag
      fs.writeFileSync(htmlPath, '<!doctype html><html><body><h1>Summary v2</h1></body></html>', 'utf8');
      const frameAfterEdit = await fetch(`${pageBase}?frame=1`, {
        headers: { Cookie: sessionA, 'If-None-Match': frameEtag2 },
      });
      assert.equal(frameAfterEdit.status, 200);
      assert.ok((await frameAfterEdit.text()).includes('Summary v2'));

      // 3. ?standalone=1 returns strong ETag + 304 without clobbering nonce CSP, and invalidates on skin/status/session changes
      const unbound = await fetch(`${pageBase}?standalone=1&issueId=I78&skin=estuary`, { headers: { Cookie: sessionA } });
      assert.equal(unbound.status, 200);
      const unboundShell = await unbound.text();
      assert.doesNotMatch(unboundShell, /<footer|<textarea|<button|<a id="workbench(?:Relay|Return)"/);
      const staleShellEtag = unbound.headers.get('etag')!;
      assert.match(staleShellEtag, /^"standalone-[0-9a-f]{32}"$/);
      const standalone1 = await fetch(`${pageBase}?standalone=1&issueId=I77&skin=estuary`, {
        headers: { Cookie: sessionA, 'If-None-Match': staleShellEtag },
      });
      assert.equal(standalone1.status, 200);
      assert.equal(standalone1.headers.get('cache-control'), 'private, no-cache');
      assert.match(standalone1.headers.get('content-security-policy') ?? '', /script-src 'nonce-/);
      const standaloneEtag = standalone1.headers.get('etag') ?? '';
      assert.match(standaloneEtag, /^"standalone-[0-9a-f]{32}"$/);
      assert.notEqual(standaloneEtag, staleShellEtag);
      const shell = await standalone1.text();
      assert.doesNotMatch(shell, /<input\b|工单 I77/);
      assert.match(shell, /<a id="workbenchReturn" href="\/issue\/I77">返回工作台 · I77<\/a>/);
      assert.match(shell, /<footer>[\s\S]*<textarea[^>]*placeholder="针对这份报告补充意见或直接追问…"[\s\S]*<button[^>]*id="bringDraft"[^>]*type="button"[^>]*disabled>带回工作台<\/button>/);
      assert.match(shell, /<a id="workbenchRelay" href="\/issue\/I77" hidden>/);
      const draftCookie = standalone1.headers.get('set-cookie')?.split(';')[0] ?? '';
      assert.ok(draftCookie.startsWith('leaf_draft='), 'bound issue standalone view should issue leaf_draft cookie');
      const sessionAWithDraft = `${sessionA}; ${draftCookie}`;

      const standalone304 = await fetch(`${pageBase}?standalone=1&issueId=I77&skin=estuary`, {
        headers: { Cookie: sessionAWithDraft, 'If-None-Match': standaloneEtag },
      });
      assert.equal(standalone304.status, 304);
      assert.equal(standalone304.headers.get('etag'), standaloneEtag);
      assert.equal(standalone304.headers.get('content-security-policy'), null, 'standalone 304 must omit nonce CSP to preserve cached 200 CSP');
      assert.equal(standalone304.headers.get('referrer-policy'), 'same-origin');

      // Different skin invalidates standalone ETag
      const standaloneSkin = await fetch(`${pageBase}?standalone=1&issueId=I77&skin=linen`, {
        headers: { Cookie: sessionAWithDraft, 'If-None-Match': standaloneEtag },
      });
      assert.equal(standaloneSkin.status, 200);
      assert.notEqual(standaloneSkin.headers.get('etag'), standaloneEtag);

      // Cross-session standalone request NEVER hits 304
      const standaloneSessionB = await fetch(`${pageBase}?standalone=1&issueId=I77&skin=estuary`, {
        headers: { Cookie: sessionB, 'If-None-Match': standaloneEtag },
      });
      assert.equal(standaloneSessionB.status, 200);
      assert.notEqual(standaloneSessionB.headers.get('etag'), standaloneEtag);

      // Issue status change invalidates standalone ETag while keeping the follow-up footer enabled for closed issues
      kdb.raw.prepare(`UPDATE issues SET status = 'done', updated_at = ? WHERE id = 'I77'`).run(fakeNowMs + 1);
      const standaloneAfterClose = await fetch(`${pageBase}?standalone=1&issueId=I77&skin=estuary`, {
        headers: { Cookie: sessionAWithDraft, 'If-None-Match': standaloneEtag },
      });
      assert.equal(standaloneAfterClose.status, 200);
      assert.notEqual(standaloneAfterClose.headers.get('etag'), standaloneEtag);
      const closedShell = await standaloneAfterClose.text();
      assert.match(closedShell, /<footer>[\s\S]*<textarea[^>]*placeholder="针对这份报告补充意见或直接追问…"[\s\S]*<button[^>]*id="bringDraft"[^>]*type="button"[^>]*disabled>带回工作台<\/button>/);
      assert.match(closedShell, /<a id="workbenchRelay" href="\/issue\/I77" hidden>/);
    } finally {
      await gw.close();
      await ksrv.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('adds Secure to leaf_draft under HTTPS proxy, enforces deliverableShard in checkOptionalQueryCap, and blocks secret relative paths in page asset readers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-shard-draft-sec-'));
    const work = path.join(dir, 'work');
    const delivDir = path.join(work, 'deliverables', 'sample');
    fs.mkdirSync(delivDir, { recursive: true });
    const pageFile = path.join(delivDir, 'report.html');
    fs.writeFileSync(pageFile, '<!doctype html><html><body>ok</body></html>', 'utf8');
    const okAsset = path.join(delivDir, 'chart.png');
    fs.writeFileSync(okAsset, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const secretDir = path.join(delivDir, 'secrets');
    fs.mkdirSync(secretDir, { recursive: true });
    // Create a file whose path matches checkSecretRelativePath (e.g. id_rsa.png or credentials.json)
    const secretAsset = path.join(delivDir, 'credentials.json');
    fs.writeFileSync(secretAsset, '{"token":"hidden"}', 'utf8');

    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const kdb = openKernelDb(dbPath);
    const ksrv = new KernelServer(kdb, {
      socketPath: sockPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      disableTimers: true,
    });
    await ksrv.start();
    const now = Date.now();
    kdb.raw.prepare(`INSERT INTO issues (id, num, title, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      'I88',
      88,
      'Shard test',
      `see [[${pageFile}]]`,
      'doing',
      now,
      now,
    );
    kdb.raw.prepare(
      `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
       VALUES ('issue', 'I88', 0, ?, 'report.html', 'html', 'embed', 'body:I88', 'root', ?, 0, 'Shard test', ?, 0)`,
    ).run(pageFile, now, now);

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      socketPath: sockPath,
      settingsPath: path.join(dir, 'settings.json'),
      consoleDistDir: null,
      workFileRoots: [work],
      requireAuth: true,
      authPassphrase: 'shard-owner-passphrase',
      trustProxy: 'loopback',
      deliverableShard: 'shard-alpha',
      autoDiscoverPlugins: false,
    });
    await gw.start();
    try {
      const base = gw.address().url;
      // 1. HTTPS login -> __Host-leaf_session, standalone view sets leaf_draft with ; Secure
      const loginRes = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
        body: JSON.stringify({ passphrase: 'shard-owner-passphrase' }),
      });
      assert.equal(loginRes.status, 200);
      const hostCookiePair = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      assert.ok(hostCookiePair.startsWith('__Host-leaf_session='));

      const pageBase = `${base}/api/deliverables/${encodeURIComponent(pageFile)}/1/page`;
      const httpsStandalone = await fetch(`${pageBase}?standalone=1&issueId=I88`, {
        headers: { Cookie: hostCookiePair, 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(httpsStandalone.status, 200);
      const httpsDraftSetCookie = httpsStandalone.headers.get('set-cookie') ?? '';
      assert.ok(httpsDraftSetCookie.includes('leaf_draft='), `expected leaf_draft cookie: ${httpsDraftSetCookie}`);
      assert.ok(httpsDraftSetCookie.includes('; Secure'), `HTTPS leaf_draft must include Secure: ${httpsDraftSetCookie}`);

      // 2. Plain HTTP loopback standalone view sets leaf_draft WITHOUT ; Secure
      const httpLogin = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'shard-owner-passphrase' }),
      });
      const httpCookiePair = (httpLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
      const httpStandalone = await fetch(`${pageBase}?standalone=1&issueId=I88`, {
        headers: { Cookie: httpCookiePair },
      });
      assert.equal(httpStandalone.status, 200);
      const httpDraftSetCookie = httpStandalone.headers.get('set-cookie') ?? '';
      assert.ok(httpDraftSetCookie.includes('leaf_draft='));
      assert.ok(!httpDraftSetCookie.includes('; Secure'), `HTTP leaf_draft must omit Secure: ${httpDraftSetCookie}`);

      // 3. checkOptionalQueryCap on /page/state enforces deliverableShard
      const fakeReq = { headers: { cookie: httpCookiePair }, socket: { remoteAddress: '127.0.0.1' } } as unknown as Parameters<typeof gw.auth.resolveRequestDeliverableCapScope>[0];
      const scope = gw.auth.resolveRequestDeliverableCapScope(fakeReq);
      assert.ok(scope);
      const validShardCap = computeDeliverableCap(gw.config.sessionSecret, pageFile, 1, {
        nowMs: Date.now(),
        scope,
        shard: 'shard-alpha',
      });
      const unshardedCap = computeDeliverableCap(gw.config.sessionSecret, pageFile, 1, {
        nowMs: Date.now(),
        scope,
        shard: null,
      });
      const wrongShardCap = computeDeliverableCap(gw.config.sessionSecret, pageFile, 1, {
        nowMs: Date.now(),
        scope,
        shard: 'shard-beta',
      });

      const okState = await fetch(`${pageBase}/state?cap=${encodeURIComponent(validShardCap)}`, {
        headers: { Cookie: httpCookiePair },
      });
      assert.equal(okState.status, 200, 'cap matching deliverableShard must succeed on /page/state');

      const unshardedState = await fetch(`${pageBase}/state?cap=${encodeURIComponent(unshardedCap)}`, {
        headers: { Cookie: httpCookiePair },
      });
      assert.equal(unshardedState.status, 403, 'unsharded cap must be rejected when deliverableShard is set');

      const wrongShardState = await fetch(`${pageBase}/state?cap=${encodeURIComponent(wrongShardCap)}`, {
        headers: { Cookie: httpCookiePair },
      });
      assert.equal(wrongShardState.status, 403, 'mismatched shard cap must be rejected');

      // 4. Page asset readers block secret relative paths (parity with probeDeliverablePageAssetEtag)
      const opts = { roots: [work], home: dir };
      const normalAsset = readDeliverablePageAsset(pageFile, 'chart.png', opts);
      assert.equal(normalAsset.ok, true);
      const blockedRead = readDeliverablePageAsset(pageFile, 'credentials.json', opts, true);
      assert.equal(blockedRead.ok, false);
      assert.equal(blockedRead.status, 403);
      const blockedStream = openDeliverablePageAssetStream(pageFile, 'credentials.json', opts);
      assert.equal(blockedStream.ok, false);
      assert.equal(blockedStream.status, 403);
    } finally {
      await gw.close();
      await ksrv.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
