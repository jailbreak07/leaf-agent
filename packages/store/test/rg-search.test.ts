import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { openKernelDb, rebuildAllSearchIndexesInTx } from '../../kernel/src/index.ts';
import {
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  normalizeSearchRoots,
  queryIssueList,
  resolveSearchRoots,
  searchWorkspaceFilesWithRg,
  splitSearchDirList,
  type SearchExecutionDiagnostics,
} from '../src/index.ts';
import { DEFAULT_RG_EXCLUDE_DIRS } from '../src/rg-search-roots.ts';
import { extractCleanHtmlText } from '../src/rg-search.ts';
import { useTempDirs } from './helpers/tmp.ts';

describe('streaming rg --json workspace search & queries-issues pre-LIMIT SQL filtering', () => {
  const { makeTempDir: makeTmpDir } = useTempDirs('leaf-rg-search-');

  it('supports -w, -F, -i, -g, -C, sensitive-file skip, early-stop at maxFiles, rc=2 partial success, and missing-rg fallback', async () => {
    const dir = makeTmpDir();
    const ws = path.join(dir, 'ws');
    const srcDir = path.join(ws, 'src');
    const docsDir = path.join(ws, 'docs');
    const blockedDir = path.join(ws, 'unreadable');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(docsDir, { recursive: true });
    fs.mkdirSync(blockedDir, { recursive: true });

    fs.writeFileSync(
      path.join(srcDir, 'consensus.ts'),
      'line1 before\nexport const algo = "raft"; // consensus core\nline3 after\n',
      'utf8',
    );
    fs.writeFileSync(path.join(srcDir, 'blog-draft.ts'), 'export const note = "draft craft overdraft";\n', 'utf8');
    fs.writeFileSync(path.join(docsDir, 'guide.md'), '# Guide\n\nUse RAFT consensus [exact] here.\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET_RAFT_TOKEN=raft\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'id_rsa'), 'PRIVATE KEY raft\n', 'utf8');
    fs.writeFileSync(path.join(blockedDir, 'secret.txt'), 'raft hidden\n', 'utf8');

    const wordRes = await searchWorkspaceFilesWithRg('raft', { roots: [ws], word: true, ignoreCase: true });
    assert.equal(wordRes.rgMissing, false);
    assert.deepEqual(wordRes.hits.map((h) => h.fileName).sort(), ['consensus.ts', 'guide.md']);

    const globCtxRes = await searchWorkspaceFilesWithRg('raft', {
      roots: [ws],
      word: true,
      globs: ['*.ts'],
      context: 1,
    });
    assert.equal(globCtxRes.hits.length, 1);
    assert.equal(globCtxRes.hits[0]!.fileName, 'consensus.ts');
    assert.equal(globCtxRes.hits[0]!.lineNumber, 2);
    assert.ok(globCtxRes.hits[0]!.contextLines.length >= 2, 'expected before/after context lines');
    assert.ok(globCtxRes.hits[0]!.snippet.includes('line1 before'));
    assert.ok(globCtxRes.hits[0]!.snippet.includes('line3 after'));

    const fixedRes = await searchWorkspaceFilesWithRg('[exact]', { roots: [ws], fixed: true });
    assert.equal(fixedRes.hits.length, 1);
    assert.equal(fixedRes.hits[0]!.fileName, 'guide.md');

    const exactDir = path.join(ws, 'exact5');
    fs.mkdirSync(exactDir, { recursive: true });
    for (let i = 0; i < 5; i += 1) {
      fs.writeFileSync(path.join(exactDir, `exact-${i}.txt`), `exact_five_token row ${i}\n`, 'utf8');
    }
    const exactRes = await searchWorkspaceFilesWithRg('exact_five_token', { roots: [exactDir], maxFiles: 5 });
    assert.equal(exactRes.hits.length, 5);
    assert.equal(exactRes.truncated, false, 'exact match count == maxFiles must NOT set truncated=true');
    assert.equal(exactRes.earlyStopped, false);

    const manyDir = path.join(ws, 'many');
    fs.mkdirSync(manyDir, { recursive: true });
    for (let i = 0; i < 40; i += 1) {
      fs.writeFileSync(
        path.join(manyDir, `file-${String(i).padStart(2, '0')}.txt`),
        `earlystop_marker_token row ${i}\n`,
        'utf8',
      );
    }
    const earlyRes = await searchWorkspaceFilesWithRg('earlystop_marker_token', { roots: [manyDir], maxFiles: 5 });
    assert.equal(earlyRes.hits.length, 5);
    assert.equal(earlyRes.truncated, true);
    assert.equal(earlyRes.earlyStopped, true);

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.chmodSync(blockedDir, 0o000);
      try {
        const partialRes = await searchWorkspaceFilesWithRg('raft', { roots: [ws], word: true });
        assert.ok(partialRes.hits.length >= 1, 'rc=2 must preserve streamed matches instead of throwing');
        assert.equal(partialRes.partial, true);
      } finally {
        fs.chmodSync(blockedDir, 0o755);
      }
    }

    const fallbackRes = await searchWorkspaceFilesWithRg('raft', {
      roots: [ws],
      word: true,
      globs: ['*.ts'],
      context: 1,
      rgBin: '/nonexistent/path/to/rg-binary-missing',
    });
    assert.equal(fallbackRes.rgMissing, true);
    assert.ok(fallbackRes.warnings.length >= 1);
    assert.equal(fallbackRes.hits.length, 1);
    assert.equal(fallbackRes.hits[0]!.fileName, 'consensus.ts');
    assert.ok(fallbackRes.hits[0]!.snippet.includes('line1 before'));

    const redosStart = Date.now();
    const redosRes = await searchWorkspaceFilesWithRg('(a+)+$', {
      roots: [ws],
      rgBin: '/nonexistent/path/to/rg-binary-missing',
    });
    assert.equal(redosRes.rgMissing, true);
    assert.ok(Date.now() - redosStart < 500);
  });

  it('B2: scopes default roots strictly, rejects out-of-workspace deliverable poisoning (/README.md, /etc/hosts, /tmp/x.md), and honors allowCwdFallback=false', () => {
    const dir = makeTmpDir('leaf-i3574-roots-');
    const activeProjDir = path.join(dir, 'active-proj');
    const skillsDir = path.join(activeProjDir, 'skills');
    const inWsDelivDir = path.join(activeProjDir, 'reports');
    const outsideDelivDir = path.join(dir, 'outside-deliv');
    const oldWorkerDir = path.join(dir, 'old-worker-wt');
    const explicitDir = path.join(dir, 'explicit-only');
    for (const d of [activeProjDir, skillsDir, inWsDelivDir, outsideDelivDir, oldWorkerDir, explicitDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE actors (id TEXT PRIMARY KEY, kind TEXT, status TEXT, work_dir TEXT, updated_at INTEGER);
        CREATE TABLE deliverables (file_path TEXT, at INTEGER);
      `);
      const now = Date.now();
      db.prepare(`INSERT INTO actors VALUES ('agent1', 'root', 'idle', ?, ?)`).run(activeProjDir, now);
      db.prepare(`INSERT INTO actors VALUES ('w-old', 'worker', 'exited', ?, ?)`).run(oldWorkerDir, now - 1000);
      db.prepare(`INSERT INTO deliverables VALUES (?, ?)`).run('/README.md', now + 4);
      db.prepare(`INSERT INTO deliverables VALUES (?, ?)`).run('/etc/hosts', now + 3);
      db.prepare(`INSERT INTO deliverables VALUES (?, ?)`).run('/tmp/report.md', now + 2);
      db.prepare(`INSERT INTO deliverables VALUES (?, ?)`).run(path.join(outsideDelivDir, 'evil.md'), now + 1);
      db.prepare(`INSERT INTO deliverables VALUES (?, ?)`).run(path.join(inWsDelivDir, 'report.md'), now);

      const defaultRoots = resolveSearchRoots(db, { allowCwdFallback: false });
      assert.deepEqual(defaultRoots, [fs.realpathSync(activeProjDir)], 'poisonous deliverables must NEVER enter or prune activeProjDir');
      assert.ok(!defaultRoots.includes('/'));
      assert.ok(!defaultRoots.includes('/etc'));
      assert.ok(!defaultRoots.includes('/tmp'));
      assert.ok(!defaultRoots.includes(fs.realpathSync(outsideDelivDir)));
      assert.ok(!defaultRoots.includes(fs.realpathSync(oldWorkerDir)));

      const dbRel = new DatabaseSync(':memory:');
      try {
        dbRel.exec(`CREATE TABLE actors (id TEXT PRIMARY KEY, kind TEXT, status TEXT, work_dir TEXT, updated_at INTEGER);`);
        dbRel.prepare(`INSERT INTO actors VALUES ('root', 'root', 'idle', '.', ?)`).run(now);
        assert.deepEqual(resolveSearchRoots(dbRel, { allowCwdFallback: false }), []);
      } finally {
        dbRel.close();
      }

      const allRoots = resolveSearchRoots(db, { allWorkspaces: true });
      assert.ok(allRoots.includes(fs.realpathSync(oldWorkerDir)), '--all-workspaces must include historical worker work_dir');

      const pathRoots = resolveSearchRoots(db, { paths: [explicitDir] });
      assert.deepEqual(pathRoots, [fs.realpathSync(explicitDir)]);
    } finally {
      db.close();
    }
  });

  it('F6 fix: queryIssueList applies SQL WHERE status/project filters BEFORE LIMIT on FTS5 v2 queries', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE issues (
          id TEXT PRIMARY KEY, num INTEGER, title TEXT, body TEXT, status TEXT,
          priority INTEGER, project_id TEXT, assignee_id TEXT, parent_id TEXT,
          created_by TEXT, participants TEXT, need_approval INTEGER, defer_until INTEGER,
          created_at INTEGER, updated_at INTEGER, meta TEXT
        );
        CREATE VIRTUAL TABLE issues_fts_v2 USING fts5(
          id, title, body, content='', contentless_delete=1, tokenize='porter unicode61'
        );
      `);
      const ins = db.prepare(
        `INSERT INTO issues VALUES (?, ?, ?, ?, ?, 2, ?, NULL, NULL, 'root', '[]', 0, NULL, ?, ?, '{}')`,
      );
      const insFts = db.prepare(`INSERT INTO issues_fts_v2 (rowid, id, title, body) VALUES (?, ?, ?, ?)`);

      for (let i = 1; i <= 25; i += 1) {
        const res = ins.run(`I${i}`, i, `raft raft closed ${i}`, 'raft consensus', 'done', 'proj-a', i, i);
        insFts.run(Number(res.lastInsertRowid), `I${i}`, `raft raft closed ${i}`, 'raft consensus');
      }
      const openRes = ins.run('I999', 999, 'open target', 'single raft mention', 'todo', 'proj-a', 1000, 1000);
      insFts.run(Number(openRes.lastInsertRowid), 'I999', 'open target', 'single raft mention');

      const activeHits = queryIssueList(db, { status: 'active', grep: 'raft', limit: 5 });
      assert.equal(activeHits.length, 1);
      assert.equal(activeHits[0]!.id, 'I999');
    } finally {
      db.close();
    }
  });
});

describe('rg-search root & glob exclusions', () => {
  const { makeTempDir: makeTmpDir } = useTempDirs('leaf-i3600-rg-');

  it('excludes held, closed, and worker actors from default resolveSearchRoots, includes self held actorId and allWorkspaces', () => {
    const dir = makeTmpDir('leaf-search-roots-');
    const activeDir = path.join(dir, 'active-root');
    const heldDir = path.join(dir, 'held-worker');
    const heldRootDir = path.join(dir, 'held-root');
    const closedDir = path.join(dir, 'closed-root');
    for (const d of [activeDir, heldDir, heldRootDir, closedDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE actors (id TEXT PRIMARY KEY, kind TEXT, status TEXT, work_dir TEXT, updated_at INTEGER);
        CREATE TABLE deliverables (file_path TEXT, at INTEGER);
      `);
      const now = Date.now();
      db.prepare(`INSERT INTO actors VALUES ('r-active', 'root', 'idle', ?, ?)`).run(activeDir, now);
      db.prepare(`INSERT INTO actors VALUES ('w-held', 'worker', 'held', ?, ?)`).run(heldDir, now + 10);
      db.prepare(`INSERT INTO actors VALUES ('r-held', 'root', 'held', ?, ?)`).run(heldRootDir, now + 20);
      db.prepare(`INSERT INTO actors VALUES ('r-closed', 'root', 'closed', ?, ?)`).run(closedDir, now + 30);

      const realActive = fs.realpathSync(activeDir);
      const realHeld = fs.realpathSync(heldDir);
      const realHeldRoot = fs.realpathSync(heldRootDir);

      assert.deepEqual(resolveSearchRoots(db, { allowCwdFallback: false }), [realActive]);

      const heldSelfRoots = resolveSearchRoots(db, { allowCwdFallback: false, actorId: 'w-held' });
      assert.ok(heldSelfRoots.includes(realHeld), 'held worker must see its own work_dir');
      assert.ok(heldSelfRoots.includes(realActive), 'active root still included');
      assert.ok(!heldSelfRoots.includes(realHeldRoot), 'unrelated held root must remain excluded');

      const heldRootSelfRoots = resolveSearchRoots(db, { allowCwdFallback: false, actorId: 'r-held' });
      assert.ok(heldRootSelfRoots.includes(realHeldRoot), 'held root must see its own work_dir');
      assert.ok(!heldRootSelfRoots.includes(realHeld), 'unrelated held worker must remain excluded');

      const allRoots = resolveSearchRoots(db, { allowCwdFallback: false, allWorkspaces: true });
      assert.ok(allRoots.includes(realActive));
      assert.ok(allRoots.includes(realHeld));
      assert.ok(allRoots.includes(realHeldRoot));
    } finally {
      db.close();
    }
  });

  it('skips node_modules, .worktrees, dist, target, venv in non-git workspaces unless explicitly targeted by positive globs', async () => {
    const dir = makeTmpDir('leaf-i3600-globs-');
    const ws = path.join(dir, 'nongit-ws');
    const srcDir = path.join(ws, 'src');
    const nmDir = path.join(ws, 'node_modules', 'pkg');
    const wtDir = path.join(ws, '.worktrees', 'branch-a');
    const distDir = path.join(ws, 'dist');
    const targetDir = path.join(ws, 'target', 'debug');
    const venvDir = path.join(ws, 'venv', 'lib');
    const dotVenvDir = path.join(ws, '.venv', 'lib');
    const nextDir = path.join(ws, '.next', 'cache');
    const viteTempDir = path.join(ws, '.vite-temp');

    for (const d of [srcDir, nmDir, wtDir, distDir, targetDir, venvDir, dotVenvDir, nextDir, viteTempDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const token = 'i3600_unique_needle_98765';
    fs.writeFileSync(path.join(srcDir, 'app.ts'), `export const v = "${token}";\n`, 'utf8');
    fs.writeFileSync(path.join(nmDir, 'dep.js'), `module.exports = "${token}";\n`, 'utf8');
    fs.writeFileSync(path.join(wtDir, 'wt.ts'), `export const wt = "${token}";\n`, 'utf8');
    fs.writeFileSync(path.join(distDir, 'bundle.js'), `var b = "${token}";\n`, 'utf8');
    fs.writeFileSync(path.join(targetDir, 'out.txt'), `${token}\n`, 'utf8');
    fs.writeFileSync(path.join(venvDir, 'mod.py'), `x = "${token}"\n`, 'utf8');
    fs.writeFileSync(path.join(dotVenvDir, 'mod2.py'), `x = "${token}"\n`, 'utf8');
    fs.writeFileSync(path.join(nextDir, 'chunk.js'), `var n = "${token}";\n`, 'utf8');
    fs.writeFileSync(path.join(viteTempDir, 't.js'), `var t = "${token}";\n`, 'utf8');

    const defRes = await searchWorkspaceFilesWithRg(token, { roots: [ws] });
    assert.equal(defRes.rgMissing, false);
    assert.deepEqual(defRes.hits.map((h) => h.fileName), ['app.ts']);

    const distRes = await searchWorkspaceFilesWithRg(token, { roots: [ws], globs: ['**/dist/**'] });
    assert.deepEqual(distRes.hits.map((h) => h.fileName), ['bundle.js']);

    // Ripgrep keeps its built-in node_modules ignore for a workspace root even
    // when a positive glob mentions that directory. An explicit root is the
    // supported way to search a dependency tree and still exercises the
    // positive-glob path without relying on rg's ignore implementation.
    const nmRes = await searchWorkspaceFilesWithRg(token, { roots: [nmDir], globs: ['**/node_modules/**'] });
    assert.deepEqual(nmRes.hits.map((h) => h.fileName), ['dep.js']);

    const directWtRes = await searchWorkspaceFilesWithRg(token, { roots: [wtDir] });
    assert.deepEqual(directWtRes.hits.map((h) => h.fileName), ['wt.ts']);
  });

  it('B1 + NB1: directory-only !**/dir/ prevents *.js leakage, honors **/dist/** override, and prunes nested/sibling dirs across multi-root searches (rg + Node fallback parity)', async () => {
    const dir = makeTmpDir('leaf-i3600-b1-nb1-');
    const ws = path.join(dir, 'ws');
    const wtRoot = path.join(dir, '.worktrees', 'w1');
    const explicitDistRoot = path.join(dir, 'explicit-parent', 'dist');
    const siblingRoot = path.join(dir, 'sibling');
    const token = 'i3600_b1_nb1_pruning_token';

    const seedFile = (filePath: string) => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `export const marker = "${token}";\n`, 'utf8');
    };

    seedFile(path.join(ws, 'src', 'ok.js'));
    seedFile(path.join(ws, 'dist', 'bundle.js'));
    seedFile(path.join(ws, 'dist', 'sub', 'deep.js'));
    seedFile(path.join(ws, 'node_modules', 'top.js'));
    seedFile(path.join(ws, 'node_modules', 'pkg', 'dep.js'));

    seedFile(path.join(wtRoot, 'wt-main.ts'));
    seedFile(path.join(wtRoot, 'dist', 'wt-nested-dist.ts'));
    seedFile(path.join(wtRoot, 'node_modules', 'wt-nested-nm.ts'));
    seedFile(path.join(wtRoot, '.worktrees', 'inner', 'wt-inner.ts'));

    seedFile(path.join(explicitDistRoot, 'root-dist.js'));
    seedFile(path.join(explicitDistRoot, 'sub', 'root-dist-sub.js'));
    seedFile(path.join(explicitDistRoot, 'dist', 'nested-dist.js'));
    seedFile(path.join(explicitDistRoot, 'node_modules', 'nested-nm.js'));

    seedFile(path.join(siblingRoot, 'sib-main.ts'));
    seedFile(path.join(siblingRoot, 'dist', 'sib-dist.ts'));
    seedFile(path.join(siblingRoot, 'node_modules', 'sib-nm.ts'));
    seedFile(path.join(siblingRoot, '.worktrees', 's1', 'sib-wt.ts'));

    for (const mode of [
      { label: 'rg', rgBin: undefined as string | undefined },
      { label: 'fallback', rgBin: '/nonexistent/path/to/rg-missing-b1' },
    ]) {
      const jsRes = await searchWorkspaceFilesWithRg(token, { roots: [ws], globs: ['*.js'], rgBin: mode.rgBin });
      assert.deepEqual(jsRes.hits.map((h) => h.fileName).sort(), ['ok.js'], `[${mode.label}] *.js must not leak dist/node_modules`);

      const distOverrideRes = await searchWorkspaceFilesWithRg(token, { roots: [ws], globs: ['**/dist/**'], rgBin: mode.rgBin });
      assert.deepEqual(distOverrideRes.hits.map((h) => h.fileName).sort(), ['bundle.js', 'deep.js'], `[${mode.label}] **/dist/** override`);

      const wtMultiRes = await searchWorkspaceFilesWithRg(token, { roots: [wtRoot, siblingRoot], rgBin: mode.rgBin });
      assert.deepEqual(wtMultiRes.hits.map((h) => h.fileName).sort(), ['sib-main.ts', 'wt-main.ts'], `[${mode.label}] multi-root wt+sibling`);

      const distMultiRes = await searchWorkspaceFilesWithRg(token, { roots: [explicitDistRoot, siblingRoot], rgBin: mode.rgBin });
      assert.deepEqual(distMultiRes.hits.map((h) => h.fileName).sort(), ['root-dist-sub.js', 'root-dist.js', 'sib-main.ts'], `[${mode.label}] multi-root dist+sibling`);

      const singleFileRes = await searchWorkspaceFilesWithRg(token, { roots: [path.join(explicitDistRoot, 'root-dist.js')], rgBin: mode.rgBin });
      assert.deepEqual(singleFileRes.hits.map((h) => h.fileName), ['root-dist.js'], `[${mode.label}] single-file root inside dist/`);
    }
  });
});

describe('rg multi-word intersection, dash safety & clean HTML snippets', () => {
  const { makeTempDir: makeTmpDir, makeStoreEnv } = useTempDirs('leaf-i3634-');

  it('performs rg multi-word file intersection, respects -F/regex modes, and guards leading-dash tokens safely', async () => {
    const ws = makeTmpDir('leaf-i3634-rg-multi-');
    fs.writeFileSync(path.join(ws, 'both.md'), '# 工单系统设计\n\n第 10 节：自定义扩展字段与过滤条件。\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'only-ticket.md'), '# 工单流程\n\n仅包含工单说明。\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'only-field.md'), '# 字段字典\n\n仅包含字段定义。\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'cli-flags.txt'), 'usage: tool -flag --custom-opt enabled\nsecond line: 工单配置项\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'regex-target.txt'), 'alpha123beta line\nexact space query: 工单 字段\n', 'utf8');

    const multiRes = await searchWorkspaceFilesWithRg('工单 字段', { roots: [ws] });
    assert.equal(multiRes.rgMissing, false);
    assert.deepEqual(multiRes.hits.map((h) => h.fileName).sort(), ['both.md', 'regex-target.txt']);
    const bothHit = multiRes.hits.find((h) => h.fileName === 'both.md')!;
    assert.ok(bothHit.snippet.includes('工单') && bothHit.snippet.includes('字段'), `got snippet: ${bothHit.snippet}`);

    const fixedRes = await searchWorkspaceFilesWithRg('工单 字段', { roots: [ws], fixed: true });
    assert.deepEqual(fixedRes.hits.map((h) => h.fileName), ['regex-target.txt']);

    const regexRes = await searchWorkspaceFilesWithRg('alpha[0-9]+beta', { roots: [ws] });
    assert.deepEqual(regexRes.hits.map((h) => h.fileName), ['regex-target.txt']);

    const singleDash = await searchWorkspaceFilesWithRg('-flag', { roots: [ws] });
    assert.deepEqual(singleDash.hits.map((h) => h.fileName), ['cli-flags.txt']);
    assert.equal(singleDash.warnings.length, 0);

    const multiDash = await searchWorkspaceFilesWithRg('-flag 工单', { roots: [ws] });
    assert.deepEqual(multiDash.hits.map((h) => h.fileName), ['cli-flags.txt']);
    assert.equal(multiDash.warnings.length, 0);

    const doubleDash = await searchWorkspaceFilesWithRg('--custom-opt -flag', { roots: [ws] });
    assert.deepEqual(doubleDash.hits.map((h) => h.fileName), ['cli-flags.txt']);

    const fallbackRes = await searchWorkspaceFilesWithRg('工单 字段', {
      roots: [ws],
      rgBin: '/nonexistent/rg-missing-binary',
    });
    assert.equal(fallbackRes.rgMissing, true);
    assert.deepEqual(fallbackRes.hits.map((h) => h.fileName).sort(), ['both.md', 'regex-target.txt']);
  });

  it('extracts clean human HTML snippets from interactive HTML (<style>, <svg>, DOM tags, entities & <script> CJK literals)', async () => {
    const ws = makeTmpDir('leaf-i3634-html-');
    const htmlContent = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>统一搜索架构报告</title>
  <style>
    .ticket-card { color: #123456; /* 工单字段样式噪音 */ }
    body > main { display: grid; }
  </style>
</head>
<body>
  <!-- 内部注释：<li><strong>不应该出现</strong></li> -->
  <svg viewBox="0 0 100 100"><path d="M0 0 L10 10" /><text>SVG矢量图表标签</text></svg>
  <main>
    <ul>
      <li><strong><code>工单字段</code></strong>：支持自定义属性 &rarr; 快捷键 &#8984;K &nbsp; 对比 &lt;a&gt; &amp; &quot;b&quot; &times; 2</li>
    </ul>
  </main>
  <script>
    // don't break on comment apostrophe!
    const REPORT_DATA = [
      {
        id: "I3634",
        title: "桌面端打包与检索优化",
        summary: "在 <strong>交互式页面</strong> 中保留中文数据说明 &rarr; 零标签污染"
      }
    ];
    function render() { return REPORT_DATA.length; }
  </script>
</body>
</html>
`;
    fs.writeFileSync(path.join(ws, 'interactive-report.html'), htmlContent, 'utf8');

    const cleaned = extractCleanHtmlText(htmlContent);
    assert.ok(!cleaned.includes('<style'), 'must strip <style>');
    assert.ok(!cleaned.includes('ticket-card'), 'must strip CSS rules');
    assert.ok(!cleaned.includes('工单字段样式噪音'), 'must strip CSS comments inside <style>');
    assert.ok(!cleaned.includes('SVG矢量图表标签'), 'must strip <svg> block');
    assert.ok(!cleaned.includes('不应该出现'), 'must strip HTML comments');
    assert.ok(!cleaned.includes('<li>') && !cleaned.includes('<strong>') && !cleaned.includes('<code>'), 'must strip DOM tags');
    assert.ok(!cleaned.includes('function render'), 'must strip JS code boilerplate');
    assert.ok(cleaned.includes('工单字段：支持自定义属性 → 快捷键 ⌘K 对比 <a> & "b" × 2'), `decoded DOM text mismatch: ${cleaned}`);
    assert.ok(cleaned.includes('桌面端打包与检索优化'), `must preserve <script> CJK literal: ${cleaned}`);
    assert.ok(cleaned.includes('在 交互式页面 中保留中文数据说明 → 零标签污染'), `must clean HTML inside <script> CJK literal: ${cleaned}`);

    const domRes = await searchWorkspaceFilesWithRg('工单字段', { roots: [ws] });
    assert.equal(domRes.hits.length, 1);
    const domSnippet = domRes.hits[0]!.snippet;
    assert.ok(domSnippet.includes('工单字段'), `expected match in snippet: ${domSnippet}`);
    assert.ok(domSnippet.includes('→') && domSnippet.includes('⌘K'), `expected decoded entities: ${domSnippet}`);
    assert.ok(!/<\/?(?:li|strong|code|style|svg|script)\b/i.test(domSnippet), `raw HTML tags leaked: ${domSnippet}`);

    const scriptRes = await searchWorkspaceFilesWithRg('桌面端打包', { roots: [ws] });
    assert.equal(scriptRes.hits.length, 1);
    const scriptSnippet = scriptRes.hits[0]!.snippet;
    assert.ok(scriptSnippet.includes('桌面端打包与检索优化'), `expected script CJK literal: ${scriptSnippet}`);
    assert.ok(!scriptSnippet.includes('const REPORT_DATA') && !scriptSnippet.includes('function render'), `JS boilerplate leaked: ${scriptSnippet}`);
    assert.ok(!/<\/?(?:li|strong|code|script)\b/i.test(scriptSnippet), `raw HTML tags leaked: ${scriptSnippet}`);

    const { dbPath, tracesDir } = makeStoreEnv('leaf-i3634-docs-db-');
    const db = openKernelDb(dbPath);
    db.close();

    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx, { defaultRoots: [ws] });
      const asyncRes = await queries.searchAsync('工单字段 桌面端打包', 10, 'docs');
      assert.equal(asyncRes.hits.length, 1);
      assert.equal(asyncRes.hits[0]!.kind, 'docs');
      assert.equal(asyncRes.hits[0]!.file_name, 'interactive-report.html');
      assert.ok(!/<\/?(?:li|strong|code|style|svg|script)\b/i.test(asyncRes.hits[0]!.snippet));
    } finally {
      storeCtx.close();
    }
  });

  it('B1: never leaks raw JS/CSS/comments from unclosed <script>, unclosed <!-- with >, nested/unclosed <svg>, or >512 KiB multi-line <script> blocks', async () => {
    const unclosedScriptWithCjk = extractCleanHtmlText(
      '<p>Hello</p><script>const secret = 123; alert(1); const title = "中文标题";',
    );
    assert.equal(unclosedScriptWithCjk, 'Hello 中文标题');
    assert.ok(!unclosedScriptWithCjk.includes('const secret'));
    assert.ok(!unclosedScriptWithCjk.includes('alert'));

    assert.equal(extractCleanHtmlText('<p>Visible</p><script>const secret = 123; alert(1);'), 'Visible');
    const unclosedComment = extractCleanHtmlText('<p>Hi</p><!-- x > secret comment');
    assert.equal(unclosedComment, 'Hi');
    assert.ok(!unclosedComment.includes('secret comment'));

    assert.equal(
      extractCleanHtmlText('<p>Start</p><svg><svg /><svg><text>deep</text></svg><text>outer</text></svg><p>End</p><style>.a{color:red}'),
      'Start End',
    );
    assert.equal(extractCleanHtmlText('<p>Keep</p><div data-unclosed="abc'), 'Keep');

    const ws = makeTmpDir('leaf-i3634-large-html-');
    const fillerLine = '  const pad = "abcdefghijklmnopqrstuvwxyz0123456789";\n';
    const fillerCount = Math.ceil((540 * 1024) / fillerLine.length);
    const largeHtml = [
      '<!doctype html><html><body>',
      '<p>Top visible header</p>',
      '<script>',
      fillerLine.repeat(fillerCount),
      '  const secret = "abc"; // 大文件脚本注释命中',
      '  const secretVar = 999; const label = "大文件脚本中文标题";',
      '</script>',
      '<style>',
      '  /* 大文件样式注释命中 */',
      '  .hidden-cls { display: none; }',
      '</style>',
      '<!--',
      '  大文件多行注释命中 > 仍然在注释内',
      '-->',
      '<main><p><strong>大文件可见正文</strong> &rarr; 正常展示</p></main>',
      '</body></html>',
    ].join('\n');
    const largePath = path.join(ws, 'huge-report.html');
    fs.writeFileSync(largePath, largeHtml, 'utf8');
    assert.ok(fs.statSync(largePath).size > 512 * 1024, 'fixture must exceed 512 KiB');

    const jsCommentRes = await searchWorkspaceFilesWithRg('大文件脚本注释命中', { roots: [ws] });
    assert.equal(jsCommentRes.hits.length, 1);
    assert.ok(!jsCommentRes.hits[0]!.snippet.includes('const secret'));
    assert.ok(!jsCommentRes.hits[0]!.snippet.includes('"abc"'));

    const jsLitRes = await searchWorkspaceFilesWithRg('大文件脚本中文标题', { roots: [ws] });
    assert.equal(jsLitRes.hits.length, 1);
    assert.ok(jsLitRes.hits[0]!.snippet.includes('大文件脚本中文标题'));
    assert.ok(!jsLitRes.hits[0]!.snippet.includes('const secretVar') && !jsLitRes.hits[0]!.snippet.includes('999'));

    const cssRes = await searchWorkspaceFilesWithRg('大文件样式注释命中', { roots: [ws] });
    assert.equal(cssRes.hits.length, 1);
    assert.equal(cssRes.hits[0]!.snippet, '');

    const commentRes = await searchWorkspaceFilesWithRg('大文件多行注释命中', { roots: [ws] });
    assert.equal(commentRes.hits.length, 1);
    assert.equal(commentRes.hits[0]!.snippet, '');

    const domAfterRes = await searchWorkspaceFilesWithRg('大文件可见正文', { roots: [ws] });
    assert.equal(domAfterRes.hits.length, 1);
    assert.ok(domAfterRes.hits[0]!.snippet.includes('大文件可见正文 → 正常展示'));
  });

  it('B2: linear-time O(N) performance gate on 20,000 repeated unclosed block tags (<svg>, <script>, <style>, <!--)', () => {
    const cases: ReadonlyArray<[string, string]> = [
      ['<svg>', '<svg>'.repeat(20_000)],
      ['<script>', '<script>'.repeat(20_000)],
      ['<style>', '<style>'.repeat(20_000)],
      ['<!--', '<!--'.repeat(20_000)],
    ];
    for (const [label, payload] of cases) {
      const start = performance.now();
      const out = extractCleanHtmlText(payload);
      const elapsedMs = performance.now() - start;
      assert.equal(out, '', `${label} repeated payload must produce empty text`);
      assert.ok(elapsedMs < 100, `${label} x20,000 took ${elapsedMs.toFixed(1)}ms (budget < 100ms)`);
    }
  });

  it('NB3 & NB4: multi-word rg aborts cleanly without un-intersected leaks, and Node fallback honors -w word boundaries', async () => {
    const ws = makeTmpDir('leaf-i3634-nb3-nb4-');
    fs.writeFileSync(path.join(ws, 'exact-words.txt'), 'alpha token\n(beta) match\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'partial-word.txt'), 'alpha token\nfoobeta and beta_2\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'only-alpha.txt'), 'alpha token only\n', 'utf8');

    const wordFallbackRes = await searchWorkspaceFilesWithRg('alpha beta', {
      roots: [ws],
      word: true,
      rgBin: '/nonexistent/rg-missing-binary',
    });
    assert.equal(wordFallbackRes.rgMissing, true);
    assert.deepEqual(wordFallbackRes.hits.map((h) => h.fileName), ['exact-words.txt']);

    const substrFallbackRes = await searchWorkspaceFilesWithRg('alpha beta', {
      roots: [ws],
      rgBin: '/nonexistent/rg-missing-binary',
    });
    assert.deepEqual(substrFallbackRes.hits.map((h) => h.fileName).sort(), ['exact-words.txt', 'partial-word.txt']);

    const ac = new AbortController();
    ac.abort();
    const abortedRes = await searchWorkspaceFilesWithRg('alpha beta', { roots: [ws], signal: ac.signal });
    assert.equal(abortedRes.hits.length, 0);
    assert.equal(abortedRes.earlyStopped, true);
    assert.equal(abortedRes.truncated, true);
  });
});

describe('multi-directory LEAF_SKILLS_DIR resolution and search & docs actorScope fail-closed', () => {
  const { makeTempDir: makeTmpDir, makeStoreEnv } = useTempDirs('leaf-skills-docs-');

  it('splitSearchDirList splits by POSIX/Windows delimiter, trims, drops empties/NUL, and deduplicates in order', () => {
    assert.deepEqual(splitSearchDirList(undefined), []);
    assert.deepEqual(splitSearchDirList(null), []);
    assert.deepEqual(splitSearchDirList(''), []);
    assert.deepEqual(splitSearchDirList('   '), []);
    assert.deepEqual(splitSearchDirList(':::'), []);
    assert.deepEqual(splitSearchDirList(' :  : ', ':'), []);
    assert.deepEqual(
      splitSearchDirList(' /opt/leaf/skills : : /srv/extra-skills : /opt/leaf/skills : /bad\0path ', ':'),
      ['/opt/leaf/skills', '/srv/extra-skills'],
    );
    assert.deepEqual(
      splitSearchDirList(' C:\\leaf\\skills ; ; D:\\opt-skills ; C:\\leaf\\skills ; ', ';'),
      ['C:\\leaf\\skills', 'D:\\opt-skills'],
    );
  });

  it('resolveSearchRoots splits multi-dir LEAF_SKILLS_DIR in default and allWorkspaces modes, skipping missing/invalid entries while retaining all valid dirs', () => {
    const dir = makeTmpDir();
    const projectDir = path.join(dir, 'project');
    const oldWorkerDir = path.join(dir, 'old-worker');
    const skillsA = path.join(dir, 'skills-a');
    const skillsB = path.join(dir, 'skills-b');
    const symlinkToA = path.join(dir, 'skills-a-link');
    const missingA = path.join(dir, 'does-not-exist-a');
    const missingB = path.join(dir, 'does-not-exist-b');

    for (const d of [projectDir, oldWorkerDir, skillsA, skillsB]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.symlinkSync(skillsA, symlinkToA);

    const multiSkillsEnv = [
      '',
      `  ${missingA}  `,
      `  ${skillsA}  `,
      'relative/skills-dir',
      '/etc',
      '/tmp',
      '',
      skillsB,
      symlinkToA,
      missingB,
      skillsA,
    ].join(path.delimiter);

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE actors (id TEXT PRIMARY KEY, kind TEXT, status TEXT, work_dir TEXT, updated_at INTEGER);
        CREATE TABLE deliverables (file_path TEXT, at INTEGER);
      `);
      const now = Date.now();
      db.prepare(`INSERT INTO actors VALUES ('agent1', 'root', 'idle', ?, ?)`).run(projectDir, now);
      db.prepare(`INSERT INTO actors VALUES ('w-old', 'worker', 'exited', ?, ?)`).run(oldWorkerDir, now - 1000);

      const defaultRoots = resolveSearchRoots(db, { allowCwdFallback: false, env: { LEAF_SKILLS_DIR: multiSkillsEnv } });
      assert.deepEqual(
        [...defaultRoots].sort(),
        [fs.realpathSync(projectDir), fs.realpathSync(skillsA), fs.realpathSync(skillsB)].sort(),
      );

      const skillsOnlyRoots = resolveSearchRoots(null, { allowCwdFallback: false, env: { LEAF_SKILLS_DIR: multiSkillsEnv } });
      assert.deepEqual([...skillsOnlyRoots].sort(), [fs.realpathSync(skillsA), fs.realpathSync(skillsB)].sort());

      const allWsRoots = resolveSearchRoots(db, {
        allWorkspaces: true,
        allowCwdFallback: false,
        env: { LEAF_SKILLS_DIR: multiSkillsEnv },
      });
      assert.deepEqual(
        [...allWsRoots].sort(),
        [fs.realpathSync(projectDir), fs.realpathSync(oldWorkerDir), fs.realpathSync(skillsA), fs.realpathSync(skillsB)].sort(),
      );

      const boundedRoots = resolveSearchRoots(null, {
        allowCwdFallback: false,
        allowedRoots: [skillsA],
        env: { LEAF_SKILLS_DIR: [skillsA, skillsB].join(path.delimiter) },
      });
      assert.deepEqual(boundedRoots, [fs.realpathSync(skillsA)]);
    } finally {
      db.close();
    }
  });

  it('preserves opt-in nested skills root behind a hidden operational segment (skills/.github/opt-in-ops) while pruning normal covered subdirs and keeping sibling valid roots', () => {
    const dir = makeTmpDir();
    const skillsRoot = path.join(dir, 'skills');
    const regularSkill = path.join(skillsRoot, 'artifacts');
    const hiddenDir = path.join(skillsRoot, '.github');
    const optInSkill = path.join(hiddenDir, 'opt-in-ops');
    fs.mkdirSync(regularSkill, { recursive: true });
    fs.mkdirSync(optInSkill, { recursive: true });

    const nestedOptIn = resolveSearchRoots(null, {
      allowCwdFallback: false,
      env: { LEAF_SKILLS_DIR: [skillsRoot, optInSkill].join(path.delimiter) },
    });
    assert.deepEqual([...nestedOptIn].sort(), [fs.realpathSync(skillsRoot), fs.realpathSync(optInSkill)].sort());

    assert.deepEqual(normalizeSearchRoots([skillsRoot, regularSkill]), [fs.realpathSync(skillsRoot)]);

    const dotBasenameSibling = resolveSearchRoots(null, {
      allowCwdFallback: false,
      env: { LEAF_SKILLS_DIR: [skillsRoot, hiddenDir].join(path.delimiter) },
    });
    assert.deepEqual(dotBasenameSibling, [fs.realpathSync(skillsRoot)]);
  });

  it('end-to-end search (rg, pure-Node fallback, and SearchReadOnlyQueries.searchAsync) finds skills across all valid LEAF_SKILLS_DIR entries', async () => {
    const { dir, dbPath, tracesDir } = makeStoreEnv();
    const wsDir = path.join(dir, 'workspace');
    const skillsRoot = path.join(dir, 'bundled-skills');
    const artifactsSkill = path.join(skillsRoot, 'artifacts');
    const optInSkill = path.join(skillsRoot, '.github', 'opt-in-ops');
    const extraSkillsDir = path.join(dir, 'extra-skills', 'custom-ops');
    const missingSkillsDir = path.join(dir, 'missing-skills-dir');
    for (const d of [wsDir, artifactsSkill, optInSkill, extraSkillsDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const token = 'MultiSkillsSentinelToken';
    const artifactsFile = path.join(artifactsSkill, 'SKILL.md');
    const optInFile = path.join(optInSkill, 'SKILL.md');
    const extraSkillFile = path.join(extraSkillsDir, 'SKILL.md');
    fs.writeFileSync(artifactsFile, `# Artifacts Skill\nAnchor: ${token} artifacts\n`, 'utf8');
    fs.writeFileSync(optInFile, `# Opt-In Ops Skill\nAnchor: ${token} opt-in-ops\n`, 'utf8');
    fs.writeFileSync(extraSkillFile, `# Custom Ops Skill\nAnchor: ${token} custom-ops\n`, 'utf8');

    const leafSkillsEnv = [missingSkillsDir, skillsRoot, optInSkill, path.join(dir, 'extra-skills'), skillsRoot].join(path.delimiter);
    const expectedRealFiles = [fs.realpathSync(artifactsFile), fs.realpathSync(optInFile), fs.realpathSync(extraSkillFile)].sort();

    const roots = resolveSearchRoots(null, { allowCwdFallback: false, env: { LEAF_SKILLS_DIR: leafSkillsEnv } });
    const rgRes = await searchWorkspaceFilesWithRg(token, { roots });
    assert.equal(rgRes.rgMissing, false);
    assert.deepEqual(rgRes.hits.map((h) => fs.realpathSync(h.filePath)).sort(), expectedRealFiles);

    const fallbackRes = await searchWorkspaceFilesWithRg(token, { roots, rgBin: '/nonexistent/path/to/rg-missing-i4045' });
    assert.equal(fallbackRes.rgMissing, true);
    assert.deepEqual(fallbackRes.hits.map((h) => fs.realpathSync(h.filePath)).sort(), expectedRealFiles);

    const db = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, work_dir, status, updated_at)
           VALUES ('agent1', 'root', 'Root', NULL, NULL, ?, 'idle', ?)`,
        )
        .run(wsDir, now);
      rebuildAllSearchIndexesInTx(db.raw);
    } finally {
      db.close();
    }

    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx);
      const searchRes = await queries.searchAsync(token, 20, 'docs', {
        actorId: 'agent1',
        allowCwdFallback: false,
        env: { LEAF_SKILLS_DIR: leafSkillsEnv },
      });
      const hitPaths = searchRes.hits.map((h) => (h.file_path ? fs.realpathSync(h.file_path) : '')).filter(Boolean).sort();
      assert.deepEqual(hitPaths, expectedRealFiles);
    } finally {
      storeCtx.close();
    }
  });

  it('searchAsync docs (rg) branch returns empty results without executing rg when actorId is unknown or blank, while allowing authorized actors', async () => {
    const { dir, dbPath, tracesDir } = makeStoreEnv('leaf-i3842-search-docs-');
    const wsDir = path.join(dir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });

    const token = 'JadeFalconDocToken';
    fs.writeFileSync(path.join(wsDir, 'secret-spec.md'), `# Confidential Spec\n\nAnchor: ${token}\n`, 'utf8');

    const markerPath = path.join(dir, 'rg-was-executed.marker');
    const canaryRgBin = path.join(dir, 'canary-rg.sh');
    fs.writeFileSync(canaryRgBin, `#!/bin/sh\necho "executed" > "${markerPath}"\nexit 1\n`, { encoding: 'utf8', mode: 0o755 });

    const db = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, work_dir, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('agent1', 'root', 'Root', null, null, wsDir, now);
      insActor.run('w1', 'worker', 'Worker One', 'agent1', 'proj1', wsDir, now);
      db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, participants, created_at, updated_at, meta)
           VALUES ('I901', 901, ?, ?, 'todo', 2, 'w1', 'agent1', '["w1"]', ?, ?, '{}')`,
        )
        .run(`Issue ${token}`, `Body ${token}`, now, now);
      rebuildAllSearchIndexesInTx(db.raw);
    } finally {
      db.close();
    }

    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx, { defaultRoots: [wsDir] });
      for (const deniedActorId of ['unknown-ghost-actor', '', '   ']) {
        for (const scope of ['docs', undefined]) {
          let capturedDiag: SearchExecutionDiagnostics | undefined;
          const res = await queries.searchAsync(
            token,
            20,
            scope,
            { actorId: deniedActorId, paths: [wsDir], rgBin: canaryRgBin },
            (diag) => {
              capturedDiag = diag;
            },
          );
          assert.deepEqual(res, { hits: [], next: null, truncated: false });
          assert.equal(fs.existsSync(markerPath), false, `rg must NOT execute for denied actorId="${deniedActorId}"`);
          assert.ok(capturedDiag, 'onDiagnostics should still be invoked');
          assert.equal(capturedDiag.usedDense, false);
          assert.equal(capturedDiag.fallbackReason, null);
          assert.equal(capturedDiag.filteredInvalidatedCount, 0);
        }
      }

      for (const allowedActorId of ['w1', 'agent1', undefined] as const) {
        const res = await queries.searchAsync(token, 20, 'docs', { actorId: allowedActorId, paths: [wsDir] });
        assert.ok(
          res.hits.some((h) => h.kind === 'docs' && h.file_name === 'secret-spec.md'),
          `Expected docs hit for authorized actorId="${String(allowedActorId)}"`,
        );
      }
    } finally {
      storeCtx.close();
    }
  });
});

describe('file snippets preserve the matched line and evidence', () => {
  const { makeTempDir: makeTmpDir } = useTempDirs('leaf-i4560-rg-');

  it('keeps both matching lines for a multi-term search', async () => {
    const dir = makeTmpDir();
    const padding = '中'.repeat(300);
    fs.writeFileSync(path.join(dir, 'terms.md'), `${padding}alpha\n${padding}bravo`);
    const result = await searchWorkspaceFilesWithRg('alpha bravo', { roots: [dir] });
    const snippet = result.hits[0]!.snippet;
    assert.match(snippet, /^L1: .*alpha \| L2: .*bravo$/);
    assert.ok(snippet.length <= 200);
  });

  for (const rgBin of ['rg', '/nonexistent/path/to/rg-binary-missing']) {
    it(`keeps late CJK and English matches and balances -C 0..10 with ${rgBin}`, async () => {
      const dir = makeTmpDir();
      const file = path.join(dir, 'guide.md');
      const padding = '中文🚀'.repeat(150);
      const neighbors = Array<string>(10).fill(padding);
      for (const [query, line] of [
        ['全局急停快捷键', `   ${padding}按全局急停快捷键 Ctrl+Shift+Escape${padding}`],
        ['Ctrl+Shift+Escape', `${padding}按全局急停快捷键 Ctrl+Shift+Escape`],
        ['short', 'keep short line'],
      ] as const) {
        fs.writeFileSync(file, [...neighbors, line, ...neighbors].join('\n'));
        for (let context = 0; context <= 10; context++) {
          const result = await searchWorkspaceFilesWithRg(query, { roots: [file], fixed: true, context, rgBin });
          assert.equal(result.rgMissing, rgBin !== 'rg');
          const snippet = result.hits[0]!.snippet;
          assert.ok(snippet.length <= (context ? 320 : 200));
          assert.ok(snippet.isWellFormed());
          assert.ok(snippet.includes('L11: '), snippet);
          if (query === 'short') {
            assert.ok(snippet.includes('L11: keep short line'));
            if (context) assert.match(snippet, /^L10- .+ \| L11: keep short line \| L12- .+$/);
          } else {
            assert.ok(snippet.includes('按全局急停快捷键 Ctrl+Shift+Escape'), snippet);
          }
        }
      }
    });
  }

  for (const fallback of [false, true]) {
    it(`every distinct term participates in file intersection (${fallback ? 'Node' : 'rg'})`, async () => {
      const dir = makeTmpDir();
      const opts = { roots: [dir], rgBin: fallback ? path.join(dir, 'missing-rg') : 'rg' };
      const terms = Array.from({ length: 14 }, (_, i) => `token${String(i).padStart(2, '0')}`);
      for (const count of [11, 12, 13, 14]) {
        fs.writeFileSync(path.join(dir, `${count}.txt`), terms.slice(0, count).join('\n'));
      }

      async function check(words: string[], expected: string[]) {
        const query = words.join(' ');
        const result = await searchWorkspaceFilesWithRg(query, opts);
        assert.equal(result.rgMissing, fallback);
        assert.equal(result.partial, false);
        assert.equal(result.truncated, false);
        assert.deepEqual(result.hits.map((hit) => hit.fileName).sort(), expected, query);
      }

      await check(terms.slice(0, 12), ['12.txt', '13.txt', '14.txt']);
      await check(terms.slice(0, 13), ['13.txt', '14.txt']);
      await check(terms.slice(0, 13).reverse(), ['13.txt', '14.txt']);
      await check([...terms.slice(0, 12), ...terms], ['14.txt']);
      await check([...terms, 'absent'], []);
      await check(['absent', ...terms], []);
    });
  }

  it('oversized intersections warn without searching a subset', async () => {
    const words = Array.from({ length: 65 }, (_, i) => `token${i}`);
    for (const query of [words.join(' '), `word ${'字'.repeat(6000)}`]) {
      const result = await searchWorkspaceFilesWithRg(query, { roots: [import.meta.filename] });
      assert.deepEqual(result.hits, []);
      assert.equal(result.partial, true);
      assert.equal(result.truncated, true);
      assert.match(result.warnings.join(' '), /File search skipped/);
    }
  });

  it('preserves smart-case parity on multi-word queries in Node fallback search', async () => {
    const dir = makeTmpDir('leaf-rg-smartcase-');
    fs.writeFileSync(path.join(dir, 'match.txt'), 'Foo barbazqux\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'wrong-anchor-case.txt'), 'Foo BARBAZQUX\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'wrong-other-case.txt'), 'foo barbazqux\n', 'utf8');

    // Smart-case: 'Foo' has uppercase -> BOTH 'Foo' and lowercase anchor 'barbazqux' must match case-sensitively
    const smartRes = await searchWorkspaceFilesWithRg('Foo barbazqux', {
      roots: [dir],
      rgBin: '/nonexistent-rg-binary-i3660',
    });
    assert.equal(smartRes.rgMissing, true);
    assert.deepEqual(
      smartRes.hits.map((h) => h.fileName).sort(),
      ['match.txt'],
    );

    // Explicit ignoreCase: true matches all 3 files
    const insensitiveRes = await searchWorkspaceFilesWithRg('Foo barbazqux', {
      roots: [dir],
      ignoreCase: true,
      rgBin: '/nonexistent-rg-binary-i3660',
    });
    assert.deepEqual(
      insensitiveRes.hits.map((h) => h.fileName).sort(),
      ['match.txt', 'wrong-anchor-case.txt', 'wrong-other-case.txt'],
    );
  });
});
