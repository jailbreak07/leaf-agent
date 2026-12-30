import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LocalCasBlobStore, computeSha256 } from '../src/index.ts';
import {
  applyDeliverables,
  applyWorkspaceAsync,
  packageWorkspaceAsync,
  prepareDeliverablesApply,
  prepareWorkspaceApply,
  type DeliverablesBinding,
  type RemoteCasTurnReceipt,
  type WorkspaceBinding,
  type WorkspaceStore,
} from '../src/remote-cas-workspace.ts';
import {
  isFilesystemCaseInsensitiveAsync,
  normalizeCasePathKey,
} from '../src/remote-cas/path-case.ts';

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function listTreeRelative(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const results: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        results.push(`${rel}/`);
        walk(path.join(dir, entry.name), rel);
      } else {
        results.push(rel);
      }
    }
  };
  walk(root, '');
  return results;
}

function makeDeliverablesReceipt(
  cas: LocalCasBlobStore,
  manifest: string,
  payload: {
    readonly deliverables?: readonly Record<string, unknown>[];
    readonly deletedDeliverables?: readonly Record<string, unknown>[];
  },
): RemoteCasTurnReceipt {
  const turn = { turnId: 'turn-case-1', actorId: 'worker-case', nodeId: 'node-case' };
  const outputSha256 = cas.putSync(JSON.stringify({
    ...turn,
    schemaVersion: 1,
    inputBlobRefs: [manifest],
    deliverables: payload.deliverables ?? [],
    ...(payload.deletedDeliverables !== undefined ? { deletedDeliverables: payload.deletedDeliverables } : {}),
  })).sha256;
  return { ...turn, outputSha256, outcome: 'ok', completedAt: 1 };
}

function makeWorkspaceReceipt(
  cas: LocalCasBlobStore,
  manifest: string,
  artifacts: readonly Record<string, unknown>[],
): RemoteCasTurnReceipt {
  const turn = { turnId: 'turn-ws-case-1', actorId: 'worker-case', nodeId: 'node-case' };
  const outputSha256 = cas.putSync(JSON.stringify({
    ...turn,
    schemaVersion: 1,
    inputBlobRefs: [manifest],
    artifacts,
  })).sha256;
  return { ...turn, outputSha256, outcome: 'ok', completedAt: 1 };
}

async function createWorkspaceBinding(
  store: WorkspaceStore,
  workspaceRoot: string,
): Promise<WorkspaceBinding> {
  const snap = await packageWorkspaceAsync(store, workspaceRoot);
  assert.ok(snap?.binding, 'expected packaged workspace snapshot');
  const manifest = store.cas.putSync(JSON.stringify({ files: snap.files })).sha256;
  return {
    ...snap.binding,
    manifest,
  };
}

describe('remote-cas preflight case-collision validation', () => {
  it('canonicalizes ASCII case, Unicode NFC/NFD, and multi-char folds consistently', () => {
    assert.equal(normalizeCasePathKey('report.html'), normalizeCasePathKey('Report.html'));
    assert.equal(normalizeCasePathKey('dir/a.md'), normalizeCasePathKey('DIR/a.md'));
    assert.equal(normalizeCasePathKey('caf\u00e9.md'), normalizeCasePathKey('cafe\u0301.md'));
    assert.equal(normalizeCasePathKey('gro\u00df.md'), normalizeCasePathKey('gro\u1e9e.md'));
    assert.equal(normalizeCasePathKey('gro\u00df.md'), normalizeCasePathKey('gross.md'));
    assert.equal(normalizeCasePathKey('\u03c2.md'), normalizeCasePathKey('\u03c3.md'));
  });

  it('probes filesystem case-sensitivity without mutating the target directory', async t => {
    const tmp = makeTempDir('leaf-fs-case-probe-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const emptyDir = path.join(tmp, 'emptyWorkspace');
    fs.mkdirSync(emptyDir);
    const beforeEmpty = fs.readdirSync(emptyDir);
    const emptyResult = await isFilesystemCaseInsensitiveAsync(emptyDir);
    assert.deepEqual(fs.readdirSync(emptyDir), beforeEmpty);

    const nonExistentChild = path.join(emptyDir, 'deliverables', 'I1001');
    const missingResult = await isFilesystemCaseInsensitiveAsync(nonExistentChild);
    assert.equal(fs.existsSync(nonExistentChild), false);
    assert.equal(missingResult, emptyResult);

    const populatedDir = path.join(tmp, 'populatedWorkspace');
    fs.mkdirSync(populatedDir);
    fs.writeFileSync(path.join(populatedDir, 'sample.txt'), 'ok');
    const populatedResult = await isFilesystemCaseInsensitiveAsync(populatedDir);
    assert.deepEqual(fs.readdirSync(populatedDir), ['sample.txt']);
    assert.equal(populatedResult, emptyResult);

    if (process.platform === 'linux') {
      assert.equal(populatedResult, false);
    }
  });

  it('rejects intra-batch case-folded collisions in prepareDeliverablesApply unconditionally with zero host mutation', async t => {
    const tmp = makeTempDir('leaf-deliv-case-batch-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    const store: WorkspaceStore = { cas, excluded: [] };
    const issueId = 'I1001';
    const hostDir = path.join(tmp, 'deliverables', issueId);
    const manifest = cas.putSync(JSON.stringify({ deliverables: { issueId, files: [] } })).sha256;
    const binding: DeliverablesBinding = { issueId, hostDir, manifest };

    const blobA = cas.putSync('<h1>lower</h1>');
    const blobB = cas.putSync('<h1>upper</h1>');

    // Direct filename case collision: report.html + Report.html
    const reportCollision = makeDeliverablesReceipt(cas, manifest, {
      deliverables: [
        { path: 'report.html', sha256: blobA.sha256, sizeBytes: blobA.rawBytes },
        { path: 'Report.html', sha256: blobB.sha256, sizeBytes: blobB.rawBytes },
      ],
    });
    await assert.rejects(
      prepareDeliverablesApply(store, binding, reportCollision, { caseInsensitive: false }),
      /remote_cas_invalid_deliverables:case_collision/,
    );
    await assert.rejects(
      prepareDeliverablesApply(store, binding, reportCollision, { caseInsensitive: true }),
      /remote_cas_invalid_deliverables:case_collision/,
    );

    // Same file under differently-cased directories: dir/a.md + DIR/a.md
    const sameFileDiffDir = makeDeliverablesReceipt(cas, manifest, {
      deliverables: [
        { path: 'dir/a.md', sha256: blobA.sha256, sizeBytes: blobA.rawBytes },
        { path: 'DIR/a.md', sha256: blobB.sha256, sizeBytes: blobB.rawBytes },
      ],
    });
    await assert.rejects(
      prepareDeliverablesApply(store, binding, sameFileDiffDir),
      /remote_cas_invalid_deliverables:case_collision/,
    );

    // Different files under differently-cased directories: Dir/a.md + dir/b.md
    const diffFileDiffDir = makeDeliverablesReceipt(cas, manifest, {
      deliverables: [
        { path: 'Dir/a.md', sha256: blobA.sha256, sizeBytes: blobA.rawBytes },
        { path: 'dir/b.md', sha256: blobB.sha256, sizeBytes: blobB.rawBytes },
      ],
    });
    await assert.rejects(
      prepareDeliverablesApply(store, binding, diffFileDiffDir),
      /remote_cas_invalid_deliverables:case_collision/,
    );

    // Folded file-vs-ancestor-directory collision: dir + DIR/a.md
    const fileVsDir = makeDeliverablesReceipt(cas, manifest, {
      deliverables: [
        { path: 'dir', sha256: blobA.sha256, sizeBytes: blobA.rawBytes },
        { path: 'DIR/a.md', sha256: blobB.sha256, sizeBytes: blobB.rawBytes },
      ],
    });
    await assert.rejects(
      prepareDeliverablesApply(store, binding, fileVsDir),
      /remote_cas_invalid_deliverables:case_collision/,
    );

    // Unicode NFC vs NFD collision
    const nfcVsNfd = makeDeliverablesReceipt(cas, manifest, {
      deliverables: [
        { path: 'caf\u00e9.md', sha256: blobA.sha256, sizeBytes: blobA.rawBytes },
        { path: 'cafe\u0301.md', sha256: blobB.sha256, sizeBytes: blobB.rawBytes },
      ],
    });
    await assert.rejects(
      prepareDeliverablesApply(store, binding, nfcVsNfd),
      /remote_cas_invalid_deliverables:case_collision/,
    );

    // Duplicate case-folded deletions
    const delManifest = cas.putSync(JSON.stringify({
      deliverables: {
        issueId,
        files: [
          { path: 'report.html', sha256: blobA.sha256 },
          { path: 'Report.html', sha256: blobB.sha256 },
        ],
      },
    })).sha256;
    const delBinding: DeliverablesBinding = { issueId, hostDir, manifest: delManifest };
    const dupDelete = makeDeliverablesReceipt(cas, delManifest, {
      deletedDeliverables: [
        { path: 'report.html', baseSha256: blobA.sha256 },
        { path: 'Report.html', baseSha256: blobB.sha256 },
      ],
    });
    await assert.rejects(
      prepareDeliverablesApply(store, delBinding, dupDelete),
      /remote_cas_invalid_deliverables:case_collision/,
    );

    // Verify zero host mutation across all rejected preflights
    assert.equal(fs.existsSync(path.join(tmp, 'deliverables')), false);
  });

  it('guards existing host deliverables against case clobbering on case-insensitive hosts while permitting explicit case-only rename', async t => {
    const tmp = makeTempDir('leaf-deliv-case-host-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    const store: WorkspaceStore = { cas, excluded: [] };
    const issueId = 'I1002';
    const hostDir = path.join(tmp, 'deliverables', issueId);
    fs.mkdirSync(path.join(hostDir, 'Dir'), { recursive: true });
    fs.writeFileSync(path.join(hostDir, 'report.html'), 'old report');
    fs.writeFileSync(path.join(hostDir, 'Dir', 'keep.md'), 'keep');

    const oldSha = cas.putSync('old report').sha256;
    const keepSha = cas.putSync('keep').sha256;
    const newBlob = cas.putSync('new report');
    const manifest = cas.putSync(JSON.stringify({
      deliverables: {
        issueId,
        files: [
          { path: 'report.html', sha256: oldSha },
          { path: 'Dir/keep.md', sha256: keepSha },
        ],
      },
    })).sha256;
    const binding: DeliverablesBinding = { issueId, hostDir, manifest };

    // Clobbering existing report.html with Report.html (without deleting report.html) must reject in preflight
    const clobberReceipt = makeDeliverablesReceipt(cas, manifest, {
      deliverables: [{ path: 'Report.html', sha256: newBlob.sha256, sizeBytes: newBlob.rawBytes }],
    });
    await assert.rejects(
      prepareDeliverablesApply(store, binding, clobberReceipt, { caseInsensitive: true }),
      /remote_cas_workspace_conflict:case_collision:deliverables\/I1002\/Report\.html/,
    );
    assert.deepEqual(listTreeRelative(hostDir), ['Dir/', 'Dir/keep.md', 'report.html']);
    assert.equal(fs.readFileSync(path.join(hostDir, 'report.html'), 'utf8'), 'old report');

    // Conflicting directory casing against existing Dir/ must reject in preflight
    const dirCollisionReceipt = makeDeliverablesReceipt(cas, manifest, {
      deliverables: [{ path: 'dir/other.md', sha256: newBlob.sha256, sizeBytes: newBlob.rawBytes }],
    });
    await assert.rejects(
      prepareDeliverablesApply(store, binding, dirCollisionReceipt, { caseInsensitive: true }),
      /remote_cas_workspace_conflict:case_collision:deliverables\/I1002\/dir\/other\.md/,
    );
    assert.deepEqual(listTreeRelative(hostDir), ['Dir/', 'Dir/keep.md', 'report.html']);

    // Clean explicit case-only rename (delete report.html + add Report.html) succeeds, replays idempotently, and rolls back cleanly
    const renameReceipt = makeDeliverablesReceipt(cas, manifest, {
      deletedDeliverables: [{ path: 'report.html', baseSha256: oldSha }],
      deliverables: [{ path: 'Report.html', sha256: newBlob.sha256, sizeBytes: newBlob.rawBytes }],
    });
    const plan = await prepareDeliverablesApply(store, binding, renameReceipt, { caseInsensitive: true });
    assert.equal(plan.writesHost, true);
    const applied = await plan.commit();
    assert.deepEqual(applied.result, ['Report.html']);
    assert.equal(fs.existsSync(path.join(hostDir, 'Report.html')), true);
    assert.equal(fs.readFileSync(path.join(hostDir, 'Report.html'), 'utf8'), 'new report');
    if (process.platform === 'linux') {
      assert.equal(fs.existsSync(path.join(hostDir, 'report.html')), false);
    }

    const replay = await prepareDeliverablesApply(store, binding, renameReceipt, { caseInsensitive: true });
    assert.equal(replay.writesHost, false);

    await applied.rollback();
    assert.deepEqual(listTreeRelative(hostDir), ['Dir/', 'Dir/keep.md', 'report.html']);
    assert.equal(fs.readFileSync(path.join(hostDir, 'report.html'), 'utf8'), 'old report');

    // End-to-end applyDeliverables also works cleanly
    const written = await applyDeliverables(store, binding, renameReceipt, { caseInsensitive: true });
    assert.deepEqual(written, ['Report.html']);
    assert.deepEqual(listTreeRelative(hostDir), ['Dir/', 'Dir/keep.md', 'Report.html']);
  });

  it('rejects intra-batch and host case collisions in prepareWorkspaceApply on case-insensitive hosts with zero host mutation', async t => {
    const tmp = makeTempDir('leaf-ws-case-insensitive-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    const store: WorkspaceStore = { cas, excluded: [] };
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'README.md'), 'base\n');

    const binding = await createWorkspaceBinding(store, ws);
    const blobA = cas.putSync('export const a = 1;\n');
    const blobB = cas.putSync('export const b = 2;\n');

    // Intra-batch same-dir file collision: src/app.ts + src/App.ts
    const fileCollision = makeWorkspaceReceipt(cas, binding.manifest, [
      { path: 'src/app.ts', action: 'added', sha256: blobA.sha256, sizeBytes: blobA.rawBytes },
      { path: 'src/App.ts', action: 'added', sha256: blobB.sha256, sizeBytes: blobB.rawBytes },
    ]);
    await assert.rejects(
      prepareWorkspaceApply(store, binding, fileCollision, { caseInsensitive: true }),
      /remote_cas_workspace_conflict:case_collision:src\/App\.ts/,
    );
    assert.deepEqual(listTreeRelative(ws), ['README.md']);

    // Intra-batch directory-casing collision: Dir/file.ts + dir/other.ts
    const dirCollision = makeWorkspaceReceipt(cas, binding.manifest, [
      { path: 'Dir/file.ts', action: 'added', sha256: blobA.sha256, sizeBytes: blobA.rawBytes },
      { path: 'dir/other.ts', action: 'added', sha256: blobB.sha256, sizeBytes: blobB.rawBytes },
    ]);
    await assert.rejects(
      prepareWorkspaceApply(store, binding, dirCollision, { caseInsensitive: true }),
      /remote_cas_workspace_conflict:case_collision:dir\/other\.ts/,
    );
    assert.deepEqual(listTreeRelative(ws), ['README.md']);

    // Intra-batch folded file-vs-directory collision: src/mod + src/MOD/index.ts
    const fileVsDir = makeWorkspaceReceipt(cas, binding.manifest, [
      { path: 'src/mod', action: 'added', sha256: blobA.sha256, sizeBytes: blobA.rawBytes },
      { path: 'src/MOD/index.ts', action: 'added', sha256: blobB.sha256, sizeBytes: blobB.rawBytes },
    ]);
    await assert.rejects(
      prepareWorkspaceApply(store, binding, fileVsDir, { caseInsensitive: true }),
      /remote_cas_workspace_conflict:case_collision/,
    );
    assert.deepEqual(listTreeRelative(ws), ['README.md']);

    // Intra-batch Unicode NFC vs NFD collision
    const nfcVsNfd = makeWorkspaceReceipt(cas, binding.manifest, [
      { path: 'src/caf\u00e9.ts', action: 'added', sha256: blobA.sha256, sizeBytes: blobA.rawBytes },
      { path: 'src/cafe\u0301.ts', action: 'added', sha256: blobB.sha256, sizeBytes: blobB.rawBytes },
    ]);
    await assert.rejects(
      prepareWorkspaceApply(store, binding, nfcVsNfd, { caseInsensitive: true }),
      /remote_cas_workspace_conflict:case_collision/,
    );
    assert.deepEqual(listTreeRelative(ws), ['README.md']);

    // Existing host file collision: README.md already exists, batch adds readme.md without deleting README.md
    const existingFileCollision = makeWorkspaceReceipt(cas, binding.manifest, [
      { path: 'readme.md', action: 'added', sha256: blobA.sha256, sizeBytes: blobA.rawBytes },
    ]);
    await assert.rejects(
      prepareWorkspaceApply(store, binding, existingFileCollision, { caseInsensitive: true }),
      /remote_cas_workspace_conflict:case_collision:readme\.md/,
    );
    assert.deepEqual(listTreeRelative(ws), ['README.md']);
    assert.equal(fs.readFileSync(path.join(ws, 'README.md'), 'utf8'), 'base\n');

    // Clean case-only rename on host: delete README.md + add readme.md
    const readmeBaseSha = computeSha256('base\n');
    const renameReceipt = makeWorkspaceReceipt(cas, binding.manifest, [
      { path: 'README.md', action: 'deleted', baseSha256: readmeBaseSha, sha256: null, sizeBytes: 0 },
      { path: 'readme.md', action: 'added', sha256: blobA.sha256, sizeBytes: blobA.rawBytes },
    ]);
    const renamePlan = await prepareWorkspaceApply(store, binding, renameReceipt, { caseInsensitive: true });
    assert.equal(renamePlan.writesHost, true);
    const renameApplied = await renamePlan.commit();
    assert.equal(fs.readFileSync(path.join(ws, 'readme.md'), 'utf8'), 'export const a = 1;\n');
    if (process.platform === 'linux') {
      assert.equal(fs.existsSync(path.join(ws, 'README.md')), false);
    }
    const renameReplay = await prepareWorkspaceApply(store, binding, renameReceipt, { caseInsensitive: true });
    assert.equal(renameReplay.writesHost, false);
    await renameApplied.rollback();
    assert.deepEqual(listTreeRelative(ws), ['README.md']);
    assert.equal(fs.readFileSync(path.join(ws, 'README.md'), 'utf8'), 'base\n');

    // Existing host directory-casing collision: Dir/keep.ts exists on host, batch adds dir/other.ts
    fs.mkdirSync(path.join(ws, 'Dir'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'Dir', 'keep.ts'), 'export const keep = true;\n');
    const dirBinding = await createWorkspaceBinding(store, ws);
    const existingDirCollision = makeWorkspaceReceipt(cas, dirBinding.manifest, [
      { path: 'dir/other.ts', action: 'added', sha256: blobB.sha256, sizeBytes: blobB.rawBytes },
    ]);
    await assert.rejects(
      prepareWorkspaceApply(store, dirBinding, existingDirCollision, { caseInsensitive: true }),
      /remote_cas_workspace_conflict:case_collision:dir\/other\.ts/,
    );
    assert.deepEqual(listTreeRelative(ws), ['Dir/', 'Dir/keep.ts', 'README.md']);
  });

  it('preserves exact-case file<->directory replacements while rejecting mismatched-case replacements on case-insensitive hosts', async t => {
    const tmp = makeTempDir('leaf-ws-file-dir-replace-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    const store: WorkspaceStore = { cas, excluded: [] };
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'pkg'), 'file-content');

    const binding = await createWorkspaceBinding(store, ws);
    const baseSha = computeSha256('file-content');
    const childBlob = cas.putSync('child-content');

    // Mismatched case: delete pkg + add PKG/index.ts -> rejected on case-insensitive host
    const badReplace = makeWorkspaceReceipt(cas, binding.manifest, [
      { path: 'pkg', action: 'deleted', baseSha256: baseSha, sha256: null, sizeBytes: 0 },
      { path: 'PKG/index.ts', action: 'added', sha256: childBlob.sha256, sizeBytes: childBlob.rawBytes },
    ]);
    await assert.rejects(
      prepareWorkspaceApply(store, binding, badReplace, { caseInsensitive: true }),
      /remote_cas_workspace_conflict:case_collision/,
    );
    assert.deepEqual(listTreeRelative(ws), ['pkg']);

    // Exact case: delete pkg + add pkg/index.ts -> allowed and commits cleanly
    const goodReplace = makeWorkspaceReceipt(cas, binding.manifest, [
      { path: 'pkg', action: 'deleted', baseSha256: baseSha, sha256: null, sizeBytes: 0 },
      { path: 'pkg/index.ts', action: 'added', sha256: childBlob.sha256, sizeBytes: childBlob.rawBytes },
    ]);
    await applyWorkspaceAsync(store, binding, goodReplace, { caseInsensitive: true });
    assert.deepEqual(listTreeRelative(ws), ['pkg/', 'pkg/index.ts']);
  });

  it('allows legitimately coexisting differently-cased paths on case-sensitive Linux filesystems', async t => {
    const tmp = makeTempDir('leaf-ws-case-sensitive-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const isCaseInsensitive = await isFilesystemCaseInsensitiveAsync(tmp);
    if (isCaseInsensitive) return;

    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    const store: WorkspaceStore = { cas, excluded: [] };
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(ws, { recursive: true });

    const binding = await createWorkspaceBinding(store, ws);
    const upperBlob = cas.putSync('/* uppercase target */\n');
    const lowerBlob = cas.putSync('/* lowercase match */\n');
    const dirA = cas.putSync('dir A\n');
    const dirB = cas.putSync('dir B\n');

    const receipt = makeWorkspaceReceipt(cas, binding.manifest, [
      { path: 'net/xt_CONNMARK.c', action: 'added', sha256: upperBlob.sha256, sizeBytes: upperBlob.rawBytes },
      { path: 'net/xt_connmark.c', action: 'added', sha256: lowerBlob.sha256, sizeBytes: lowerBlob.rawBytes },
      { path: 'Dir/file.ts', action: 'added', sha256: dirA.sha256, sizeBytes: dirA.rawBytes },
      { path: 'dir/other.ts', action: 'added', sha256: dirB.sha256, sizeBytes: dirB.rawBytes },
    ]);

    // Auto-probed on case-sensitive Linux FS: succeeds cleanly without false positives
    const plan = await prepareWorkspaceApply(store, binding, receipt);
    assert.equal(plan.writesHost, true);
    await plan.commit();
    assert.equal(fs.readFileSync(path.join(ws, 'net/xt_CONNMARK.c'), 'utf8'), '/* uppercase target */\n');
    assert.equal(fs.readFileSync(path.join(ws, 'net/xt_connmark.c'), 'utf8'), '/* lowercase match */\n');
    assert.equal(fs.readFileSync(path.join(ws, 'Dir/file.ts'), 'utf8'), 'dir A\n');
    assert.equal(fs.readFileSync(path.join(ws, 'dir/other.ts'), 'utf8'), 'dir B\n');
  });
});
