import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  checkSecretRelativePath,
  extractFileLinksFromText,
  getDeliverableStatFingerprint,
  inspectDeliverableMeta,
  readDeliverableFileView,
  readDeliverablePageAsset,
  readDeliverableRawBytes,
  readWorkFileView,
  resolveSafeWorkFilePath,
} from '../src/deliverables.ts';
import { createDeliverableInspectSession } from '../src/deliverables/readers.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe('Deliverables security redline blocklist', () => {
  let tmpDir: string;
  let workDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i1146-blocklist-'));
    workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const BLOCKED_PATHS = [
    // *.key
    'server.key',
    'private.KEY',
    'certs/tls/api.key',
    'NESTED/PROD/SIGNING.KEY',
    'certs\\win\\server.key',
    // *.pem
    'cert.pem',
    'FULLCHAIN.PEM',
    'infra/tls/ca-bundle.pem',
    'infra/tls/CLIENT-CERT.Pem',
    // *.p12 / *.pfx
    'bundle.p12',
    'nested/EXPORT.P12',
    'identity.pfx',
    'certs/WINDOWS-CERT.PFX',
    // *keychain* (case-insensitive, file or dir segment)
    'login.keychain',
    'login.keychain-db',
    'System.KEYCHAIN',
    'backup/my-KeyChain-export.txt',
    'Keychain/notes.md',
    'nested/apple_keychain_dump/data.json',
    // handover-*.json (case-insensitive, top-level & nested)
    'handover-2026.json',
    'handover-prod.json',
    'ops/HANDOVER-2026-12.JSON',
    'a/b/c/Handover-Auth.Json',
    // Existing baseline rules preserved + *.env.* & .. bypass
    '.env',
    'app/.env.local',
    'prod.env',
    'foo.env.local',
    'server.key/x/..',
    '.ssh/id_rsa',
    'secrets/token.txt',
    'nested/secret/data.json',
    'google-credentials.json',
  ] as const;

  const ALLOWED_PATHS = [
    'report.md',
    'docs/summary.MD',
    'dashboard.html',
    'nested/interactive.htm',
    'config.json',
    'data/metrics.json',
    'chart.png',
    'assets/diagram.svg',
    'deck.pdf',
    'table.csv',
    'notes/key-findings.md',
    'schema/primary-keys.json',
    'images/keyboard.png',
    'writing/poem.md',
    'docs/handover-summary.md',
    'docs/handover-2026.html',
    'data/report-handover.json',
    'notes/p12-overview.md',
    'packages/runner/src/credential-lock.ts',
    'packages/platform/src/secret-guard.ts',
    'docs/secret-audit.md',
    'deliver/secret-report.html',
    '.worktrees/feat-1/deliver/report.md',
    '.github/workflows/ci.yml',
  ] as const;

  it('1. checkSecretRelativePath blocks all sensitive credential/key patterns (nested & uppercase) and allows normal deliverables', () => {
    for (const rel of BLOCKED_PATHS) {
      const reason = checkSecretRelativePath(rel);
      assert.ok(reason !== null, `Expected checkSecretRelativePath(${JSON.stringify(rel)}) to block`);
    }

    for (const rel of ALLOWED_PATHS) {
      const reason = checkSecretRelativePath(rel);
      assert.equal(
        reason,
        null,
        `Expected checkSecretRelativePath(${JSON.stringify(rel)}) to pass, got: ${reason}`,
      );
    }
  });

  it('2. resolveSafeWorkFilePath, readers, and directory listings reject blocked files & symlinks while serving normal deliverables', () => {
    const opts = { roots: [workDir] };

    // Create blocked files on disk (top-level, nested, uppercase)
    const blockedOnDisk = [
      'private.key',
      'nested/TLS.PEM',
      'certs/bundle.p12',
      'certs/EXPORT.PFX',
      'login.keychain-db',
      'Keychain/secret-note.md',
      'handover-prod.json',
      'ops/HANDOVER-2026.JSON',
    ];
    for (const rel of blockedOnDisk) {
      const full = path.join(workDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'SENSITIVE-CONTENT\n', 'utf8');
    }

    // Create allowed deliverables on disk
    const allowedOnDisk: Array<[string, string | Buffer]> = [
      ['report.md', '# Quarterly Report\n\nAll good.\n'],
      ['dashboard.html', '<!doctype html><html><body><h1>Dashboard</h1></body></html>'],
      ['data.json', JSON.stringify({ ok: true, count: 42 })],
      ['handover-notes.md', '# Handover Summary\n'],
      ['chart.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ];
    for (const [rel, content] of allowedOnDisk) {
      const full = path.join(workDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }

    // Symlink tests: safe name -> blocked target, and blocked name -> safe target
    const symlinkToKey = path.join(workDir, 'innocent.md');
    fs.symlinkSync(path.join(workDir, 'private.key'), symlinkToKey);
    const symlinkHandover = path.join(workDir, 'handover-link.json');
    fs.symlinkSync(path.join(workDir, 'data.json'), symlinkHandover);

    // Every blocked file & symlink must return 403 forbidden across all entrypoints
    for (const full of [
      ...blockedOnDisk.map((rel) => path.join(workDir, rel)),
      symlinkToKey,
      symlinkHandover,
    ]) {
      const resolved = resolveSafeWorkFilePath(full, opts);
      assert.equal(resolved.ok, false, `resolveSafeWorkFilePath must reject ${full}`);
      assert.equal(resolved.status, 403);
      assert.equal(resolved.code, 'forbidden');

      const workView = readWorkFileView(full, opts);
      assert.equal(workView.ok, false, `readWorkFileView must reject ${full}`);
      assert.equal(workView.status, 403);

      const delivView = readDeliverableFileView(full, 1, { ...opts, capSecret: 'test-secret' });
      assert.equal(delivView.ok, false, `readDeliverableFileView must reject ${full}`);
      assert.equal(delivView.status, 403);

      const rawView = readDeliverableRawBytes(full, opts);
      assert.equal(rawView.ok, false, `readDeliverableRawBytes must reject ${full}`);
      assert.equal(rawView.status, 403);
    }

    // Normal deliverables must succeed
    for (const [rel] of allowedOnDisk) {
      const full = path.join(workDir, rel);
      const resolved = resolveSafeWorkFilePath(full, opts);
      assert.equal(resolved.ok, true, `resolveSafeWorkFilePath must allow ${rel}`);
      const rawView = readDeliverableRawBytes(full, opts);
      assert.equal(rawView.ok, true, `readDeliverableRawBytes must allow ${rel}`);
    }

    // Directory listings must never list blocked files or directories
    const dirView = readWorkFileView(workDir, opts);
    assert.equal(dirView.ok, true);
    assert.equal(dirView.view.kind, 'directory');
    const listedNames = (dirView.view.entries ?? []).map((e) => e.name);
    assert.ok(listedNames.includes('report.md'));
    assert.ok(listedNames.includes('dashboard.html'));
    assert.ok(listedNames.includes('data.json'));
    assert.ok(listedNames.includes('chart.png'));
    assert.ok(listedNames.includes('handover-notes.md'));
    for (const forbidden of [
      'private.key',
      'login.keychain-db',
      'Keychain',
      'handover-prod.json',
      'handover-link.json',
    ]) {
      assert.ok(
        !listedNames.includes(forbidden),
        `Directory listing must omit ${forbidden}, got: ${JSON.stringify(listedNames)}`,
      );
    }

    // Deliverable HTML page asset reader must block sensitive sibling/nested assets and allow normal ones
    const htmlPath = path.join(workDir, 'dashboard.html');
    for (const blockedRel of blockedOnDisk) {
      const asset = readDeliverablePageAsset(htmlPath, blockedRel, opts);
      assert.equal(asset.ok, false, `readDeliverablePageAsset must reject ${blockedRel}`);
      assert.equal(asset.status, 403);
    }
    const okPng = readDeliverablePageAsset(htmlPath, 'chart.png', opts);
    assert.equal(okPng.ok, true);
    const okJson = readDeliverablePageAsset(htmlPath, 'data.json', opts);
    assert.equal(okJson.ok, true);

    // Hardlink rejection across all deliverable readers (routed through readFileSafelyForUpload)
    const hlSrc = path.join(workDir, 'hardlink-src.md');
    const hlAlias = path.join(workDir, 'hardlink-alias.md');
    fs.writeFileSync(hlSrc, '# Shared inode\n', 'utf8');
    fs.linkSync(hlSrc, hlAlias);
    assert.equal(fs.statSync(hlAlias).nlink, 2);

    const hlWork = readWorkFileView(hlAlias, opts);
    assert.equal(hlWork.ok, false);
    assert.equal(hlWork.status, 403);

    const hlDeliv = readDeliverableFileView(hlAlias, 1, { ...opts, capSecret: 'test-secret' });
    assert.equal(hlDeliv.ok, false);
    assert.equal(hlDeliv.status, 403);

    const hlRaw = readDeliverableRawBytes(hlAlias, opts);
    assert.equal(hlRaw.ok, false);
    assert.equal(hlRaw.status, 403);

    const hlAsset = readDeliverablePageAsset(htmlPath, 'hardlink-alias.md', opts);
    assert.equal(hlAsset.ok, false);
    assert.equal(hlAsset.status, 403);
  });

  it('3. extractFileLinksFromText, fastExtractFileLinksFromText, and DeliverablesIndex omit blocked files from deliverable listings', () => {
    const sampleText = [
      'Deliverables ready:',
      `[[${workDir}/report.md]]`,
      `[[${workDir}/dashboard.html]]`,
      `[[${workDir}/data.json]]`,
      `![[${workDir}/chart.png]]`,
      `[[${workDir}/server.key]]`,
      `[[${workDir}/certs/CA-CHAIN.PEM]]`,
      `[[${workDir}/export/cert.p12]]`,
      `[[${workDir}/export/CERT.PFX]]`,
      `[[${workDir}/Login.KEYCHAIN-db]]`,
      `[[${workDir}/nested/HANDOVER-2026.JSON]]`,
      `![[mac:~/LeafAgent/projects/ops/handover-prod.json]]`,
      `[[mac:~/LeafAgent/projects/docs/handover-summary.md]]`,
    ].join('\n');

    const extracted = extractFileLinksFromText(sampleText, { canonicalHost: 'mac' });
    const extractedNames = extracted.map((f) => f.name);
    assert.deepEqual(extractedNames, [
      'report.md',
      'dashboard.html',
      'data.json',
      'chart.png',
      'handover-summary.md',
    ]);

    // End-to-end check against GatewayRoStore / DeliverablesIndex (including meta.files in note-files)
    const dbPath = path.join(tmpDir, 'state.db');
    const kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      kernelDb.inTransaction(() => {
        kernelDb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'agy-cli/gemini-4-neon', ?, -1, 0, ?)`,
          )
          .run(workDir, now);
        kernelDb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
             VALUES (?, 'agent1', 'assistant', 'message', ?, ?, ?)`,
          )
          .run(
            'message901',
            sampleText,
            now,
            JSON.stringify({ to: 'user', kind: 'report', content: sampleText }),
          );
        kernelDb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
             VALUES (?, 'agent1', 'system', 'note-files', 'note902', ?, ?)`,
          )
          .run(
            'note-file:902',
            now + 1,
            JSON.stringify({
              note: 'note902',
              files: [
                { path: `${workDir}/nested/private.key`, kind: 'link' },
                { path: `${workDir}/handover-secret.json`, kind: 'link' },
                { path: `${workDir}/Keychain/dump.txt`, kind: 'link' },
                { path: `${workDir}/valid.json`, kind: 'link' },
              ],
            }),
          );
        // Seed authoritative deliverables table (including poisoned secret rows to verify
        // queryDeliverableOrigin still enforces checkSecretRelativePath even if legacy rows exist)
        const insDeliv = kernelDb.raw.prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
           VALUES (?, ?, ?, ?, ?, 'other', 'link', ?, 'agent1', ?, 1, 'Report', ?, 0)`,
        );
        const seedRows: Array<[string, string, number, string, string]> = [
          ['hist', 'message901', 0, `${workDir}/report.md`, 'message901'],
          ['hist', 'message901', 1, `${workDir}/dashboard.html`, 'message901'],
          ['hist', 'message901', 2, `${workDir}/data.json`, 'message901'],
          ['hist', 'message901', 3, `${workDir}/chart.png`, 'message901'],
          ['hist', 'message901', 4, 'mac:~/LeafAgent/projects/docs/handover-summary.md', 'message901'],
          ['hist', 'message901', 5, `${workDir}/nested/HANDOVER-2026.JSON`, 'message901'],
          ['hist', 'message901', 6, 'mac:~/LeafAgent/projects/ops/handover-prod.json', 'message901'],
          ['hist', 'note-file:902', 0, `${workDir}/valid.json`, 'note902'],
          ['hist', 'note-file:902', 1, `${workDir}/nested/private.key`, 'note902'],
          ['hist', 'note-file:902', 2, `${workDir}/handover-secret.json`, 'note902'],
          ['hist', 'note-file:902', 3, `${workDir}/Keychain/dump.txt`, 'note902'],
        ];
        for (const [kind, srcId, n, fp, msgId] of seedRows) {
          insDeliv.run(kind, srcId, n, fp, path.basename(fp), msgId, now, now);
        }
      });
    } finally {
      kernelDb.close();
    }

    const ro = new GatewayRoStore({ dbPath, tracesDir: path.dirname(dbPath), buildId: 'test-i1146' });
    try {
      for (const rel of [
        'report.md',
        'dashboard.html',
        'data.json',
        'chart.png',
        'valid.json',
      ]) {
        const origin = ro.getDeliverableOrigin(`${workDir}/${rel}`, { workFileRoots: [workDir] });
        assert.ok(origin.origin, `Expected valid deliverable to be indexed: ${rel}`);
      }
      const summaryOrigin = ro.getDeliverableOrigin(
        'mac:~/LeafAgent/projects/docs/handover-summary.md',
        { workFileRoots: [workDir] },
      );
      assert.ok(summaryOrigin.origin, 'Expected handover-summary.md to be indexed');

      for (const blocked of [
        `${workDir}/nested/private.key`,
        `${workDir}/handover-secret.json`,
        `${workDir}/Keychain/dump.txt`,
        `${workDir}/nested/HANDOVER-2026.JSON`,
        'mac:~/LeafAgent/projects/ops/handover-prod.json',
      ]) {
        const origin = ro.getDeliverableOrigin(blocked, { workFileRoots: [workDir] });
        assert.equal(
          origin.origin,
          undefined,
          `Blocked secret path must not be indexed in DeliverablesIndex: ${blocked}`,
        );
      }
    } finally {
      ro.close();
    }
  });

  it('accepts a configured HOME alias for a physical workspace without trusting other links', () => {
    const realWork = fs.realpathSync(workDir);
    const home = path.join(tmpDir, 'home-link');
    const other = path.join(tmpDir, 'other-link');
    const userDir = path.join(tmpDir, 'user');
    const project = path.join(userDir, 'project');
    fs.mkdirSync(project, { recursive: true });
    fs.symlinkSync(userDir, home, 'junction');
    fs.symlinkSync(userDir, other, 'junction');
    const docs = path.join(project, 'docs');
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, 'note.md'), 'hello');
    fs.symlinkSync(docs, path.join(project, 'shortcut'), 'junction');
    fs.symlinkSync(realWork, path.join(project, 'outside'), 'junction');
    fs.writeFileSync(path.join(realWork, 'note.md'), 'outside');
    const opts = { home, roots: [fs.realpathSync(project)] };
    const file = path.join(home, 'project', 'docs', 'note.md');
    assert.equal(readWorkFileView(file, opts).ok, true);
    assert.equal(readWorkFileView('~/project/docs', opts).ok, true);
    const session = createDeliverableInspectSession(opts);
    assert.ok(session.inspectMeta(file, 'md', opts));
    for (const blocked of [
      path.join(other, 'project', 'docs', 'note.md'),
      path.join(home, 'project', 'shortcut', 'note.md'),
      path.join(home, 'project', 'outside', 'note.md'),
    ]) {
      assert.equal(readWorkFileView(blocked, opts).ok, false, blocked);
      assert.equal(session.getStatFingerprint(blocked, opts), 'missing', blocked);
    }
  });

  it('reads work files and deliverables through a symlinked root alias (such as macOS /tmp -> /private/tmp)', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX symlink alias test requires POSIX');
      return;
    }
    const realWork = fs.realpathSync(workDir);
    const aliasedRoot = path.join(tmpDir, 'aliased-root');
    fs.symlinkSync(realWork, aliasedRoot);
    const subDir = path.join(realWork, 'deliverables', 'report-1');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'summary.md'), '# Alias OK\n');

    const askedAliased = path.join(aliasedRoot, 'deliverables', 'report-1', 'summary.md');
    const workView = readWorkFileView(askedAliased, { roots: [aliasedRoot] });
    assert.equal(workView.ok, true, workView.ok ? '' : workView.error);
    if (workView.ok) {
      assert.equal(workView.view.text, '# Alias OK\n');
    }

    const delivView = readDeliverableFileView(askedAliased, 1, {
      roots: [aliasedRoot],
      capSecret: 'test-secret',
    });
    assert.equal(delivView.ok, true, delivView.ok ? '' : delivView.error);
    if (delivView.ok) {
      assert.equal(delivView.view.text, '# Alias OK\n');
    }
  });

  it('blocks symlink/hardlink deliverable metadata, intermediate symlink directory listings, and page/state link bypasses, and sets Referrer-Policy on /raw', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX symlink/hardlink guard test requires POSIX');
      return;
    }

    const realWork = fs.realpathSync(workDir);
    const outsideDir = path.join(fs.realpathSync(tmpDir), 'outside-zone');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'outside-secret.html');
    fs.writeFileSync(outsideFile, '<!doctype html><title>OUTSIDE_SECRET_TITLE</title><p>outside</p>', 'utf8');

    const dirCaseA = path.join(realWork, 'deliverables', 'case-a');
    const dirCaseB = path.join(realWork, 'deliverables', 'case-b');
    const dirSubA = path.join(dirCaseA, 'sub');
    fs.mkdirSync(dirSubA, { recursive: true });
    fs.mkdirSync(dirCaseB, { recursive: true });

    const cleanFile = path.join(dirCaseA, 'clean-target.html');
    const hlSourceFile = path.join(dirCaseA, 'hardlink-source.html');
    const subNormalFile = path.join(dirSubA, 'normal.txt');
    const settledTime = new Date(Date.now() - 5_000);
    fs.writeFileSync(cleanFile, '<!doctype html><title>TARGET_DOC_TITLE</title><p>clean body</p>', 'utf8');
    fs.writeFileSync(hlSourceFile, '<!doctype html><title>HARDLINK_SRC_TITLE</title><p>hl body</p>', 'utf8');
    fs.writeFileSync(subNormalFile, 'regular directory entry\n', 'utf8');
    for (const f of [outsideFile, cleanFile, hlSourceFile, subNormalFile]) {
      fs.utimesSync(f, settledTime, settledTime);
    }

    // Create symlink to nlink=1 target inside root, intermediate dir symlink, in-root hardlink, and outside-root hardlink.
    fs.symlinkSync(cleanFile, path.join(dirCaseB, 'sym-clean.html'));
    fs.symlinkSync(dirCaseA, path.join(dirCaseB, 'dirlink'));
    fs.linkSync(hlSourceFile, path.join(dirCaseB, 'hardlink-in.html'));
    fs.linkSync(outsideFile, path.join(dirCaseB, 'hardlink-out.html'));

    const workOpts = { roots: [realWork] };

    // 1. Metadata & stat fingerprint parity (even after warming cache on the real clean target).
    const cleanMeta = inspectDeliverableMeta('deliverables/case-a/clean-target.html', 'html', workOpts);
    assert.equal(cleanMeta?.title, 'TARGET_DOC_TITLE');
    assert.ok(cleanMeta?.hash);

    const session = createDeliverableInspectSession(workOpts);
    assert.equal(session.inspectMeta('deliverables/case-a/clean-target.html', 'html', workOpts)?.title, 'TARGET_DOC_TITLE');

    for (const forbiddenPath of [
      'deliverables/case-b/sym-clean.html',
      'deliverables/case-b/dirlink/clean-target.html',
      'deliverables/case-b/hardlink-in.html',
      'deliverables/case-b/hardlink-out.html',
    ]) {
      assert.equal(
        inspectDeliverableMeta(forbiddenPath, 'html', workOpts),
        null,
        `inspectDeliverableMeta must reject ${forbiddenPath}`,
      );
      assert.equal(
        session.inspectMeta(forbiddenPath, 'html', workOpts),
        null,
        `session.inspectMeta must reject ${forbiddenPath}`,
      );
      assert.equal(
        getDeliverableStatFingerprint(forbiddenPath, workOpts),
        'missing',
        `getDeliverableStatFingerprint must reject ${forbiddenPath}`,
      );
      assert.equal(
        session.getStatFingerprint(forbiddenPath, workOpts),
        'missing',
        `session.getStatFingerprint must reject ${forbiddenPath}`,
      );
    }

    // 2. Intermediate symlink directory listing must fail closed with 403 SYMLINK_BLOCKED.
    const directDirView = readWorkFileView('deliverables/case-a/sub', workOpts);
    assert.equal(directDirView.ok, true);
    const symSubWorkView = readWorkFileView('deliverables/case-b/dirlink/sub', workOpts);
    assert.equal(symSubWorkView.ok, false);
    if (!symSubWorkView.ok) {
      assert.equal(symSubWorkView.status, 403);
      assert.match(symSubWorkView.error, /SYMLINK_BLOCKED/);
    }
    const symSubDelivView = readDeliverableFileView('deliverables/case-b/dirlink/sub', 1, {
      ...workOpts,
      capSecret: 'test-cap-secret',
    });
    assert.equal(symSubDelivView.ok, false);
    if (!symSubDelivView.ok) {
      assert.equal(symSubDelivView.status, 403);
      assert.match(symSubDelivView.error, /SYMLINK_BLOCKED/);
    }

    // 3. Live HTTP verification across /api/work-file, /api/deliverables/.../1, ?status=1, /page/state, and /raw Referrer-Policy.
    const stack = await startGatewayStack({
      prefix: 'leaf-deliv-link-guards-',
      gatewayOptions: {
        requireAuth: false,
        workFileRoots: [realWork],
      },
    });
    t.after(stack.cleanup);

    const enc = (p: string) => encodeURIComponent(p);

    // Directory listing via intermediate symlink dir -> 403 across all HTTP entry points.
    const workFileSymDir = await fetch(`${stack.baseUrl}/api/work-file?path=${enc('deliverables/case-b/dirlink/sub')}`);
    assert.equal(workFileSymDir.status, 403);
    const delivSymDir = await fetch(`${stack.baseUrl}/api/deliverables/${enc('deliverables/case-b/dirlink/sub')}/1`);
    assert.equal(delivSymDir.status, 403);
    const statusSymDir = await fetch(`${stack.baseUrl}/api/deliverables/${enc('deliverables/case-b/dirlink/sub')}/1?status=1`);
    assert.equal(statusSymDir.status, 403);

    // Control: non-symlink directory still returns 200.
    const workFileRealDir = await fetch(`${stack.baseUrl}/api/work-file?path=${enc('deliverables/case-a/sub')}`);
    assert.equal(workFileRealDir.status, 200);

    // page/state GET and PUT must reject symlinks, intermediate symlink dirs, in-root hardlinks, and outside-root hardlinks.
    for (const forbiddenPath of [
      'deliverables/case-b/sym-clean.html',
      'deliverables/case-b/dirlink/clean-target.html',
      'deliverables/case-b/hardlink-in.html',
      'deliverables/case-b/hardlink-out.html',
    ]) {
      const getRes = await fetch(`${stack.baseUrl}/api/deliverables/${enc(forbiddenPath)}/1/page/state`);
      assert.equal(getRes.status, 403, `GET page/state must reject ${forbiddenPath}`);
      const putRes = await fetch(`${stack.baseUrl}/api/deliverables/${enc(forbiddenPath)}/1/page/state`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Origin: stack.baseUrl,
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ state: { tab: 'probe' } }),
      });
      assert.equal(putRes.status, 403, `PUT page/state must reject ${forbiddenPath}`);
    }

    // Control: regular nlink=1 deliverable allows GET & PUT page/state.
    const cleanStatePut = await fetch(`${stack.baseUrl}/api/deliverables/${enc('deliverables/case-a/clean-target.html')}/1/page/state`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: stack.baseUrl,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ state: { tab: 'ok' } }),
    });
    assert.equal(cleanStatePut.status, 200);
    const cleanStateGet = await fetch(`${stack.baseUrl}/api/deliverables/${enc('deliverables/case-a/clean-target.html')}/1/page/state`);
    assert.equal(cleanStateGet.status, 200);

    // GET /api/deliverables/:path/1/raw must include Referrer-Policy: no-referrer.
    const rawRes = await fetch(`${stack.baseUrl}/api/deliverables/${enc('deliverables/case-a/clean-target.html')}/1/raw`);
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers.get('referrer-policy'), 'no-referrer');
  });
});
