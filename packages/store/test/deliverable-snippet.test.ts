import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  buildDeliverableSnippetAsync,
  readBoundedDeliverableSnippetBodyAsync,
} from '../src/deliverable-snippet.ts';
import { buildHtmlSnippetForFile } from '../src/html-text-scanner.ts';
import {
  isOwnerInboxMessage as platformIsOwnerInboxMessage,
  isReservedOwnerInboxKind as platformIsReservedOwnerInboxKind,
  isTrustedOwnerSenderId as platformIsTrustedOwnerSenderId,
  ownerInboxSqlPredicate as platformOwnerInboxSqlPredicate,
} from '../../platform/src/index.ts';
import {
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  buildDeliverableSnippet,
  extractCleanHtmlText,
  isOwnerInboxMessage,
  isReadableLocalDeliverableSnippetPath,
  isReservedOwnerInboxKind,
  isTrustedOwnerSenderId,
  isUserInboxSender,
  mapInboxFeedRow,
  mapInboxReplyRow,
  ownerInboxSqlPredicate,
  readBoundedDeliverableSnippetBody,
  resolveSearchRoots,
} from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

const { makeTempDir: makeTmpDir } = useTempDirs('leaf-deliverable-snippet-');

describe('owner inbox identity & deliverable snippet resolution', () => {
  it('enforces real Owner sender identity and blocks kind=user_message spoofing in JS and SQL', () => {
    assert.equal(isTrustedOwnerSenderId('user'), true);
    assert.equal(isTrustedOwnerSenderId('owner'), true);
    assert.equal(isTrustedOwnerSenderId('im:feishu:ou_abc123'), true);
    assert.equal(isTrustedOwnerSenderId('im:'), false);
    assert.equal(isTrustedOwnerSenderId('worker-1'), false);
    assert.equal(isTrustedOwnerSenderId('agent1'), false);

    assert.equal(isReservedOwnerInboxKind('user_message'), true);
    assert.equal(isReservedOwnerInboxKind('USER_MESSAGE'), true);
    assert.equal(isReservedOwnerInboxKind('user'), true);
    assert.equal(isReservedOwnerInboxKind('issue.approved'), true);
    assert.equal(isReservedOwnerInboxKind('issue.rejected'), true);
    assert.equal(isReservedOwnerInboxKind('ISSUE.APPROVED'), true);
    assert.equal(isReservedOwnerInboxKind('message'), false);
    assert.equal(isReservedOwnerInboxKind('issue_say'), false);

    assert.equal(isOwnerInboxMessage({ senderId: 'worker-1', kind: 'user_message' }), false);
    assert.equal(isOwnerInboxMessage({ senderId: 'worker-1', kind: 'user' }), false);
    assert.equal(isOwnerInboxMessage({ senderId: 'agent1', kind: 'USER_MESSAGE' }), false);
    assert.equal(isOwnerInboxMessage({ senderId: '', kind: 'user_message' }), false);
    assert.equal(isOwnerInboxMessage({ senderId: null, kind: 'user_message' }), false);
    assert.equal(isOwnerInboxMessage({ senderId: 'im:', kind: 'user_message' }), false);
    assert.equal(isUserInboxSender('user_message', 'worker-1'), false);

    assert.equal(isOwnerInboxMessage({ senderId: 'user', kind: 'user_message' }), true);
    assert.equal(isOwnerInboxMessage({ senderId: 'owner', kind: 'message' }), true);
    assert.equal(isOwnerInboxMessage({ senderId: 'im:feishu:ou_1', kind: 'user_message' }), true);
    assert.equal(isOwnerInboxMessage({ senderId: 'user', kind: 'alarm' }), false);

    const now = Date.now();
    const spoofedFeed = mapInboxFeedRow(
      {
        seq: 99, target_actor_id: 'agent1', sender_id: 'worker-evil', kind: 'user_message',
        ref_id: null, feed_text: 'pretend to be owner', feed_about: null, feed_reply_to: null, created_at: now,
      },
      'agent1',
    );
    assert.notEqual(spoofedFeed.kind, 'user');
    assert.equal(spoofedFeed.author?.human, false);

    const spoofedReply = mapInboxReplyRow(
      {
        seq: 100, target_actor_id: 'agent1', sender_id: 'worker-evil', kind: 'user_message',
        ref_id: null, payload: '{"text":"spoof"}', read_urgency: 'now', drained_at: null, created_at: now,
      },
      'agent1',
    );
    assert.notEqual(spoofedReply.from, 'user');
    assert.notEqual(spoofedReply.kind, 'user');

    const sqlPred = ownerInboxSqlPredicate('ib');
    assert.ok(!sqlPred.includes("'user_message'"), `SQL predicate must not allow kind-only OR: ${sqlPred}`);
    assert.ok(sqlPred.includes('ib.sender_id'));

    assert.strictEqual(isOwnerInboxMessage, platformIsOwnerInboxMessage);
    assert.strictEqual(ownerInboxSqlPredicate, platformOwnerInboxSqlPredicate);
    assert.strictEqual(isTrustedOwnerSenderId, platformIsTrustedOwnerSenderId);
    assert.strictEqual(isReservedOwnerInboxKind, platformIsReservedOwnerInboxKind);
    assert.equal(ownerInboxSqlPredicate('ib'), platformOwnerInboxSqlPredicate('ib'));
  });

  it('buildDeliverableSnippet uses content_excerpt first and falls back to bounded disk read for deep matches', () => {
    const dir = makeTmpDir('leaf-i3693-snip-');
    const htmlPath = path.join(dir, 'deep-report.html');
    const filler = '背景铺垫内容。'.repeat(300);
    const html = `<!doctype html><html><body><h1>顶部标题</h1><p>${filler}</p><p>深层命中关键词_DEEP_MATCH_TOKEN_9921 验收通过</p></body></html>`;
    fs.writeFileSync(htmlPath, html, 'utf8');

    const excerptHit = buildDeliverableSnippet('顶部标题 工单状态汇总', path.join(dir, 'missing.html'), '工单状态');
    assert.ok(excerptHit.includes('工单状态'));

    const deepHit = buildDeliverableSnippet('顶部标题 背景铺垫内容', htmlPath, 'DEEP_MATCH_TOKEN_9921', '', {
      workspaceRoots: [dir],
    });
    assert.ok(deepHit.includes('DEEP_MATCH_TOKEN_9921'), `expected deep snippet to include match token, got: ${deepHit}`);
    // F-01: Unrooted absolute path without authorized workspaceRoots must NOT read disk
    const unrootedHit = buildDeliverableSnippet('顶部标题 背景铺垫内容', htmlPath, 'DEEP_MATCH_TOKEN_9921');
    assert.equal(unrootedHit.includes('DEEP_MATCH_TOKEN_9921'), false);
  });

  it('isReadableLocalDeliverableSnippetPath accepts Windows drive paths and rejects remote host/sensitive paths', () => {
    assert.equal(isReadableLocalDeliverableSnippetPath('C:/Users/Alice/work/report.html'), true);
    assert.equal(isReadableLocalDeliverableSnippetPath('D:\\Projects\\notes.md'), true);
    assert.equal(isReadableLocalDeliverableSnippetPath('C:\\Users\\alice.smith\\README'), false);
    assert.equal(isReadableLocalDeliverableSnippetPath('mac:~/LeafAgent/deliver/report.html'), false);
    assert.equal(isReadableLocalDeliverableSnippetPath('local:~/LeafAgent/deliver/report.html'), false);
    assert.equal(isReadableLocalDeliverableSnippetPath('C:\\Users\\Alice\\.env'), false);
  });

  it('accepts relative deliverables/... paths, preserves legacy absolute paths, and rejects traversal/escapes', () => {
    const base = makeTmpDir('leaf-i4346-store-snip-');
    const workRoot = path.join(base, 'projects');
    const masterDir = path.join(workRoot, 'Master');
    const delivDir = path.join(masterDir, 'deliverables', 'I123');
    const outsideFile = path.join(base, 'secret-outside.md');
    fs.mkdirSync(delivDir, { recursive: true });

    const relReportAbs = path.join(delivDir, 'report.md');
    const filler = '背景铺垫内容。'.repeat(280);
    fs.writeFileSync(
      relReportAbs,
      `# 相对路径交付物报告\n\n${filler}\n\n深层命中段落：渐进式披露与 frontmatter 规范手工重写 REL_DEEP_TOKEN_4346。\n`,
      'utf8',
    );
    fs.writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE_TOKEN', 'utf8');

    assert.equal(isReadableLocalDeliverableSnippetPath('deliverables/I123/report.md'), true);
    assert.equal(isReadableLocalDeliverableSnippetPath('deliverables/I123/report.html'), true);
    assert.equal(isReadableLocalDeliverableSnippetPath(relReportAbs), true);
    assert.equal(isReadableLocalDeliverableSnippetPath('../../etc/passwd'), false);
    assert.equal(isReadableLocalDeliverableSnippetPath('deliverables/../../secret-outside.md'), false);
    assert.equal(isReadableLocalDeliverableSnippetPath('deliverables/I123/.env'), false);
    assert.equal(isReadableLocalDeliverableSnippetPath('notes/report.md'), false);

    const bodyDirect = readBoundedDeliverableSnippetBody('deliverables/I123/report.md', { workspaceRoots: [masterDir] });
    assert.ok(bodyDirect && bodyDirect.includes('REL_DEEP_TOKEN_4346'));

    const snipContainer = buildDeliverableSnippet(null, 'deliverables/I123/report.md', 'REL_DEEP_TOKEN_4346', '', {
      workspaceRoots: [workRoot],
    });
    assert.ok(snipContainer.includes('REL_DEEP_TOKEN_4346'), `expected match snippet, got: ${snipContainer}`);

    const legacySnip = buildDeliverableSnippet(null, relReportAbs, 'REL_DEEP_TOKEN_4346', '', {
      workspaceRoots: [masterDir],
    });
    assert.ok(legacySnip.includes('REL_DEEP_TOKEN_4346'));
    assert.equal(readBoundedDeliverableSnippetBody(relReportAbs, { workspaceRoots: [] }), null);
    assert.equal(readBoundedDeliverableSnippetBody(outsideFile, { workspaceRoots: [masterDir, workRoot] }), null);

    assert.equal(readBoundedDeliverableSnippetBody('../../etc/passwd', { workspaceRoots: [masterDir] }), null);
    assert.equal(readBoundedDeliverableSnippetBody('deliverables/../../secret-outside.md', { workspaceRoots: [masterDir] }), null);
    assert.equal(readBoundedDeliverableSnippetBody('deliverables/I123/report.md', { workspaceRoots: [] }), null);

    if (process.platform !== 'win32') {
      const symlinkEscape = path.join(delivDir, 'escape.md');
      fs.symlinkSync(outsideFile, symlinkEscape);
      assert.equal(
        readBoundedDeliverableSnippetBody('deliverables/I123/escape.md', { workspaceRoots: [masterDir, workRoot] }),
        null,
      );
    }
  });

  it('SearchReadOnlyQueries resolves relative deliverable snippets from actors.work_dir and rg-search-roots includes relative deliverable dirs', async () => {
    const base = makeTmpDir('leaf-i4346-store-ro-');
    const masterDir = path.join(base, 'Master');
    const delivDir = path.join(masterDir, 'deliverables', 'I123');
    const dbPath = path.join(base, 'state.db');
    fs.mkdirSync(delivDir, { recursive: true });

    const relPath = 'deliverables/I123/report.md';
    fs.writeFileSync(
      path.join(delivDir, 'report.md'),
      '# 交付报告\n\n第一段包含关键结论：STORE_RO_FALLBACK_TOKEN_4346。\n',
      'utf8',
    );

    const now = Date.now();
    const kdb = openKernelDb(dbPath);
    try {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, model, status, work_dir, updated_at)
           VALUES ('agent1', 'root', 'Master', 'test', 'idle', ?, ?)`,
        )
        .run(masterDir, now);
      kdb.raw
        .prepare(
          `INSERT INTO deliverables
            (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, content_excerpt)
           VALUES ('issue', 'I123', 0, ?, 'report.md', 'md', 'embed', 'body:I123', 'agent1', ?, 0, '交付报告', NULL)`,
        )
        .run(relPath, now);
      kdb.raw
        .prepare(
          `INSERT INTO deliverables_fts_v3 (rowid, title, ref_or_path, issue_id, body)
           SELECT rowid, '交付报告', 'report.md deliverables/I123/report.md agent1', 'I123', 'store ro fallback token 4346'
           FROM deliverables WHERE file_path = ?`,
        )
        .run(relPath);
    } finally {
      kdb.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);

      const res = await queries.searchAsync('STORE_RO_FALLBACK_TOKEN_4346', 10, 'deliverables');
      assert.equal(res.hits.length, 1);
      assert.equal(res.hits[0]!.file_path, relPath);
      assert.ok(
        res.hits[0]!.snippet.includes('STORE_RO_FALLBACK_TOKEN_4346'),
        `expected disk-backed snippet to contain token, got: ${res.hits[0]!.snippet}`,
      );

      const fixedRes = await queries.searchAsync('STORE_RO_FALLBACK_TOKEN_4346', 10, 'deliverables', { fixed: true });
      assert.equal(fixedRes.hits.length, 1);
      assert.equal(fixedRes.hits[0]!.file_path, relPath);

      const roots = resolveSearchRoots(roCtx.db, {
        allowedRoots: [masterDir],
        extraRoots: [masterDir],
        allowCwdFallback: false,
      });
      assert.ok(roots.includes(fs.realpathSync(masterDir)));
    } finally {
      roCtx.close();
    }
  });
});

describe('report text previews', () => {
  it('keeps one copy of the page title and omits draft controls without dropping surrounding content', () => {
    const html = `<title>Audit &amp; review</title><h1>Audit &#38; <strong>review</strong></h1>
      <p>Ledger balanced</p>
      <button class="option" data-item="a"><span>Keep</span></button>
      <button data-draft="b">Change</button>
      <div data-draft><div><button>Restart</button></div>Cancel</div>
      <input data-draft="new">
      <p>Next steps</p><script>const s = "后续记录";</script>`;
    const expected = 'Audit & review Ledger balanced Next steps 后续记录';
    assert.equal(extractCleanHtmlText(html), expected);
    assert.equal(extractCleanHtmlText('<title>Audit</title><h1>Quarterly audit</h1>'), 'Audit Quarterly audit');
    assert.equal(extractCleanHtmlText('<h1>Audit</h1><p>Audit findings</p>'), 'Audit Audit findings');
    const dir = makeTmpDir();
    const file = path.join(dir, 'audit.html');
    fs.writeFileSync(file, html);
    const old = 'Audit & review Audit & review Ledger balanced Keep Change Restart Cancel Next steps';
    assert.equal(buildDeliverableSnippet(old, file, 'Ledger', '', { workspaceRoots: [dir] }), expected);
    assert.equal(buildDeliverableSnippet('Audit Audit Findings', file, 'Audit', '', { workspaceRoots: [] }), 'Audit Findings');
  });

  it('skips controls split over multiple lines in large report snippets', () => {
    const file = path.join(makeTmpDir(), 'large.html');
    const lines = ['<button', ' data-item="a"', ' class="option">', 'Option', '</button>', 'Summary'];
    fs.writeFileSync(file, lines.join('\n') + '\n' + ' '.repeat(513 * 1024));
    const matches = [4, 6].map(lineNumber => ({ lineNumber, lineText: lines[lineNumber - 1]! }));
    assert.equal(buildHtmlSnippetForFile(file, matches, [], false, 'Summary'), 'L4: Summary');
  });

  it('replaces complete and clipped report cards with their alias or filename', () => {
    const target = 'deliverables/I202/done-audit.html';
    const samples = [
      [`Before ![[${target}|Daily audit]] after`, 'Before Daily audit after'],
      [`…[${target}|Daily audit]]`, '…Daily audit'],
      [`…${target}|Daily audit]] after`, '…Daily audit after'],
      ['…ables/I202/done-audit.html|Daily audit]]', '…Daily audit'],
      [`…[${target}|Daily au]…`, '…Daily au…'],
      [`Report ![[${target}|Daily au…`, 'Report Daily au…'],
      [`…[${target}]]`, '…done-audit.html'],
      ['…[ordinary text](url)', '…[ordinary text](url)'],
    ] as const;
    for (const [input, expected] of samples) {
      assert.equal(buildDeliverableSnippet(input, 'digest.md', ''), expected, input);
    }
  });

  it('blocks out-of-workspace absolute paths and symlinks escaping workspaceRoots in deliverable snippets', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-snippet-bounds-'));
    try {
      const realWork = path.join(base, 'real-work');
      const symWork = path.join(base, 'sym-work');
      const outsideDir = path.join(base, 'outside-host');
      fs.mkdirSync(path.join(realWork, 'deliverables', 'I100'), { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.symlinkSync(realWork, symWork, 'dir');

      const insideMd = path.join(realWork, 'deliverables', 'I100', 'inside.md');
      const outsideMd = path.join(outsideDir, 'payroll.md');
      const outsideHtml = path.join(outsideDir, 'secret.html');
      fs.writeFileSync(insideMd, '# Inside Report\n\nINSIDE_AUTHORIZED_TOKEN\n', 'utf8');
      fs.writeFileSync(outsideMd, '# Confidential\n\nOUTSIDE_PAYROLL_SECRET\n', 'utf8');
      fs.writeFileSync(
        outsideHtml,
        '<!doctype html><html><body><p>OUTSIDE_HTML_SECRET</p></body></html>',
        'utf8',
      );

      // Symlink placed inside authorized workspace pointing to outside host file
      const escapeFileLink = path.join(realWork, 'deliverables', 'I100', 'escape-link.md');
      fs.symlinkSync(outsideMd, escapeFileLink);

      // Symlinked directory inside authorized workspace pointing to outside host dir
      const escapeDirLink = path.join(realWork, 'deliverables', 'I100', 'linked-outside');
      fs.symlinkSync(outsideDir, escapeDirLink, 'dir');
      const viaEscapedDir = path.join(escapeDirLink, 'secret.html');

      // 1. Authorized absolute & relative paths succeed (including through symlinked workspace root)
      const okAbs = readBoundedDeliverableSnippetBody(insideMd, { workspaceRoots: [symWork] });
      assert.ok(okAbs?.includes('INSIDE_AUTHORIZED_TOKEN'));
      const okViaSymRoot = readBoundedDeliverableSnippetBody(
        path.join(symWork, 'deliverables', 'I100', 'inside.md'),
        { workspaceRoots: [symWork] },
      );
      assert.ok(okViaSymRoot?.includes('INSIDE_AUTHORIZED_TOKEN'));
      const okRel = buildDeliverableSnippet(null, 'deliverables/I100/inside.md', 'INSIDE_AUTHORIZED_TOKEN', '', {
        workspaceRoots: [symWork],
      });
      assert.ok(okRel.includes('INSIDE_AUTHORIZED_TOKEN'));

      // 2. Unrooted or outside absolute paths and escaping symlinks MUST fail closed (return null / fallback to excerpt only)
      assert.equal(readBoundedDeliverableSnippetBody(insideMd, { workspaceRoots: [] }), null);
      assert.equal(readBoundedDeliverableSnippetBody(outsideMd, { workspaceRoots: [realWork, symWork] }), null);
      assert.equal(readBoundedDeliverableSnippetBody(outsideHtml, { workspaceRoots: [realWork] }), null);
      assert.equal(readBoundedDeliverableSnippetBody(escapeFileLink, { workspaceRoots: [realWork] }), null);
      assert.equal(readBoundedDeliverableSnippetBody(viaEscapedDir, { workspaceRoots: [realWork] }), null);
      assert.equal(
        readBoundedDeliverableSnippetBody('deliverables/I100/escape-link.md', { workspaceRoots: [realWork] }),
        null,
      );

      const snipOutside = buildDeliverableSnippet('Safe historical title', outsideMd, 'OUTSIDE_PAYROLL_SECRET', '', {
        workspaceRoots: [realWork],
      });
      assert.equal(snipOutside.includes('OUTSIDE_PAYROLL_SECRET'), false);

      const snipSymlink = buildDeliverableSnippet('Safe historical title', escapeFileLink, 'OUTSIDE_PAYROLL_SECRET', '', {
        workspaceRoots: [realWork],
      });
      assert.equal(snipSymlink.includes('OUTSIDE_PAYROLL_SECRET'), false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('retains clean English technical tokens in <script> data tables while rejecting JS code, CSS, URLs, and base64 blobs', () => {
    const html = `<!doctype html><html><body>
      <h1>Benchmark Report</h1>
      <script>
        const ROWS = [
          {
            id: "I102",
            path: "packages/gateway/src/routes/issue-diff.ts",
            fn: "verifyActorWorktree",
            col: "owner_exposed_at",
            commit: "f04a8c01b",
            metric: "2.08ms vs 7.07ms (100% recall)",
            title: "Gateway Diff Subprocess Storm",
            dataUri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
            url: "https://example.com/internal/asset.png",
            blob: "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5+/==",
            cssSelector: ".ticket-card > .badge",
            cssRule: "display: none",
            mime: "application/json",
            domGlobal: "document.cookie",
            jsCode: "function(x) { return x + 1; }",
            svgPath: "M0 0 L10 10 L20 0 Z"
          }
        ];
      </script>
    </body></html>`;
    const cleaned = extractCleanHtmlText(html);
    for (const expected of [
      'Benchmark Report',
      'I102',
      'packages/gateway/src/routes/issue-diff.ts',
      'verifyActorWorktree',
      'owner_exposed_at',
      'f04a8c01b',
      '2.08ms vs 7.07ms (100% recall)',
      'Gateway Diff Subprocess Storm',
    ]) {
      assert.ok(cleaned.includes(expected), `expected technical literal ${expected} in: ${cleaned}`);
    }
    for (const forbidden of [
      'iVBORw0KGgo',
      'https://example.com',
      'QUJDREVGR0hJSktMTU5P',
      '.ticket-card',
      'display: none',
      'application/json',
      'document.cookie',
      'function(x)',
      'M0 0 L10 10',
    ]) {
      assert.equal(cleaned.includes(forbidden), false, `must reject noisy literal ${forbidden} in: ${cleaned}`);
    }
  });

  it('reads deliverable snippets asynchronously with AbortSignal cancellation and zero sync openSync in searchAsync', async () => {
    const tmpRoot = makeTmpDir();
    const dbPath = path.join(tmpRoot, 'state.db');
    const tracesDir = path.join(tmpRoot, 'traces');
    const workDir = path.join(tmpRoot, 'workspace');
    const delivDir = path.join(workDir, 'deliverables', 'sample');
    fs.mkdirSync(delivDir, { recursive: true });
    const htmlPath = path.join(delivDir, 'async-report.html');
    fs.writeFileSync(
      htmlPath,
      '<!doctype html><html><body><h1>Async Audit</h1><p>ASYNC_SNIPPET_NEEDLE_7788 verified</p></body></html>',
      'utf8',
    );

    const aborted = new AbortController();
    aborted.abort();
    assert.equal(
      await readBoundedDeliverableSnippetBodyAsync(htmlPath, {
        workspaceRoots: [workDir],
        signal: aborted.signal,
      }),
      null,
      'pre-aborted signal must skip disk read immediately',
    );

    const asyncBody = await readBoundedDeliverableSnippetBodyAsync(htmlPath, { workspaceRoots: [workDir] });
    assert.ok(asyncBody?.includes('ASYNC_SNIPPET_NEEDLE_7788'));
    const asyncSnip = await buildDeliverableSnippetAsync(null, htmlPath, 'ASYNC_SNIPPET_NEEDLE_7788', '', {
      workspaceRoots: [workDir],
    });
    assert.ok(asyncSnip.includes('ASYNC_SNIPPET_NEEDLE_7788'));

    const kdb = openKernelDb(dbPath);
    try {
      const now = Date.now();
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, updated_at)
           VALUES ('agent1', 'root', 'Coordinator', NULL, NULL, 'idle', ?, ?)`,
        )
        .run(workDir, now);
      kdb.raw
        .prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, content_excerpt)
           VALUES ('issue', 'sample-99', 1, 'deliverables/sample/async-report.html', 'async-report.html', 'html', 'report', 'm1', 'agent1', ?, 0, 'Async Audit', '')`,
        )
        .run(now);
      kdb.raw
        .prepare(
          `INSERT INTO deliverables_fts_v3 (rowid, title, ref_or_path, issue_id, body)
           SELECT rowid, 'Async Audit', 'async-report.html deliverables/sample/async-report.html agent1', 'sample-99', 'async audit async snippet needle 7788 verified'
           FROM deliverables WHERE file_path = 'deliverables/sample/async-report.html'`,
        )
        .run();
    } finally {
      kdb.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx, { defaultRoots: [workDir] });

      // Pre-aborted searchAsync returns empty without polluting searchCache
      const abortedRes = await queries.searchAsync('ASYNC_SNIPPET_NEEDLE_7788', 10, 'deliverables', {
        fixed: true,
        signal: aborted.signal,
      });
      assert.deepEqual(abortedRes.hits, []);

      // Live searchAsync fixed=1 must resolve disk verification & snippet without calling fs.openSync
      const origOpenSync = fs.openSync;
      let syncOpens = 0;
      (fs as unknown as { openSync: typeof fs.openSync }).openSync = ((...args: Parameters<typeof fs.openSync>) => {
        if (String(args[0]).includes('async-report.html')) syncOpens += 1;
        return origOpenSync(...args);
      }) as typeof fs.openSync;
      try {
        const liveRes = await queries.searchAsync('ASYNC_SNIPPET_NEEDLE_7788', 10, 'deliverables', { fixed: true });
        assert.equal(liveRes.hits.length, 1);
        assert.ok(liveRes.hits[0]!.snippet.includes('ASYNC_SNIPPET_NEEDLE_7788'));
        assert.equal(syncOpens, 0, 'searchAsync must not call synchronous fs.openSync for deliverable snippets');
      } finally {
        (fs as unknown as { openSync: typeof fs.openSync }).openSync = origOpenSync;
      }
    } finally {
      roCtx.close();
    }
  });

  it('redacts credentials in disk snippet readers, legacy unredacted excerpts, and SearchReadOnlyQueries projections', async () => {
    const dir = makeTmpDir('leaf-deliv-snip-redact-');
    const workDir = path.join(dir, 'workspace');
    const delivDir = path.join(workDir, 'deliverables', 'audit');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(delivDir, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });

    const apiKey = ['sk', 'proj', 'SnippetReadSecret1234567890ABCD'].join('-');
    const stripeKey = ['sk', 'live', 'SnippetStripeSecret9876543210'].join('_');
    const envVal = 'opaque-snippet-env-secret-7744';

    const mdPath = path.join(delivDir, 'secrets.md');
    const htmlPath = path.join(delivDir, 'secrets.html');
    fs.writeFileSync(
      mdPath,
      `# Report\n\nSNIPPET_MD_ANCHOR_5510 key=${apiKey} OPENAI_API_KEY=${envVal}\n`,
      'utf8',
    );
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><body><h1>HTML Report</h1><p>SNIPPET_HTML_ANCHOR_5511 ${stripeKey} OPENAI_API_KEY=${envVal}</p></body></html>`,
      'utf8',
    );

    const syncMd = readBoundedDeliverableSnippetBody(mdPath, { workspaceRoots: [workDir] });
    const asyncMd = await readBoundedDeliverableSnippetBodyAsync(mdPath, { workspaceRoots: [workDir] });
    const syncHtmlVisible = readBoundedDeliverableSnippetBody(htmlPath, { workspaceRoots: [workDir], visibleHtmlOnly: true });
    const asyncHtmlVisible = await readBoundedDeliverableSnippetBodyAsync(htmlPath, { workspaceRoots: [workDir], visibleHtmlOnly: true });

    for (const body of [syncMd, asyncMd]) {
      assert.ok(body?.includes('SNIPPET_MD_ANCHOR_5510'));
      assert.ok(body?.includes('[REDACTED]'));
      assert.equal(body?.includes(apiKey), false);
      assert.equal(body?.includes(envVal), false);
    }
    for (const body of [syncHtmlVisible, asyncHtmlVisible]) {
      assert.ok(body?.includes('SNIPPET_HTML_ANCHOR_5511'));
      assert.ok(body?.includes('[REDACTED]'));
      assert.equal(body?.includes(stripeKey), false);
      assert.equal(body?.includes(envVal), false);
    }

    const legacyExcerpt = `LEGACY_EXCERPT_ANCHOR_5512 token=${apiKey} OPENAI_API_KEY=${envVal}`;
    const legacySyncSnip = buildDeliverableSnippet(legacyExcerpt, 'deliverables/audit/missing.md', 'LEGACY_EXCERPT_ANCHOR_5512');
    const legacyAsyncSnip = await buildDeliverableSnippetAsync(legacyExcerpt, 'deliverables/audit/missing.md', 'LEGACY_EXCERPT_ANCHOR_5512');
    for (const snip of [legacySyncSnip, legacyAsyncSnip]) {
      assert.ok(snip.includes('LEGACY_EXCERPT_ANCHOR_5512'));
      assert.ok(snip.includes('[REDACTED]'));
      assert.equal(snip.includes(apiKey), false);
      assert.equal(snip.includes(envVal), false);
    }

    const kdb = openKernelDb(dbPath);
    try {
      const now = Date.now();
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, updated_at)
           VALUES ('agent1', 'root', 'Coordinator', NULL, NULL, 'idle', ?, ?)`,
        )
        .run(workDir, now);
      const insDeliv = kdb.raw.prepare(
        `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, content_excerpt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'agent1', ?, 0, ?, ?)`,
      );
      insDeliv.run('issue', 'sample-10', 1, 'deliverables/audit/missing.md', 'missing.md', 'md', 'report', 'm1', now, `Legacy Audit ${apiKey}`, legacyExcerpt);
      insDeliv.run('issue', 'sample-10', 2, 'deliverables/audit/secrets.html', 'secrets.html', 'html', 'report', 'm2', now, 'HTML Audit', null);
      kdb.raw
        .prepare(
          `INSERT INTO deliverables_fts_v3 (rowid, title, ref_or_path, issue_id, body)
           SELECT rowid, title, file_path, source_id,
             CASE WHEN file_name = 'missing.md' THEN 'legacy excerpt anchor 5512' ELSE 'snippet html anchor 5511' END
           FROM deliverables`,
        )
        .run();
    } finally {
      kdb.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx, { defaultRoots: [workDir] });
      const syncRes = queries.search('LEGACY_EXCERPT_ANCHOR_5512', 10, 'deliverables');
      assert.equal(syncRes.hits.length, 1);
      assert.ok(syncRes.hits[0]!.snippet.includes('LEGACY_EXCERPT_ANCHOR_5512'));
      assert.equal(JSON.stringify(syncRes.hits[0]).includes(apiKey), false);
      assert.equal(JSON.stringify(syncRes.hits[0]).includes(envVal), false);

      const asyncRes = await queries.searchAsync('LEGACY_EXCERPT_ANCHOR_5512', 10, 'deliverables');
      assert.equal(asyncRes.hits.length, 1);
      assert.equal(JSON.stringify(asyncRes.hits[0]).includes(apiKey), false);
      assert.equal(JSON.stringify(asyncRes.hits[0]).includes(envVal), false);

      const consoleHtmlRes = await queries.searchAsync('SNIPPET_HTML_ANCHOR_5511', 10, 'deliverables', { consoleFeed: true });
      assert.equal(consoleHtmlRes.hits.length, 1);
      assert.ok(consoleHtmlRes.hits[0]!.snippet.includes('SNIPPET_HTML_ANCHOR_5511'));
      assert.equal(JSON.stringify(consoleHtmlRes.hits[0]).includes(stripeKey), false);
      assert.equal(JSON.stringify(consoleHtmlRes.hits[0]).includes(envVal), false);
    } finally {
      roCtx.close();
    }
  });
});
