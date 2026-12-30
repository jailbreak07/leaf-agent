import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LocalCasBlobStore, execGitAsync, formatRemoteCasUploadError } from '../src/index.ts';
import { WORKSPACE_GENERATED_DIRS } from '../src/protocol.ts';
import {
  applyDeliverables,
  captureGitWorkspaceBefore,
  collectGitWorkspaceChanges,
  isExcludedBuildArtifactPath,
  packageGitWorkspace,
  packageWorkspaceAsync,
  prepareDeliverablesApply,
  prepareWorkspaceApply,
  rollbackHostUndo,
  snapshotWorkspace,
  uploadWorkspaceChanges,
  type WorkspaceStore,
  type WorkspaceSymlinkInfo,
} from '../src/remote-cas-workspace.ts';

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('remote-cas workspace build-output exclusion and error detail preservation', () => {
  it('keeps large workspaces complete, accounts for hardlinks, binds Git subdirectories, and validates tracked symlinks', async t => {
    const tmp = makeTempDir('leaf-cas-scale-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    const store: WorkspaceStore = { cas, excluded: [] };

    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    for (let index = 0; index < 300; index += 1) {
      fs.writeFileSync(path.join(plain, `file-${String(index).padStart(3, '0')}.txt`), `${index}\n`);
    }
    const plainSnapshot = await packageWorkspaceAsync(store, plain);
    assert.ok(plainSnapshot);
    assert.equal(plainSnapshot.files.length, 300);
    assert.equal(plainSnapshot.workspaceTruncation.truncated, false);

    const hardlinks = path.join(tmp, 'hardlinks');
    fs.mkdirSync(hardlinks, { recursive: true });
    fs.writeFileSync(path.join(hardlinks, 'original.txt'), 'shared\n');
    fs.linkSync(path.join(hardlinks, 'original.txt'), path.join(hardlinks, 'alias.txt'));
    const hardlinkSnapshot = await packageWorkspaceAsync(store, hardlinks);
    assert.ok(hardlinkSnapshot);
    assert.equal(hardlinkSnapshot.workspaceTruncation.truncated, true);
    assert.equal(hardlinkSnapshot.workspaceTruncation.omittedFiles, 2);
    assert.match(hardlinkSnapshot.workspaceWarning ?? '', /hard-linked regular file/);

    const repo = path.join(tmp, 'repo');
    const web = path.join(repo, 'packages', 'web');
    fs.mkdirSync(web, { recursive: true });
    await execGitAsync(['init', '-q'], { cwd: repo });
    await execGitAsync(['config', 'user.name', 'Leaf Test'], { cwd: repo });
    await execGitAsync(['config', 'user.email', 'test@example.com'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), 'repo\n');
    for (let index = 0; index < 300; index += 1) {
      fs.writeFileSync(path.join(web, `module-${String(index).padStart(3, '0')}.ts`), `export const n = ${index};\n`);
    }
    await execGitAsync(['add', '.'], { cwd: repo });
    await execGitAsync(['commit', '-qm', 'initial'], { cwd: repo });
    const subdirSnapshot = await packageGitWorkspace(store, web);
    assert.ok(subdirSnapshot);
    assert.equal(subdirSnapshot.binding.root, fs.realpathSync(repo));
    assert.equal(subdirSnapshot.gitSync.workspaceSubdir, 'packages/web');

    const symlinkRepo = path.join(tmp, 'symlink-repo');
    fs.mkdirSync(symlinkRepo, { recursive: true });
    await execGitAsync(['init', '-q'], { cwd: symlinkRepo });
    await execGitAsync(['config', 'user.name', 'Leaf Test'], { cwd: symlinkRepo });
    await execGitAsync(['config', 'user.email', 'test@example.com'], { cwd: symlinkRepo });
    fs.writeFileSync(path.join(symlinkRepo, 'target.txt'), 'target\n');
    fs.writeFileSync(path.join(symlinkRepo, 'link.txt'), 'placeholder\n');
    fs.writeFileSync(path.join(symlinkRepo, 'escape.txt'), 'placeholder\n');
    await execGitAsync(['add', '.'], { cwd: symlinkRepo });
    await execGitAsync(['commit', '-qm', 'initial'], { cwd: symlinkRepo });
    fs.unlinkSync(path.join(symlinkRepo, 'link.txt'));
    fs.symlinkSync('target.txt', path.join(symlinkRepo, 'link.txt'));
    const safePatch = await packageGitWorkspace(store, symlinkRepo);
    assert.ok(safePatch);
    assert.ok(safePatch.gitSync.patchSha256);
    fs.unlinkSync(path.join(symlinkRepo, 'link.txt'));
    fs.writeFileSync(path.join(symlinkRepo, 'link.txt'), 'placeholder\n');
    await execGitAsync(['checkout', '--', 'link.txt'], { cwd: symlinkRepo });
    fs.unlinkSync(path.join(symlinkRepo, 'escape.txt'));
    fs.symlinkSync('../outside', path.join(symlinkRepo, 'escape.txt'));
    await assert.rejects(
      () => packageGitWorkspace(store, symlinkRepo),
      /remote_cas_git_sync_unsafe_patch: symlink target escapes workspace/,
    );
  });

  it('excludes heavy build artifact directories unless explicitly requested as an output path', () => {
    assert.equal(isExcludedBuildArtifactPath('target/debug/leaf'), true);
    assert.equal(isExcludedBuildArtifactPath('apps/desktop/src-tauri/target/release/bundle/app'), true);
    assert.equal(isExcludedBuildArtifactPath('node_modules/pkg/index.js'), true);
    assert.equal(isExcludedBuildArtifactPath('.git/config'), true);
    assert.equal(isExcludedBuildArtifactPath('.turbo/cache/abc.tar.zst'), true);
    assert.equal(isExcludedBuildArtifactPath('.next/static/chunks/main.js'), true);

    assert.equal(isExcludedBuildArtifactPath('src/target.ts'), false);
    assert.equal(isExcludedBuildArtifactPath('Cargo.lock'), false);
    assert.equal(isExcludedBuildArtifactPath('packages/node/src/wss-client.ts'), false);

    // Broad catch-all patterns do NOT override heavy build directory exclusions
    assert.equal(isExcludedBuildArtifactPath('target/debug/leaf', ['.', '**', '*']), true);
    assert.equal(isExcludedBuildArtifactPath('.next/cache/chunk.js', ['**']), true);

    // Explicit output paths override build-dir exclusion (except `.git`, which is never allowed)
    assert.equal(isExcludedBuildArtifactPath('target/release/leaf-bin', ['target/release/leaf-bin']), false);
    assert.equal(isExcludedBuildArtifactPath('target/release/bundle/app.dmg', ['target/release/**']), false);
    assert.equal(isExcludedBuildArtifactPath('target/debug/leaf-bin', ['target/release/**']), true);
    assert.equal(isExcludedBuildArtifactPath('.git/HEAD', ['.git/**']), true);
  });

  it('packageGitWorkspace skips unignored heavy build outputs while keeping normal untracked files and explicit outputs', async (t) => {
    const tmp = makeTempDir('leaf-cas-excludes-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const repo = path.join(tmp, 'repo');
    const casDir = path.join(tmp, 'cas');
    fs.mkdirSync(repo, { recursive: true });
    await execGitAsync(['init'], { cwd: repo });
    await execGitAsync(['config', 'user.name', 'Test'], { cwd: repo });
    await execGitAsync(['config', 'user.email', 'test@example.com'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    await execGitAsync(['add', 'README.md'], { cwd: repo });
    await execGitAsync(['commit', '-m', 'init'], { cwd: repo });

    // Create unignored build artifact files across heavy build dirs (no .gitignore!)
    for (const rel of [
      'target/debug/deps/libhuge.rlib',
      'apps/desktop/src-tauri/target/debug/desktop',
      '.turbo/cache/entry.json',
      '.next/server/app.js',
      'node_modules/left-pad/index.js',
    ]) {
      const abs = path.join(repo, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, 'transient build output');
    }
    fs.writeFileSync(path.join(repo, 'Cargo.lock'), '# lockfile\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/lib.rs'), 'pub fn ok() {}\n');

    const store: WorkspaceStore = { cas: new LocalCasBlobStore({ rootDir: casDir }), excluded: [] };
    const packaged = await packageGitWorkspace(store, repo);
    assert.ok(packaged);
    const untrackedPaths = (packaged.gitSync.untrackedFiles ?? []).map((f) => f.path);
    assert.deepEqual(untrackedPaths, ['Cargo.lock', 'src/lib.rs']);

    // Explicitly requested output inside target/ is included when requested
    const packagedExplicit = await packageGitWorkspace(store, repo, {
      explicitOutputPaths: ['target/debug/deps/libhuge.rlib'],
    });
    assert.ok(packagedExplicit);
    const explicitPaths = (packagedExplicit.gitSync.untrackedFiles ?? []).map((f) => f.path);
    assert.deepEqual(explicitPaths, ['Cargo.lock', 'src/lib.rs', 'target/debug/deps/libhuge.rlib']);
  });

  it('preserves size_mismatch / size_exceeded and HTTP/file_changed details in CAS errors', async (t) => {
    const tmp = makeTempDir('leaf-cas-err-detail-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const root = path.join(tmp, 'ws');
    const casDir = path.join(tmp, 'cas');
    fs.mkdirSync(root, { recursive: true });
    const cas = new LocalCasBlobStore({ rootDir: casDir });
    const store: WorkspaceStore = { cas, excluded: [] };

    const manifestBlob = await cas.put(Buffer.from(JSON.stringify({ schemaVersion: 1, files: [] })));
    const payload = Buffer.from('hello world');
    const payloadBlob = await cas.put(payload);

    // 1. Workspace apply size_mismatch preserves path & byte counts
    const mismatchOutput = await cas.put(Buffer.from(JSON.stringify({
      schemaVersion: 1,
      turnId: 't-1',
      actorId: 'a-1',
      nodeId: 'n-1',
      inputBlobRefs: [manifestBlob.sha256],
      artifacts: [
        { path: 'src/app.ts', action: 'added', sha256: payloadBlob.sha256, sizeBytes: payload.length + 7 },
      ],
    })));
    const st = fs.lstatSync(root, { bigint: true });
    await assert.rejects(
      () => prepareWorkspaceApply(
        store,
        { root, identity: `${st.dev}/${st.ino}`, manifest: manifestBlob.sha256 },
        { turnId: 't-1', actorId: 'a-1', nodeId: 'n-1', outputSha256: mismatchOutput.sha256 },
      ),
      /remote_cas_invalid_size:size_mismatch:src\/app\.ts \(expected 18 bytes, blob has 11 bytes\)/,
    );

    // 2. Deliverables apply size_exceeded preserves path & limit
    const delivDir = path.join(tmp, 'deliverables', 'I9999');
    const oversizedOutput = await cas.put(Buffer.from(JSON.stringify({
      schemaVersion: 1,
      turnId: 't-2',
      actorId: 'a-1',
      nodeId: 'n-1',
      inputBlobRefs: [manifestBlob.sha256],
      deliverables: [
        { path: 'huge.bin', sha256: payloadBlob.sha256, sizeBytes: 40 * 1024 * 1024 },
      ],
    })));
    await assert.rejects(
      () => prepareDeliverablesApply(
        store,
        { issueId: 'I9999', hostDir: delivDir, manifest: manifestBlob.sha256 },
        { turnId: 't-2', actorId: 'a-1', nodeId: 'n-1', outputSha256: oversizedOutput.sha256 },
      ),
      /remote_cas_invalid_size:size_exceeded:huge\.bin/,
    );

    // 3. formatRemoteCasUploadError preserves file_changed and HTTP status causes
    const sha = payloadBlob.sha256;
    assert.match(
      formatRemoteCasUploadError('artifact', sha, new Error('remote_cas_artifact_changed:file_changed:target/a.o')),
      /remote_cas_artifact_changed:file_changed:target\/a\.o/,
    );
    assert.match(
      formatRemoteCasUploadError('artifact', sha, { status: 413, method: 'PUT', detail: '{"code":"size_exceeded"}' }),
      /HTTP PUT 413 \(size_exceeded\)/,
    );
  });

  it('packages, rolls back and cleans up reports through a noncanonical directory spelling', async (t) => {
    const tmp = makeTempDir('leaf-cas-alias-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const issueId = 'I1';
    const hostDir = path.join(tmp, 'deliverables', issueId) + path.sep + '.';
    const report = path.join(hostDir, 'report.md');
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    const store = { cas, excluded: [] };
    const turn = { turnId: 'turn', actorId: 'worker', nodeId: 'node' };
    const receipt = (manifest: string, output: object) => ({
      ...turn,
      outputSha256: cas.putSync(JSON.stringify({
        ...turn, schemaVersion: 1, inputBlobRefs: [manifest], ...output,
      })).sha256,
    });
    const manifest = cas.putSync(JSON.stringify({ deliverables: { issueId, files: [] } })).sha256;
    const file = { path: 'report.md', sha256: cas.putSync('ok').sha256, sizeBytes: 2 };
    await applyDeliverables(store, { issueId, hostDir, manifest }, receipt(manifest, { deliverables: [file] }));
    const packaged = await packageWorkspaceAsync(store, hostDir, undefined, 'deliverables');
    assert.ok(packaged);
    assert.equal(packaged.binding.root, fs.realpathSync.native(hostDir));
    assert.deepEqual(packaged.files.map(entry => entry.path), [file.path]);

    const base = cas.putSync(JSON.stringify({ deliverables: { issueId, files: packaged.files } })).sha256;
    const binding = { issueId, hostDir, manifest: base };
    const deletion = receipt(base, { deletedDeliverables: [{ path: file.path, baseSha256: file.sha256 }] });
    const { undo } = await (await prepareDeliverablesApply(store, binding, deletion)).commit();
    assert.ok(undo);
    assert.equal(fs.existsSync(report), false);
    await rollbackHostUndo(undo, binding, () => {});
    assert.equal(fs.readFileSync(report, 'utf8'), 'ok');
    await applyDeliverables(store, binding, deletion);
    assert.deepEqual(fs.readdirSync(hostDir), []);
  });

  it('rejects redirected deliverables directories, including ancestors and missing leaves', async (t) => {
    const tmp = makeTempDir('leaf-cas-redirect-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const store = { cas: new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') }), excluded: [] };
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(outside, 'existing'), { recursive: true });
    const link = path.join(tmp, 'redirect');
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    for (const dir of [link, path.join(link, 'existing'), path.join(link, 'absent'), link + path.sep + '..']) {
      await assert.rejects(
        packageWorkspaceAsync(store, dir, undefined, 'deliverables'),
        /remote_cas_deliverables_dir_unsafe/,
      );
    }
  });

  it('aligns isExcludedBuildArtifactPath and isSafeWorkspaceRelPath with all WORKSPACE_GENERATED_DIRS while respecting Git-tracked files', async (t) => {
    for (const dirName of WORKSPACE_GENERATED_DIRS) {
      assert.equal(
        isExcludedBuildArtifactPath(`${dirName}/nested/file.bin`),
        true,
        `expected ${dirName}/ to be excluded`,
      );
      assert.equal(
        isExcludedBuildArtifactPath(`packages/app/${dirName.toUpperCase()}/out.js`),
        true,
        `expected nested ${dirName}/ to be excluded case-insensitively`,
      );
      assert.equal(
        isExcludedBuildArtifactPath(`src/${dirName}.ts`),
        false,
        `file named ${dirName}.ts must not be excluded`,
      );
    }

    const tmp = makeTempDir('leaf-cas-safe-relpath-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const root = path.join(tmp, 'ws');
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    const store: WorkspaceStore = { cas, excluded: [] };
    fs.mkdirSync(root, { recursive: true });
    const manifestBlob = await cas.put(Buffer.from(JSON.stringify({ schemaVersion: 1, files: [] })));
    const payload = Buffer.from('export const x = 1;\n');
    const payloadBlob = await cas.put(payload);
    const st = fs.lstatSync(root, { bigint: true });

    // Non-Git mode rejects parent generated directories (isSafeWorkspaceRelPath passes directory=true for parent segments)
    for (const badPath of ['dist/bundle.js', '.venv/bin/python', 'coverage/lcov.info', 'vendor/pkg/a.go']) {
      const out = await cas.put(Buffer.from(JSON.stringify({
        schemaVersion: 1,
        turnId: `t-${badPath}`,
        actorId: 'a-1',
        nodeId: 'n-1',
        inputBlobRefs: [manifestBlob.sha256],
        artifacts: [{ path: badPath, action: 'added', sha256: payloadBlob.sha256, sizeBytes: payload.length }],
      })));
      await assert.rejects(
        () => prepareWorkspaceApply(
          store,
          { root, identity: `${st.dev}/${st.ino}`, manifest: manifestBlob.sha256 },
          { turnId: `t-${badPath}`, actorId: 'a-1', nodeId: 'n-1', outputSha256: out.sha256 },
        ),
        /remote_cas_invalid_path/,
        `non-Git apply must reject ${badPath}`,
      );
    }

    // Git-sync mode preserves writeback of legitimately Git-tracked files inside vendor/ or build/
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'vendor', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'vendor', 'pkg', 'mod.go'), 'package pkg\n');
    await execGitAsync(['init'], { cwd: repo });
    await execGitAsync(['config', 'user.name', 'Test'], { cwd: repo });
    await execGitAsync(['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execGitAsync(['add', 'vendor/pkg/mod.go'], { cwd: repo });
    await execGitAsync(['commit', '-m', 'track vendor'], { cwd: repo });

    const packaged = await packageGitWorkspace(store, repo);
    assert.ok(packaged);
    const gitManifest = await cas.put(Buffer.from(JSON.stringify({ schemaVersion: 1, gitSync: packaged.gitSync })));
    const before = await captureGitWorkspaceBefore(repo, t.signal);
    const updatedGo = Buffer.from('package pkg\nfunc Ok() bool { return true }\n');
    fs.writeFileSync(path.join(repo, 'vendor', 'pkg', 'mod.go'), updatedGo);
    const collected = await collectGitWorkspaceChanges(repo, before, cas, t.signal, true);
    assert.deepEqual(collected.artifacts.map((a) => [a.path, a.action]), [['vendor/pkg/mod.go', 'modified']]);

    // Revert host file and apply the collected Git-sync artifact back to host
    await execGitAsync(['checkout', '--', 'vendor/pkg/mod.go'], { cwd: repo });
    const applyOut = await cas.put(Buffer.from(JSON.stringify({
      schemaVersion: 1,
      turnId: 't-git-vendor',
      actorId: 'a-1',
      nodeId: 'n-1',
      inputBlobRefs: [gitManifest.sha256],
      artifacts: collected.artifacts,
    })));
    const plan = await prepareWorkspaceApply(
      store,
      { ...packaged.binding, manifest: gitManifest.sha256, gitSync: packaged.gitSync },
      { turnId: 't-git-vendor', actorId: 'a-1', nodeId: 'n-1', outputSha256: applyOut.sha256 },
    );
    await plan.commit();
    assert.equal(fs.readFileSync(path.join(repo, 'vendor', 'pkg', 'mod.go'), 'utf8'), updatedGo.toString('utf8'));
  });

  it('packageGitWorkspace skips >2,048 untracked files inside generated dirs (dist/, .venv/, build/) just like packageWorkspaceAsync', async (t) => {
    const tmp = makeTempDir('leaf-cas-many-dist-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const repo = path.join(tmp, 'repo');
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    const store: WorkspaceStore = { cas, excluded: [] };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    await execGitAsync(['init'], { cwd: repo });
    await execGitAsync(['config', 'user.name', 'Test'], { cwd: repo });
    await execGitAsync(['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execGitAsync(['add', 'README.md'], { cwd: repo });
    await execGitAsync(['commit', '-m', 'init'], { cwd: repo });

    // Create 2,050 tiny unignored files in dist/ (exceeds GIT_SYNC_MAX_UNTRACKED_FILES=2048) plus 1 real source file.
    for (let i = 0; i < 2_050; i += 1) {
      fs.writeFileSync(path.join(repo, 'dist', `chunk-${i}.js`), 'ok\n');
    }
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const ok = true;\n');

    const gitPackaged = await packageGitWorkspace(store, repo);
    assert.ok(gitPackaged);
    assert.deepEqual((gitPackaged.gitSync.untrackedFiles ?? []).map((f) => f.path), ['src/index.ts']);

    const nonGitPackaged = await packageWorkspaceAsync(store, repo);
    assert.ok(nonGitPackaged);
    assert.deepEqual(nonGitPackaged.files.map((f) => f.path), ['README.md', 'src/index.ts']);
  });

  it('collectGitWorkspaceChanges skips untracked .venv and custom symlinks without losing edits', { skip: process.platform === 'win32' }, async (t) => {
    const tmp = makeTempDir('leaf-cas-venv-symlink-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const repo = path.join(tmp, 'repo');
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 1;\n');
    await execGitAsync(['init'], { cwd: repo });
    await execGitAsync(['config', 'user.name', 'Test'], { cwd: repo });
    await execGitAsync(['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execGitAsync(['add', '.'], { cwd: repo });
    await execGitAsync(['commit', '-m', 'init'], { cwd: repo });

    const before = await captureGitWorkspaceBefore(repo, t.signal);
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 2;\n');

    // Create an untracked .venv with a symlink pointing outside the workspace (classic python3 -m venv .venv).
    const externalBin = path.join(tmp, 'fake-python');
    fs.writeFileSync(externalBin, '#!/bin/sh\n');
    fs.mkdirSync(path.join(repo, '.venv', 'bin'), { recursive: true });
    fs.symlinkSync(externalBin, path.join(repo, '.venv', 'bin', 'python'));

    // Also create an untracked symlink outside the 26 ignored generated dirs.
    fs.mkdirSync(path.join(repo, 'custom_env', 'bin'), { recursive: true });
    fs.symlinkSync(externalBin, path.join(repo, 'custom_env', 'bin', 'tool'));

    const seenSymlinks: WorkspaceSymlinkInfo[] = [];
    const collected = await collectGitWorkspaceChanges(repo, before, cas, t.signal, true, {
      onSymlink: (info) => seenSymlinks.push(info),
    });

    assert.deepEqual(collected.artifacts.map((a) => [a.path, a.action]), [['src/app.ts', 'modified']]);
    assert.equal(seenSymlinks.some((s) => s.path === 'custom_env/bin/tool'), true);
    assert.equal(seenSymlinks.some((s) => s.path.startsWith('.venv/')), false, '.venv/ must be ignored before symlink inspection');
  });

  it('collectGitWorkspaceChanges preserves committed Git work when untracked files exceed 32 MiB (both dist/ and non-ignored dirs)', async (t) => {
    const tmp = makeTempDir('leaf-cas-commit-preserve-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const repo = path.join(tmp, 'repo');
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 1;\n');
    await execGitAsync(['init'], { cwd: repo });
    await execGitAsync(['config', 'user.name', 'Test'], { cwd: repo });
    await execGitAsync(['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execGitAsync(['add', '.'], { cwd: repo });
    await execGitAsync(['commit', '-m', 'init'], { cwd: repo });

    const before = await captureGitWorkspaceBefore(repo, t.signal);

    // Commit valid code change
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 2;\n');
    await execGitAsync(['add', 'src/app.ts'], { cwd: repo });
    await execGitAsync(['commit', '-m', 'update app'], { cwd: repo });
    const expectedHead = (await execGitAsync(['rev-parse', 'HEAD'], { cwd: repo })).trim().toLowerCase();

    // Case 1: 36 MiB inside unignored dist/ is silently excluded with zero warning
    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    for (let i = 0; i < 4; i += 1) {
      const f = path.join(repo, 'dist', `bundle-${i}.js.map`);
      fs.writeFileSync(f, '');
      fs.truncateSync(f, 9 * 1024 * 1024);
    }
    const resDistOnly = await collectGitWorkspaceChanges(repo, before, cas, t.signal, true);
    assert.equal(resDistOnly.headCommit, expectedHead);
    assert.deepEqual(resDistOnly.artifacts.map((a) => [a.path, a.action]), [['src/app.ts', 'modified']]);
    assert.equal(resDistOnly.warning, undefined);

    // Case 2: 36 MiB inside a NON-ignored directory must STILL preserve headCommit + committed src/app.ts with warning
    fs.mkdirSync(path.join(repo, 'tmp_dumps'), { recursive: true });
    const hugeSingle = path.join(repo, 'tmp_dumps', 'core-36m.bin');
    fs.writeFileSync(hugeSingle, '');
    fs.truncateSync(hugeSingle, 36 * 1024 * 1024);
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'small untracked note\n');

    const resWithOversized = await collectGitWorkspaceChanges(repo, before, cas, t.signal, true);
    assert.equal(resWithOversized.headCommit, expectedHead);
    assert.deepEqual(
      resWithOversized.artifacts.map((a) => [a.path, a.action]),
      [['notes.txt', 'added'], ['src/app.ts', 'modified']],
    );
    assert.ok(resWithOversized.omittedUntracked?.some((entry) => entry.path === 'tmp_dumps/core-36m.bin'));
    assert.match(resWithOversized.warning ?? '', /remote_cas_untracked_truncated/);
    assert.match(resWithOversized.warning ?? '', /committed Git changes preserved/);
  });

  it('keeps the event loop responsive during multi-file uploadWorkspaceChanges and collectGitWorkspaceChanges', async (t) => {
    const tmp = makeTempDir('leaf-cas-nonblocking-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const repo = path.join(tmp, 'repo');
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    fs.mkdirSync(path.join(repo, 'files'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
    await execGitAsync(['init'], { cwd: repo });
    await execGitAsync(['config', 'user.name', 'Test'], { cwd: repo });
    await execGitAsync(['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execGitAsync(['add', '.'], { cwd: repo });
    await execGitAsync(['commit', '-m', 'init'], { cwd: repo });

    const beforeSnap = snapshotWorkspace(repo);
    const beforeGit = await captureGitWorkspaceBefore(repo, t.signal);

    // 100 files x 200 KiB = ~20 MiB of compressible/semi-random data
    const chunk = Buffer.alloc(200 * 1024);
    for (let i = 0; i < 100; i += 1) {
      chunk.writeUInt32LE(i, 0);
      chunk.writeUInt32LE(i * 2654435761 >>> 0, chunk.length - 4);
      fs.writeFileSync(path.join(repo, 'files', `f-${String(i).padStart(3, '0')}.bin`), chunk);
    }

    const measureWithTimerTicks = async <T>(fn: () => Promise<T>): Promise<{ result: T; ticks: number; maxGapMs: number }> => {
      let ticks = 0;
      let maxGapMs = 0;
      let lastTick = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        ticks += 1;
        maxGapMs = Math.max(maxGapMs, now - lastTick);
        lastTick = now;
      }, 5);
      try {
        const result = await fn();
        return { result, ticks, maxGapMs };
      } finally {
        clearInterval(timer);
      }
    };

    const nonGit = await measureWithTimerTicks(() => uploadWorkspaceChanges(repo, beforeSnap, cas, t.signal, true));
    assert.equal(nonGit.result.length, 100);
    assert.ok(nonGit.ticks > 0, `expected event-loop timer ticks during uploadWorkspaceChanges (got ${nonGit.ticks})`);

    const cas2 = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas2') });
    const gitRes = await measureWithTimerTicks(() => collectGitWorkspaceChanges(repo, beforeGit, cas2, t.signal, true));
    assert.equal(gitRes.result.artifacts.length, 100);
    assert.ok(gitRes.ticks > 0, `expected event-loop timer ticks during collectGitWorkspaceChanges (got ${gitRes.ticks})`);
  });

  it('rejects shared temp roots and filesystem roots before scanning while allowing dedicated temp subdirectories', async (t) => {
    const outerTmp = makeTempDir('leaf-cas-temproot-guard-');
    const cas = new LocalCasBlobStore({ rootDir: path.join(outerTmp, 'cas') });
    const store: WorkspaceStore = { cas, excluded: [] };

    // Simulate a shared temp root containing an unreadable 0000/0700 foreign subdirectory plus a valid dedicated task dir.
    const fakeSharedTmp = path.join(outerTmp, 'shared-tmp');
    const foreignRestrictedDir = path.join(fakeSharedTmp, 'foreign-daemon-0700');
    const dedicatedSubdir = path.join(fakeSharedTmp, 'my-task-dir');
    fs.mkdirSync(foreignRestrictedDir, { recursive: true });
    fs.mkdirSync(dedicatedSubdir, { recursive: true });
    fs.writeFileSync(path.join(dedicatedSubdir, 'hello.txt'), 'world\n');
    if (process.platform !== 'win32') {
      fs.chmodSync(foreignRestrictedDir, 0o000);
    }

    const prevTmpdir = process.env.TMPDIR;
    const prevTmp = process.env.TMP;
    const prevTemp = process.env.TEMP;
    t.after(() => {
      if (process.platform !== 'win32') {
        try { fs.chmodSync(foreignRestrictedDir, 0o700); } catch { /* ignore */ }
      }
      if (prevTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmpdir;
      if (prevTmp === undefined) delete process.env.TMP; else process.env.TMP = prevTmp;
      if (prevTemp === undefined) delete process.env.TEMP; else process.env.TEMP = prevTemp;
      fs.rmSync(outerTmp, { recursive: true, force: true });
    });

    // Reject well-known bare temp roots, shared system roots, and filesystem roots without scanning.
    for (const unsafe of ['/tmp', '/private/tmp', '/var/tmp', '/var', '/private/var', '/etc', '/var/lib/leaf', '/', 'C:\\']) {
      await assert.rejects(
        () => packageWorkspaceAsync(store, unsafe),
        /remote_cas_unsafe_root:.*dedicated subdirectory/i,
        `packageWorkspaceAsync must reject ${unsafe}`,
      );
      await assert.rejects(
        () => packageGitWorkspace(store, unsafe),
        /remote_cas_unsafe_root:.*dedicated subdirectory/i,
        `packageGitWorkspace must reject ${unsafe}`,
      );
    }

    // Point os.tmpdir() at fakeSharedTmp (which has an unreadable subdir) and verify fast rejection without EACCES.
    process.env.TMPDIR = fakeSharedTmp;
    process.env.TMP = fakeSharedTmp;
    process.env.TEMP = fakeSharedTmp;
    const realFakeSharedTmp = fs.realpathSync(fakeSharedTmp);
    await assert.rejects(
      () => packageWorkspaceAsync(store, realFakeSharedTmp),
      /remote_cas_unsafe_root:.*shared system temp root/i,
    );
    await assert.rejects(
      () => packageGitWorkspace(store, realFakeSharedTmp),
      /remote_cas_unsafe_root:.*shared system temp root/i,
    );

    if (process.platform !== 'win32') {
      const linkToSharedTmp = path.join(outerTmp, 'link-to-shared-tmp');
      fs.symlinkSync(realFakeSharedTmp, linkToSharedTmp);
      await assert.rejects(
        () => packageWorkspaceAsync(store, linkToSharedTmp),
        /remote_cas_unsafe_root:.*shared system temp root/i,
      );
    }

    // A dedicated subdirectory underneath the shared temp root must package cleanly and ignore sibling restricted dirs.
    const packaged = await packageWorkspaceAsync(store, dedicatedSubdir);
    assert.ok(packaged);
    assert.deepEqual(packaged.files.map((f) => f.path), ['hello.txt']);
    assert.equal(packaged.skippedUnreadable.count, 0);
  });

  it('packageWorkspaceAsync gracefully skips unreadable nested subdirs/files on EACCES/EPERM with structured counts while failing closed on unreadable root', async (t) => {
    const outerTmp = makeTempDir('leaf-cas-eacces-walk-');
    const cas = new LocalCasBlobStore({ rootDir: path.join(outerTmp, 'cas') });
    const store: WorkspaceStore = { cas, excluded: [] };
    const workDir = path.join(outerTmp, 'project');
    const readableSub = path.join(workDir, 'src');
    const foreignDir = path.join(workDir, 'foreign-0700');
    const nestedLockedDir = path.join(workDir, 'nested', 'locked-dir');
    const lockedFile = path.join(workDir, 'locked-file.txt');
    const unreadableRoot = path.join(outerTmp, 'unreadable-root');

    fs.mkdirSync(readableSub, { recursive: true });
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.mkdirSync(nestedLockedDir, { recursive: true });
    fs.mkdirSync(unreadableRoot, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'readme.md'), '# ok\n');
    fs.writeFileSync(path.join(readableSub, 'app.ts'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(foreignDir, 'private.txt'), 'hidden\n');
    fs.writeFileSync(path.join(nestedLockedDir, 'secret.txt'), 'hidden\n');
    fs.writeFileSync(lockedFile, 'cannot-read\n');

    t.after(() => {
      if (process.platform !== 'win32') {
        for (const p of [foreignDir, nestedLockedDir, lockedFile, unreadableRoot]) {
          try { fs.chmodSync(p, p === lockedFile ? 0o600 : 0o700); } catch { /* ignore */ }
        }
      }
      fs.rmSync(outerTmp, { recursive: true, force: true });
    });

    // 1. Real OS chmod 000 fixture (non-root POSIX).
    if (process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
      fs.chmodSync(foreignDir, 0o000);
      fs.chmodSync(nestedLockedDir, 0o000);
      fs.chmodSync(lockedFile, 0o000);
      fs.chmodSync(unreadableRoot, 0o000);

      const warnings: Array<[number, number]> = [];
      const observedUnreadable: Array<{ path: string; code: string }> = [];
      const packaged = await packageWorkspaceAsync(
        store,
        workDir,
        (files, bytes) => warnings.push([files, bytes]),
        'workspace',
        { onUnreadableEntry: (entry) => observedUnreadable.push(entry) },
      );
      assert.ok(packaged);
      assert.deepEqual(packaged.files.map((f) => f.path), ['readme.md', 'src/app.ts']);
      assert.equal(packaged.skippedUnreadable.count, 3);
      assert.deepEqual(
        packaged.skippedUnreadable.entries.map((e) => e.path).sort(),
        ['foreign-0700', 'locked-file.txt', 'nested/locked-dir'],
      );
      assert.ok(packaged.skippedUnreadable.entries.every((e) => e.code === 'EACCES'));
      assert.equal(observedUnreadable.length, 3);
      assert.equal(warnings.length, 1);
      assert.equal(packaged.workspaceTruncation.truncated, true);
      assert.equal(packaged.workspaceTruncation.reason, 'permission_denied');
      assert.equal(packaged.workspaceTruncation.omittedFiles, 3);

      // Sync snapshotWorkspace must also skip unreadable nested subdirectories gracefully.
      const snap = snapshotWorkspace(workDir);
      assert.ok(snap.files.has('readme.md'));
      assert.ok(snap.files.has('src/app.ts'));
      assert.ok(snap.skipped.has('foreign-0700'));
      assert.ok(snap.skipped.has('nested/locked-dir'));

      // Top-level workDir itself unreadable must fail closed with EACCES.
      await assert.rejects(
        () => packageWorkspaceAsync(store, unreadableRoot),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EACCES',
      );

      // Restore modes before simulated test below.
      fs.chmodSync(foreignDir, 0o700);
      fs.chmodSync(nestedLockedDir, 0o700);
      fs.chmodSync(lockedFile, 0o600);
      fs.chmodSync(unreadableRoot, 0o700);
    }

    // 2. Simulated EACCES / EPERM fixture (exercises cross-platform / root-container paths deterministically).
    const origOpendir = fsp.opendir;
    const origLstat = fsp.lstat;
    const realForeignDir = fs.realpathSync(foreignDir);
    const realLockedFile = fs.realpathSync(lockedFile);
    const realUnreadableRoot = fs.realpathSync(unreadableRoot);
    try {
      fsp.opendir = (async (target: fs.PathLike, options?: fs.OpenDirOptions) => {
        const targetStr = String(target);
        if (targetStr === realForeignDir) {
          throw Object.assign(new Error(`EPERM: operation not permitted, scandir '${targetStr}'`), { code: 'EPERM' });
        }
        if (targetStr === realUnreadableRoot) {
          throw Object.assign(new Error(`EACCES: permission denied, scandir '${targetStr}'`), { code: 'EACCES' });
        }
        return origOpendir.call(fsp, target, options);
      }) as typeof fsp.opendir;

      fsp.lstat = (async (target: fs.PathLike, options?: fs.StatOptions) => {
        const targetStr = String(target);
        if (targetStr === realLockedFile) {
          throw Object.assign(new Error(`EACCES: permission denied, lstat '${targetStr}'`), { code: 'EACCES' });
        }
        return origLstat.call(fsp, target, options);
      }) as typeof fsp.lstat;

      const simPkg = await packageWorkspaceAsync(store, workDir);
      assert.ok(simPkg);
      assert.ok(simPkg.files.some((f) => f.path === 'readme.md'));
      assert.ok(simPkg.files.some((f) => f.path === 'src/app.ts'));
      assert.equal(simPkg.skippedUnreadable.count, 2);
      assert.deepEqual(
        simPkg.skippedUnreadable.entries.map((e) => `${e.path}:${e.code}`).sort(),
        ['foreign-0700:EPERM', 'locked-file.txt:EACCES'],
      );
      assert.equal(simPkg.workspaceTruncation.truncated, true);
      assert.equal(simPkg.workspaceTruncation.reason, 'permission_denied');

      // Simulated EACCES on top-level workDir itself must fail closed.
      await assert.rejects(
        () => packageWorkspaceAsync(store, unreadableRoot),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EACCES',
      );
    } finally {
      fsp.opendir = origOpendir;
      fsp.lstat = origLstat;
    }
  });
});
