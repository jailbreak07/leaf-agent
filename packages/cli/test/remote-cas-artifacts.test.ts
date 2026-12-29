import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import {
  CasHttpError,
  DELIVERABLE_CHUNK_BYTES,
  DELIVERABLE_MAX_FILE_BYTES,
  LocalCasBlobStore,
  RuntimeDriverRegistry,
  captureGitWorkspaceBefore,
  classifySkippedDeliverablePath,
  collectDeliverables,
  collectGitWorkspaceChanges,
  computeSha256,
  deliverablesUnchanged,
  execGitAsync,
  packageGitWorkspace,
  snapshotWorkspace,
  uploadWorkspaceChanges,
  type TurnAssignFrame,
} from '../../node/src/index.ts';
import { createDefaultRemoteCasTurnExecutor } from '../src/remote-cas-turn-executor.ts';
import { makeFakeDriver } from './helpers/stubs.ts';

it('reports both executable transitions for identical bytes and ignores unrelated permissions',
  { skip: process.platform === 'win32' }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-mode-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = path.join(dir, 'workspace');
    fs.mkdirSync(root);
    const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
    const data = Buffer.from('#!/bin/sh\n');
    const sha256 = computeSha256(data);
    for (const name of ['add', 'remove', 'unchanged']) {
      fs.writeFileSync(path.join(root, name), data, { mode: 0o600 });
    }
    fs.chmodSync(path.join(root, 'remove'), 0o700);
    const before = snapshotWorkspace(root);
    fs.chmodSync(path.join(root, 'add'), 0o700);
    fs.chmodSync(path.join(root, 'remove'), 0o600);
    fs.chmodSync(path.join(root, 'unchanged'), 0o644);
    const artifacts = await uploadWorkspaceChanges(root, before, store, t.signal, true);
    const common = { action: 'modified', sha256, baseSha256: sha256, sizeBytes: data.length };
    assert.deepEqual(artifacts, [
      { ...common, path: 'add', executable: true },
      { ...common, path: 'remove', executable: false },
    ]);
    assert.deepEqual(store.getSync(sha256)?.data, data);
  });

it('charges the output budget only for changed files', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'workspace');
  fs.mkdirSync(root);
  const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const sized = (name: string, mib: number) => {
    fs.writeFileSync(path.join(root, name), '');
    fs.truncateSync(path.join(root, name), mib * 1024 * 1024);
  };
  sized('input', 24);
  const before = snapshotWorkspace(root);
  const collect = () => uploadWorkspaceChanges(root, before, store, t.signal, true);
  fs.mkdirSync(path.join(root, 'dist'));
  sized('dist/bundle', 10);
  fs.writeFileSync(path.join(root, 'fix.txt'), 'ok');
  assert.deepEqual((await collect()).map(a => a.path), ['fix.txt']);
  sized('result', 9);
  assert.deepEqual((await collect()).map(a => a.path), ['fix.txt', 'result']);
  sized('more', 23);
  await assert.rejects(collect(), /remote_cas_snapshot_too_large/);
});

it('does not report files hidden by a new symlink as deleted', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-link-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'workspace');
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'file'), 'keep');
  fs.writeFileSync(path.join(root, 'removed'), 'delete');
  const before = snapshotWorkspace(root);
  fs.renameSync(sub, path.join(dir, 'outside'));
  fs.symlinkSync(path.join(dir, 'outside'), sub, 'junction');
  fs.unlinkSync(path.join(root, 'removed'));
  const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const changes = await uploadWorkspaceChanges(root, before, store, t.signal, true);
  assert.deepEqual(changes.map(c => [c.path, c.action]), [['removed', 'deleted']]);
});

it('excludes unchanged inputs from the deliverable upload budget and reports the base of an edit', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-report-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'reports');
  fs.mkdirSync(root);
  const asset = Buffer.alloc(32 * 1024 * 1024);
  fs.writeFileSync(path.join(root, 'data.bin'), asset);
  fs.writeFileSync(path.join(root, 'audit.md'), 'new');
  const baseSha256 = computeSha256('old');
  const bases = new Map([
    ['data.bin', { sha256: computeSha256(asset), sizeBytes: asset.length }],
    ['audit.md', { sha256: baseSha256, sizeBytes: 3 }],
  ]);
  const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  assert.deepEqual(await collectDeliverables(root, store, t.signal, true, bases), {
    deliverables: [{ path: 'audit.md', baseSha256, sha256: computeSha256('new'), sizeBytes: 3 }],
  });
});

it('budgets changed reports by size and path across a thousand files, even after the limit', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-deliv-count-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'reports');
  fs.mkdirSync(root);
  const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const names = Array.from({ length: 1000 }, (_, i) => String(i).padStart(3, '0') + '.html');
  fs.writeFileSync(path.join(root, 'a.bin'), 'large');
  for (const name of [...names].reverse()) fs.writeFileSync(path.join(root, name), 'x');
  const bases = new Map([
    ['000.html', { sha256: computeSha256('x'), sizeBytes: 1 }],
    ['001.html', { sha256: computeSha256('y'), sizeBytes: 1 }],
    ['999.html', { sha256: computeSha256('x'), sizeBytes: 1 }],
    ['a.bin', { sha256: computeSha256('older'), sizeBytes: 5 }],
  ]);
  const result = await collectDeliverables(root, store, t.signal, true, bases);
  assert.equal(result.deletedDeliverables, undefined);
  assert.deepEqual(result.deliverables.map(f => f.path), names.slice(1, 257));
  assert.equal(result.deliverables[0]!.baseSha256, computeSha256('y'));
  assert.deepEqual(result.overflow?.omitted, [
    ...names.slice(257, -1).map(path => ({ path, sizeBytes: 1 })), { path: 'a.bin', sizeBytes: 5 },
  ]);
  assert.match(result.overflow!.message, /999 > 256 files, omitted 743/);
  assert.equal(store.getSync(computeSha256('large')), null);
});

it('drops hydrated deletions when a renamed report is omitted by the file cap', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-deliv-rename-overflow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'reports');
  fs.mkdirSync(root);
  const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const baseSha256 = computeSha256('draft');
  fs.writeFileSync(path.join(root, 'draft.md'), 'draft');
  const bases = new Map([['draft.md', { sha256: baseSha256, sizeBytes: 5 }]]);

  fs.renameSync(path.join(root, 'draft.md'), path.join(root, 'final.md'));
  fs.writeFileSync(path.join(root, 'final.md'), 'final');
  for (let i = 0; i < 256; i += 1) {
    fs.writeFileSync(path.join(root, `${String(i).padStart(3, '0')}.txt`), 'x');
  }

  const result = await collectDeliverables(root, store, t.signal, true, bases);
  assert.equal(result.deliverables.length, 256);
  assert.deepEqual(result.overflow?.omitted, [{ path: 'final.md', sizeBytes: 5 }]);
  assert.equal(result.deletedDeliverables, undefined, 'partial output must not delete the old rename source');
});

it('distinguishes removed reports from skipped links, including when the whole root disappears', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-deliv-delete-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'reports');
  fs.mkdirSync(root);
  const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const baseSha256 = computeSha256('old');
  const bases = new Map(['gone/a.md', 'linked/b.md'].map(name => [name, { sha256: baseSha256, sizeBytes: 3 }]));
  fs.symlinkSync(dir, path.join(root, 'linked'), 'junction');
  assert.deepEqual(await collectDeliverables(root, store, t.signal, true, bases), {
    deliverables: [], deletedDeliverables: [{ path: 'gone/a.md', baseSha256 }],
  });
  fs.rmSync(root, { recursive: true });
  assert.deepEqual(await collectDeliverables(root, store, t.signal, true, bases), {
    deliverables: [], deletedDeliverables: [{ path: 'gone/a.md', baseSha256 }, { path: 'linked/b.md', baseSha256 }],
  });
  assert.deepEqual(await collectDeliverables(root, store, t.signal), { deliverables: [] });
});

it('reports all oversized (>256 MiB) deliverables without uploading any when none fit', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-deliv-overflow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'reports');
  fs.mkdirSync(root);
  const files = [257, 258, 259, 260].map(mib => ({ path: `${mib}.bin`, sizeBytes: mib * 1024 * 1024 }));
  for (const file of files) {
    fs.writeFileSync(path.join(root, file.path), '');
    fs.truncateSync(path.join(root, file.path), file.sizeBytes);
  }
  const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const { deliverables, overflow } = await collectDeliverables(root, store, t.signal);
  assert.deepEqual(deliverables, []);
  assert.deepEqual(overflow?.omitted, files);
  assert.match(overflow!.message, /omitted 4.*260\.bin.*272629760/);
});

it('collectDeliverables chunks 36+ MiB deliverables into 8 MiB blobs with full-file sha256 and enforces aggregate budget', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-deliv-chunked-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'reports');
  fs.mkdirSync(root);

  // Build a deterministic 36 MiB + 123 B binary file with distinct per-chunk bytes.
  const totalBytes = 36 * 1024 * 1024 + 123;
  const bigPath = path.join(root, 'release-installer.dmg');
  const fullHash = createHash('sha256');
  const fd = fs.openSync(bigPath, 'w');
  try {
    let remaining = totalBytes;
    let chunkIdx = 0;
    while (remaining > 0) {
      const len = Math.min(DELIVERABLE_CHUNK_BYTES, remaining);
      const buf = Buffer.alloc(len, (chunkIdx + 1) * 17);
      buf.writeUInt32BE(chunkIdx, 0);
      buf.writeUInt32BE(len, 4);
      fs.writeSync(fd, buf, 0, len);
      fullHash.update(buf);
      remaining -= len;
      chunkIdx += 1;
    }
  } finally {
    fs.closeSync(fd);
  }
  const expectedSha = fullHash.digest('hex');
  assert.equal(deliverablesUnchanged(root, new Map([
    ['release-installer.dmg', { sha256: expectedSha, sizeBytes: totalBytes }],
  ])), true);
  const smallBytes = Buffer.from('summary ok\n', 'utf8');
  fs.writeFileSync(path.join(root, 'summary.md'), smallBytes);

  const oldBaseSha = computeSha256('old-dmg');
  const bases = new Map([['release-installer.dmg', { sha256: oldBaseSha, sizeBytes: 7 }]]);
  const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const res = await collectDeliverables(root, store, t.signal, true, bases);
  assert.equal(res.overflow, undefined);
  assert.equal(res.deliverables.length, 2);
  const dmg = res.deliverables.find(d => d.path === 'release-installer.dmg')!;
  const summary = res.deliverables.find(d => d.path === 'summary.md')!;
  assert.equal(summary.chunks, undefined);
  assert.equal(summary.sha256, computeSha256(smallBytes));
  assert.equal(dmg.sha256, expectedSha);
  assert.equal(dmg.sizeBytes, totalBytes);
  assert.equal(dmg.baseSha256, oldBaseSha);
  assert.equal(dmg.chunks?.length, 5);
  assert.equal(store.getSync(expectedSha), null, 'full-file digest must not be stored as a single >32 MiB blob');

  // Reassemble chunks from CAS and verify exact byte count and full-file SHA-256.
  const rehash = createHash('sha256');
  let reassembledBytes = 0;
  for (const chunkSha of dmg.chunks!) {
    const blob = store.getSync(chunkSha);
    assert.ok(blob, `missing chunk ${chunkSha}`);
    assert.ok(blob.data.byteLength > 0 && blob.data.byteLength <= DELIVERABLE_CHUNK_BYTES);
    rehash.update(blob.data);
    reassembledBytes += blob.data.byteLength;
  }
  assert.equal(reassembledBytes, totalBytes);
  assert.equal(rehash.digest('hex'), expectedSha);

  // Aggregate budget keeps smallest files first and omits the largest when exceeding maxTotalBytes.
  const tight = await collectDeliverables(root, store, t.signal, true, new Map(), {
    maxFileBytes: DELIVERABLE_MAX_FILE_BYTES,
    maxTotalBytes: 20 * 1024 * 1024,
  });
  assert.deepEqual(tight.deliverables.map(d => d.path), ['summary.md']);
  assert.deepEqual(tight.overflow?.omitted, [{ path: 'release-installer.dmg', sizeBytes: totalBytes }]);
  assert.match(tight.overflow!.message, /deliverables \d+ > 20971520 bytes, omitted 1: "release-installer\.dmg"/);
});

it('collectDeliverables stages nested text/binary files, skips symlinks, and enforces upload & hardlink checks', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-deliv-collect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const delivDir = path.join(dir, 'deliverables', 'I3519');
  fs.mkdirSync(path.join(delivDir, 'assets'), { recursive: true });
  const md = Buffer.from('# Audit Report\n\nAll checks passed.\n', 'utf8');
  const bin = Buffer.from([0, 1, 2, 255, 128, 42]);
  fs.writeFileSync(path.join(delivDir, 'report.md'), md);
  fs.writeFileSync(path.join(delivDir, 'assets', 'chart.bin'), bin);
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'secret');
  fs.symlinkSync(path.join(dir, 'outside.txt'), path.join(delivDir, 'leak.txt'));

  const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const { deliverables: collected, overflow } = await collectDeliverables(delivDir, store, t.signal, true);
  assert.equal(overflow, undefined);
  assert.deepEqual(collected, [
    { path: 'assets/chart.bin', sha256: computeSha256(bin), sizeBytes: bin.length },
    { path: 'report.md', sha256: computeSha256(md), sizeBytes: md.length },
  ]);
  assert.deepEqual(store.getSync(computeSha256(md))?.data, md);
  assert.deepEqual(store.getSync(computeSha256(bin))?.data, bin);

  // When deferUpload is false and no remote sync is configured, fails closed.
  await assert.rejects(
    collectDeliverables(delivDir, store, t.signal, false),
    /remote_cas_deliverable_upload_failed:/,
  );

  // Hardlink inside deliverables dir is rejected fail-closed.
  if (process.platform !== 'win32') {
    fs.linkSync(path.join(dir, 'outside.txt'), path.join(delivDir, 'hardlink.txt'));
    await assert.rejects(
      collectDeliverables(delivDir, store, t.signal, true),
      /remote_cas_unsafe_artifact/,
    );
  }
});

it('excludes untracked heavy build dirs (target/, node_modules/, .turbo/, .next/) in git-sync and snapshot collection unless explicitly requested', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-build-excl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  fs.mkdirSync(repo, { recursive: true });
  await execGitAsync(['init'], { cwd: repo });
  await execGitAsync(['config', 'user.name', 'Leaf Agent'], { cwd: repo });
  await execGitAsync(['config', 'user.email', 'noreply@leafagent.app'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  await execGitAsync(['add', 'README.md'], { cwd: repo });
  await execGitAsync(['commit', '-m', 'init'], { cwd: repo });

  const gitBefore = await captureGitWorkspaceBefore(repo, t.signal);
  const snapBefore = snapshotWorkspace(repo);

  // Create huge/unignored build artifacts across heavy build dirs (no .gitignore)
  for (const rel of [
    'target/debug/deps/huge.rlib',
    'apps/desktop/src-tauri/target/debug/app-bin',
    'node_modules/pkg/index.js',
    '.turbo/cache/entry.bin',
    '.next/static/chunks/app.js',
  ]) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, '');
    fs.truncateSync(abs, 33 * 1024 * 1024); // > 32 MiB single-blob cap; would fail if not excluded
  }
  fs.writeFileSync(path.join(repo, 'Cargo.lock'), '# lockfile\n');
  fs.mkdirSync(path.join(repo, 'target/release'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'target/release/exported.txt'), 'explicit output\n');

  const gitCollected = await collectGitWorkspaceChanges(repo, gitBefore, store, t.signal, true);
  assert.deepEqual(gitCollected.artifacts.map(a => a.path), ['Cargo.lock']);

  const snapCollected = await uploadWorkspaceChanges(repo, snapBefore, store, t.signal, true);
  assert.deepEqual(snapCollected.map(a => a.path), ['Cargo.lock']);

  // Explicitly requested output inside target/release is collected while unrequested huge build files remain excluded
  const gitExplicit = await collectGitWorkspaceChanges(repo, gitBefore, store, t.signal, true, {
    explicitOutputPaths: ['target/release/exported.txt'],
  });
  assert.deepEqual(gitExplicit.artifacts.map(a => a.path), ['Cargo.lock', 'target/release/exported.txt']);

  const snapExplicit = await uploadWorkspaceChanges(repo, snapBefore, store, t.signal, true, {
    explicitOutputPaths: ['target/release/exported.txt'],
  });
  assert.deepEqual(snapExplicit.map(a => a.path), ['Cargo.lock', 'target/release/exported.txt']);
});

it('collectDeliverables skips scratch scripts/logs and host-disallowed paths before upload while keeping valid deliverables', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-deliv-filter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const delivDir = path.join(dir, 'deliverables', 'I1001');
  fs.mkdirSync(delivDir, { recursive: true });

  // Scratch helper scripts, raw logs, OS/editor junk, and host-disallowed paths
  fs.writeFileSync(path.join(delivDir, 'run_clippy.py'), 'print("helper")\n');
  fs.writeFileSync(path.join(delivDir, 'js_trace.log'), 'debug log line\n');
  fs.writeFileSync(path.join(delivDir, 'cargo.log.1'), 'rotated log\n');
  fs.writeFileSync(path.join(delivDir, 'helper.sh'), '#!/bin/sh\necho hi\n');
  fs.writeFileSync(path.join(delivDir, 'draft.tmp'), 'partial');
  fs.writeFileSync(path.join(delivDir, '.DS_Store'), 'junk');
  fs.writeFileSync(path.join(delivDir, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(delivDir, '~scratch.txt'), 'tilde');

  // Legitimate deliverables alongside scratch files
  const htmlBytes = Buffer.from('<h1>Verified</h1>\n');
  const mdBytes = Buffer.from('# Summary\n');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  fs.writeFileSync(path.join(delivDir, 'report.html'), htmlBytes);
  fs.writeFileSync(path.join(delivDir, 'summary.md'), mdBytes);
  fs.writeFileSync(path.join(delivDir, 'shot.png'), pngBytes);

  // Pre-existing hydrated file with a scratch extension is preserved if tracked in `bases`
  const priorLog = Buffer.from('existing-log-v2\n');
  fs.writeFileSync(path.join(delivDir, 'tracked.log'), priorLog);
  const bases = new Map([['tracked.log', { sha256: computeSha256('existing-log-v1\n'), sizeBytes: 16 }]]);

  const pushedShas: string[] = [];
  const store = new LocalCasBlobStore({
    rootDir: path.join(dir, 'cas'),
    remoteSync: {
      push: async (sha) => { pushedShas.push(sha); },
      pull: async () => null,
    },
  });

  const res = await collectDeliverables(delivDir, store, t.signal, false, bases, { resilient: true });
  assert.deepEqual(
    res.deliverables.map((d) => d.path),
    ['report.html', 'shot.png', 'summary.md', 'tracked.log'],
  );
  assert.deepEqual(
    new Set(pushedShas),
    new Set([computeSha256(htmlBytes), computeSha256(mdBytes), computeSha256(pngBytes), computeSha256(priorLog)]),
  );
  assert.equal(store.getSync(computeSha256('print("helper")\n')), null, 'scratch .py must not be staged in CAS');
  assert.equal(store.getSync(computeSha256('debug log line\n')), null, 'scratch .log must not be staged in CAS');
  assert.equal(store.getSync(computeSha256('SECRET=1\n')), null, 'sensitive .env must not be staged in CAS');
  assert.ok(res.overflow);
  assert.match(res.overflow.message, /skipped disallowed\/scratch deliverables/);
  assert.equal(res.overflow.omitted.length, 8);
  assert.equal(
    classifySkippedDeliverablePath('run.py', path.join(delivDir, 'run.py'), fs.realpathSync(delivDir), false),
    'scratch_file',
  );
  assert.equal(
    classifySkippedDeliverablePath('.env', path.join(delivDir, '.env'), fs.realpathSync(delivDir), true),
    'disallowed_path',
  );
});

it('collectDeliverables resilient mode retries transient 503 PUTs and isolates per-file 403/507/hardlink failures', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-deliv-resilient-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const delivDir = path.join(dir, 'deliverables', 'I1002');
  fs.mkdirSync(delivDir, { recursive: true });

  const goodBytes = Buffer.from('# Good Report\n');
  const flakyBytes = Buffer.from('{"ok":true}\n');
  const blockedBytes = Buffer.from('waf-blocked-payload-bytes');
  const goodSha = computeSha256(goodBytes);
  const flakySha = computeSha256(flakyBytes);
  const blockedSha = computeSha256(blockedBytes);
  fs.writeFileSync(path.join(delivDir, 'good.md'), goodBytes);
  fs.writeFileSync(path.join(delivDir, 'flaky.json'), flakyBytes);
  fs.writeFileSync(path.join(delivDir, 'blocked.bin'), blockedBytes);
  if (process.platform !== 'win32') {
    fs.writeFileSync(path.join(dir, 'external.txt'), 'linked');
    fs.linkSync(path.join(dir, 'external.txt'), path.join(delivDir, 'bad-hardlink.txt'));
  }

  let flakyAttempts = 0;
  let blockedAttempts = 0;
  const uploaded: string[] = [];
  const store = new LocalCasBlobStore({
    rootDir: path.join(dir, 'cas'),
    remoteSync: {
      push: async (sha) => {
        if (sha === flakySha) {
          flakyAttempts += 1;
          if (flakyAttempts === 1) throw new CasHttpError('PUT', sha, 503, 'CAS_OVERLOADED', 10);
        }
        if (sha === blockedSha) {
          blockedAttempts += 1;
          throw new CasHttpError('PUT', sha, 403, '{"code":"WAF_BLOCKED","message":"Rejected payload"}');
        }
        uploaded.push(sha);
      },
      pull: async () => null,
    },
  });

  const res = await collectDeliverables(delivDir, store, t.signal, false, new Map(), { resilient: true });
  assert.deepEqual(res.deliverables.map((d) => d.path), ['flaky.json', 'good.md']);
  assert.deepEqual(new Set(uploaded), new Set([goodSha, flakySha]));
  assert.equal(flakyAttempts, 2, 'transient 503 should retry and recover');
  assert.equal(blockedAttempts, 1, 'permanent 403 must fail fast without retrying');
  assert.ok(res.overflow);
  assert.match(res.overflow.message, /HTTP PUT 403 \(WAF_BLOCKED: Rejected payload\) \[path=blocked\.bin\]/);
  assert.ok(res.overflow.omitted.some((entry) => entry.path === 'blocked.bin'));
});

it('default remote-cas executor preserves committed Git changes when .venv symlinks and oversized untracked artifacts appear', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-exec-git-preserve-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const hostRepo = path.join(tmp, 'host-repo');
  const dataDir = path.join(tmp, 'node-data');
  const cas = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
  fs.mkdirSync(path.join(hostRepo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(hostRepo, 'src', 'app.ts'), 'export const version = 1;\n');
  await execGitAsync(['init'], { cwd: hostRepo });
  await execGitAsync(['config', 'user.name', 'Leaf Agent'], { cwd: hostRepo });
  await execGitAsync(['config', 'user.email', 'noreply@leafagent.app'], { cwd: hostRepo });
  await execGitAsync(['add', '.'], { cwd: hostRepo });
  await execGitAsync(['commit', '-m', 'init'], { cwd: hostRepo });

  const packaged = await packageGitWorkspace({ cas, excluded: [] }, hostRepo);
  assert.ok(packaged);
  const manifestSha = (await cas.put(Buffer.from(JSON.stringify({
    prompt: 'Update app.ts, commit, run venv tests and build',
    gitSync: packaged.gitSync,
  })))).sha256;

  let committedSha = '';
  const fakeDriver = makeFakeDriver('codex', async function* (req) {
      const cwd = req.cwd!;
      fs.writeFileSync(path.join(cwd, 'src', 'app.ts'), 'export const version = 2;\n');
      await execGitAsync(['config', 'user.name', 'Leaf Agent'], { cwd });
      await execGitAsync(['config', 'user.email', 'noreply@leafagent.app'], { cwd });
      await execGitAsync(['add', 'src/app.ts'], { cwd });
      await execGitAsync(['commit', '-m', 'update app'], { cwd });
      committedSha = (await execGitAsync(['rev-parse', 'HEAD'], { cwd })).trim().toLowerCase();

      // Create .venv symlink, custom untracked symlink, and 36 MiB untracked dump outside ignored dirs.
      if (process.platform !== 'win32') {
        const extTarget = path.join(tmp, 'ext-bin');
        fs.writeFileSync(extTarget, '#!/bin/sh\n');
        fs.mkdirSync(path.join(cwd, '.venv', 'bin'), { recursive: true });
        fs.symlinkSync(extTarget, path.join(cwd, '.venv', 'bin', 'python'));
        fs.mkdirSync(path.join(cwd, 'custom_env', 'bin'), { recursive: true });
        fs.symlinkSync(extTarget, path.join(cwd, 'custom_env', 'bin', 'tool'));
      }
      fs.mkdirSync(path.join(cwd, 'dist'), { recursive: true });
      const distBig = path.join(cwd, 'dist', 'bundle.js.map');
      fs.writeFileSync(distBig, '');
      fs.truncateSync(distBig, 36 * 1024 * 1024);

      fs.mkdirSync(path.join(cwd, 'tmp_dumps'), { recursive: true });
      const dumpBig = path.join(cwd, 'tmp_dumps', 'dump.bin');
      fs.writeFileSync(dumpBig, '');
      fs.truncateSync(dumpBig, 36 * 1024 * 1024);

      yield {
        type: 'completed',
        runtimeId: 'codex',
        text: 'Updated src/app.ts and committed.',
        usage: { inputTokens: 100, outputTokens: 25, costUsd: 0.01 },
        latencyMs: 12,
        timestamp: Date.now(),
      };
  });

  const execute = createDefaultRemoteCasTurnExecutor({
    nodeId: 'peer-git-preserve',
    dataDir,
    capabilitiesConfigPath: false,
    env: {},
    runtimeDrivers: new RuntimeDriverRegistry([fakeDriver]),
  });

  const turn: TurnAssignFrame = {
    type: 'turn.assign',
    turnId: 'turn-git-preserve-1',
    leaseEpoch: 1,
    agentType: 'codex',
    actionScope: 'os=linux arch=x64 cwd=/work branch=main baseline=abc writeScope=. port=4000 goal=preserve',
    actorId: 'w-git-preserve',
    inputManifestSha256: manifestSha,
    blobRefs: [manifestSha, ...(packaged.gitSync.bundleSha256 ? [packaged.gitSync.bundleSha256] : [])],
    ts: Date.now(),
  };

  const outcome = await execute(turn, { actorId: 'w-git-preserve' }, t.signal, cas, { deferUpload: true });
  assert.equal(outcome.outcome, 'ok', `expected ok outcome, got ${outcome.outcome}: ${outcome.error ?? ''}`);
  assert.ok(outcome.outputSha256);

  const outputDoc = JSON.parse(cas.getSync(outcome.outputSha256)!.data.toString('utf8'));
  assert.equal(outputDoc.text, 'Updated src/app.ts and committed.');
  assert.equal(outputDoc.gitSync?.headCommit, committedSha);
  assert.deepEqual(
    outputDoc.artifacts.map((a: { path: string; action: string }) => [a.path, a.action]),
    [['src/app.ts', 'modified']],
  );
  assert.ok(outputDoc.omittedUntracked?.some((e: { path: string }) => e.path === 'tmp_dumps/dump.bin'));
  assert.match(outputDoc.workspaceWarning ?? '', /committed Git changes preserved/);
  if (process.platform !== 'win32') {
    assert.ok(outputDoc.skippedSymlinks?.some((s: { path: string }) => s.path === 'custom_env/bin/tool'));
  }
});
