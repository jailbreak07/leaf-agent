import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  GIT_SYNC_BUNDLE_CHUNK_BYTES,
  GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES,
  LocalCasBlobStore,
  applyWorkspaceAsync,
  captureGitWorkspaceBefore,
  collectGitWorkspaceChanges,
  computeSha256,
  extractInputManifestBlobRefs,
  hydrateGitSyncWorkspace,
  packageGitWorkspace,
  parseGitSyncManifest,
  prepareWorkspaceApply,
  readManifestRefs,
  type WorkspaceBinding,
} from '../../node/src/index.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

function makeTempRepo(): { repoDir: string; casDir: string; cas: LocalCasBlobStore; commit1: string; cleanup: () => void } {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-repo-'));
  const casDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-cas-'));
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.email', 'test@leaf.local']);
  git(repoDir, ['config', 'user.name', 'Leaf Test']);
  fs.writeFileSync(path.join(repoDir, 'script.sh'), '#!/bin/sh\necho v1\n', { mode: 0o644 });
  fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 1;\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  const commit1 = git(repoDir, ['rev-parse', 'HEAD']);
  const cas = new LocalCasBlobStore({ rootDir: casDir });
  return {
    repoDir,
    casDir,
    cas,
    commit1,
    cleanup: () => {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(casDir, { recursive: true, force: true });
    },
  };
}

describe('Gateway packageGitWorkspace & prepareWorkspaceApply regressions', () => {
  it('P1-2: detects concurrent host chmod +x conflict in gitSync applyWorkspaceAsync via baseExecutable', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const { repoDir, cas, cleanup } = makeTempRepo();
    try {
      const store = { cas, excluded: [] };
      const packaged = await packageGitWorkspace(store, repoDir);
      assert.ok(packaged);
      const manifestBuf = Buffer.from(JSON.stringify({ prompt: 'edit', gitSync: packaged.gitSync }));
      const manifestSha = cas.putSync(manifestBuf).sha256;
      const binding: WorkspaceBinding = {
        ...packaged.binding,
        manifest: manifestSha,
        gitSync: { baseCommit: packaged.gitSync.baseCommit },
      };

      const origBytes = fs.readFileSync(path.join(repoDir, 'script.sh'));
      const newBytes = Buffer.from('#!/bin/sh\necho v2\n', 'utf8');
      const newSha = cas.putSync(newBytes).sha256;

      // Simulate concurrent host `chmod +x script.sh` while remote edited content with baseExecutable=false.
      fs.chmodSync(path.join(repoDir, 'script.sh'), 0o755);

      const outputDoc = {
        schemaVersion: 1,
        turnId: 't-chmod',
        actorId: 'a-1',
        nodeId: 'n-1',
        inputBlobRefs: [manifestSha],
        artifacts: [
          {
            path: 'script.sh',
            action: 'modified',
            baseSha256: computeSha256(origBytes),
            baseExecutable: false,
            sha256: newSha,
            sizeBytes: newBytes.byteLength,
            executable: false,
          },
        ],
      };
      const outSha = cas.putSync(Buffer.from(JSON.stringify(outputDoc))).sha256;

      await assert.rejects(
        () =>
          applyWorkspaceAsync(store, binding, {
            turnId: 't-chmod',
            actorId: 'a-1',
            nodeId: 'n-1',
            outcome: 'ok',
            outputSha256: outSha,
            completedAt: Date.now(),
          }),
        /remote_cas_workspace_conflict:script\.sh/,
      );
      // Host executable bit and original bytes must remain untouched.
      assert.equal((fs.statSync(path.join(repoDir, 'script.sh')).mode & 0o111) !== 0, true);
      assert.deepEqual(fs.readFileSync(path.join(repoDir, 'script.sh')), origBytes);
    } finally {
      cleanup();
    }
  });

  it('rejects host HEAD advance (even via empty commit with identical tree) on the single production gitSync writeback path', async () => {
    const { repoDir, cas, cleanup } = makeTempRepo();
    try {
      const store = { cas, excluded: [] };
      const packaged = await packageGitWorkspace(store, repoDir);
      assert.ok(packaged);
      const manifestSha = cas.putSync(Buffer.from(JSON.stringify({ prompt: 'edit', gitSync: packaged.gitSync }))).sha256;
      const binding: WorkspaceBinding = {
        ...packaged.binding,
        manifest: manifestSha,
        gitSync: {
          baseCommit: packaged.gitSync.baseCommit,
          ...(packaged.gitSync.branch ? { branch: packaged.gitSync.branch } : {}),
        },
      };
      const origBytes = fs.readFileSync(path.join(repoDir, 'app.ts'));
      const newBytes = Buffer.from('export const x = 2;\n', 'utf8');
      const newSha = cas.putSync(newBytes).sha256;
      const outputSha256 = cas.putSync(Buffer.from(JSON.stringify({
        schemaVersion: 1,
        turnId: 't-head-drift',
        actorId: 'a-1',
        nodeId: 'n-1',
        inputBlobRefs: [manifestSha],
        artifacts: [{
          path: 'app.ts',
          action: 'modified',
          baseSha256: computeSha256(origBytes),
          sha256: newSha,
          sizeBytes: newBytes.byteLength,
        }],
      }))).sha256;
      const receipt = {
        turnId: 't-head-drift',
        actorId: 'a-1',
        nodeId: 'n-1',
        outcome: 'ok' as const,
        outputSha256,
        completedAt: Date.now(),
      };

      // Confirm production plan succeeds before HEAD drifts.
      const prePlan = await prepareWorkspaceApply(store, binding, receipt);
      assert.equal(prePlan.writesHost, true);

      // Advance host HEAD with an empty commit (zero file diffs).
      git(repoDir, ['commit', '--allow-empty', '-m', 'host advance']);
      await assert.rejects(
        () => applyWorkspaceAsync(store, binding, receipt),
        /remote_cas_workspace_conflict:HEAD/,
      );
      assert.deepEqual(fs.readFileSync(path.join(repoDir, 'app.ts')), origBytes);
    } finally {
      cleanup();
    }
  });

  it('P1-3: retries when HEAD drifts during packaging and fails closed after retry ceiling', async () => {
    const { repoDir, cas, commit1, cleanup } = makeTempRepo();
    try {
      const store = { cas, excluded: [] };
      let driftedCommit = '';
      let attempts = 0;

      // Drift once during attempt 1 -> attempt 2 must succeed pinned to the new commit.
      const res = await packageGitWorkspace(store, repoDir, {
        onBeforeHeadVerify: async (attempt) => {
          attempts = attempt;
          if (attempt === 1) {
            fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 2;\n');
            git(repoDir, ['add', 'app.ts']);
            git(repoDir, ['commit', '-m', 'concurrent commit']);
            driftedCommit = git(repoDir, ['rev-parse', 'HEAD']);
          }
        },
      });
      assert.ok(res);
      assert.equal(attempts, 2);
      assert.notEqual(driftedCommit, commit1);
      assert.equal(res.gitSync.baseCommit, driftedCommit);

      // Drift on EVERY attempt -> must fail closed with remote_cas_git_sync_head_drifted.
      let n = 0;
      await assert.rejects(
        () =>
          packageGitWorkspace(store, repoDir, {
            onBeforeHeadVerify: async () => {
              n += 1;
              fs.writeFileSync(path.join(repoDir, 'app.ts'), `export const x = ${n + 10};\n`);
              git(repoDir, ['add', 'app.ts']);
              git(repoDir, ['commit', '-m', `drift-${n}`]);
            },
          }),
        /remote_cas_git_sync_head_drifted/,
      );
    } finally {
      cleanup();
    }
  });

  it('P1-4: fails closed instead of silently dropping untracked files when file count or byte limit is exceeded', async () => {
    const { repoDir, cas, cleanup } = makeTempRepo();
    try {
      const store = { cas, excluded: [] };
      fs.writeFileSync(path.join(repoDir, 'u1.txt'), 'hello-1');
      fs.writeFileSync(path.join(repoDir, 'u2.txt'), 'hello-2');
      fs.writeFileSync(path.join(repoDir, 'u3.txt'), 'hello-3');

      await assert.rejects(
        () => packageGitWorkspace(store, repoDir, { maxUntrackedFiles: 2 }),
        /remote_cas_git_sync_too_many_untracked_files:3/,
      );

      await assert.rejects(
        () => packageGitWorkspace(store, repoDir, { maxUntrackedBytes: 10 }),
        /remote_cas_git_sync_untracked_too_large:/,
      );
    } finally {
      cleanup();
    }
  });

  it('P2-6: rejects oversized bundle via stat/stream cap before reading it into memory', async () => {
    const { repoDir, cas, cleanup } = makeTempRepo();
    try {
      const store = { cas, excluded: [] };
      await assert.rejects(
        () => packageGitWorkspace(store, repoDir, { maxBundleBytes: 64 }),
        /remote_cas_git_sync_bundle_too_large:/,
      );
      await assert.rejects(
        () => packageGitWorkspace(store, repoDir, { shallow: false, maxBundleBytes: 64 }),
        /remote_cas_git_sync_bundle_too_large:/,
      );
    } finally {
      cleanup();
    }
  });

  it('R52 P1: shallow base bundle avoids 32 MiB history blowup and hydrates + supports follow-up incremental sync', async () => {
    const { repoDir, cas, cleanup } = makeTempRepo();
    const remoteWs = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-remote-'));
    const turnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-turn-'));
    try {
      // Commit a large incompressible binary into history, then delete it in the next commit.
      fs.writeFileSync(path.join(repoDir, 'historical-heavy.bin'), randomBytes(256 * 1024));
      git(repoDir, ['add', 'historical-heavy.bin']);
      git(repoDir, ['commit', '-m', 'add heavy binary to history']);

      fs.rmSync(path.join(repoDir, 'historical-heavy.bin'));
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 2;\n');
      git(repoDir, ['add', '-A']);
      git(repoDir, ['commit', '-m', 'remove heavy binary']);
      const headCommit = git(repoDir, ['rev-parse', 'HEAD']);

      const store = { cas, excluded: [] };
      const tightCap = 64 * 1024;

      // Full-history bundle must blow past the cap because historical-heavy.bin is still in git history.
      await assert.rejects(
        () => packageGitWorkspace(store, repoDir, { shallow: false, maxBundleBytes: tightCap }),
        /remote_cas_git_sync_bundle_too_large:/,
      );

      // Default shallow base bundle packs only HEAD snapshot and stays well below the cap.
      const shallowPkg = await packageGitWorkspace(store, repoDir, { maxBundleBytes: tightCap });
      assert.ok(shallowPkg);
      assert.equal(shallowPkg.gitSync.shallow, true);
      assert.equal(shallowPkg.gitSync.incremental, undefined);
      assert.equal(shallowPkg.gitSync.baseCommit, headCommit);
      assert.ok(shallowPkg.gitSync.bundleSha256);
      const shallowSize = cas.getSync(shallowPkg.gitSync.bundleSha256)!.data.byteLength;
      assert.ok(shallowSize < 8 * 1024, `expected shallow bundle < 8 KiB, got ${shallowSize}`);

      // Hydrate the shallow bundle into a brand-new remote workspace.
      const controller = new AbortController();
      await hydrateGitSyncWorkspace({
        workspaceDir: remoteWs,
        turnDir,
        gitSync: shallowPkg.gitSync,
        blobBuffers: new Map(),
        blobStore: cas,
        signal: controller.signal,
      });
      assert.equal(git(remoteWs, ['rev-parse', 'HEAD']), headCommit);
      assert.equal(fs.readFileSync(path.join(remoteWs, 'app.ts'), 'utf8'), 'export const x = 2;\n');
      assert.equal(fs.existsSync(path.join(remoteWs, 'historical-heavy.bin')), false);

      // Follow-up commit on host must sync incrementally on top of the shallow remote workspace.
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 3;\n');
      git(repoDir, ['add', 'app.ts']);
      git(repoDir, ['commit', '-m', 'follow-up incremental commit']);
      const nextCommit = git(repoDir, ['rev-parse', 'HEAD']);

      const incPkg = await packageGitWorkspace(store, repoDir, {
        lastSyncedCommit: headCommit,
        maxBundleBytes: tightCap,
      });
      assert.ok(incPkg);
      assert.equal(incPkg.gitSync.incremental, true);
      assert.equal(incPkg.gitSync.shallow, undefined);
      assert.equal(incPkg.gitSync.parentCommit, headCommit);
      assert.equal(incPkg.gitSync.baseCommit, nextCommit);
      assert.ok(incPkg.gitSync.bundleSha256);

      await hydrateGitSyncWorkspace({
        workspaceDir: remoteWs,
        turnDir,
        gitSync: incPkg.gitSync,
        blobBuffers: new Map(),
        blobStore: cas,
        signal: controller.signal,
      });
      assert.equal(git(remoteWs, ['rev-parse', 'HEAD']), nextCommit);
      assert.equal(fs.readFileSync(path.join(remoteWs, 'app.ts'), 'utf8'), 'export const x = 3;\n');
    } finally {
      fs.rmSync(remoteWs, { recursive: true, force: true });
      fs.rmSync(turnDir, { recursive: true, force: true });
      cleanup();
    }
  });

  it('R52 P1: shares per-repo base bundle cache across worktrees, coalesces concurrent workers, and recovers from CAS eviction', async () => {
    const { repoDir, casDir, cas, commit1, cleanup } = makeTempRepo();
    const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-wt-'));
    const wt1 = path.join(wtRoot, 'worker-1');
    const wt2 = path.join(wtRoot, 'worker-2');
    try {
      git(repoDir, ['worktree', 'add', '-b', 'leaf/worker-1/head', wt1, commit1]);
      git(repoDir, ['worktree', 'add', '-b', 'leaf/worker-2/head', wt2, commit1]);

      const store = { cas, excluded: [] };
      const createdModes: string[] = [];
      const onBundleCreate = (mode: 'shallow' | 'full' | 'incremental') => createdModes.push(mode);

      // Worker 1 cold-start builds the shallow base bundle once.
      const pkg1 = await packageGitWorkspace(store, wt1, { onBundleCreate });
      assert.ok(pkg1?.gitSync.bundleSha256);
      assert.deepEqual(createdModes, ['shallow']);

      // Worker 2 in a separate worktree of the same repo at the same commit reuses the cached bundle.
      const pkg2 = await packageGitWorkspace(store, wt2, { onBundleCreate });
      assert.ok(pkg2?.gitSync.bundleSha256);
      assert.equal(pkg2.gitSync.bundleSha256, pkg1.gitSync.bundleSha256);
      assert.equal(pkg2.gitSync.shallow, true);
      assert.deepEqual(createdModes, ['shallow']);

      // Main repo directory at the same commit also hits the shared repo cache.
      const pkgMain = await packageGitWorkspace(store, repoDir, { onBundleCreate });
      assert.ok(pkgMain?.gitSync.bundleSha256);
      assert.equal(pkgMain.gitSync.bundleSha256, pkg1.gitSync.bundleSha256);
      assert.deepEqual(createdModes, ['shallow']);

      // Concurrent cold-start workers on a new commit coalesce into a single bundle build.
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 99;\n');
      git(repoDir, ['add', 'app.ts']);
      git(repoDir, ['commit', '-m', 'advance main']);
      const commit2 = git(repoDir, ['rev-parse', 'HEAD']);
      git(wt1, ['checkout', '--detach', commit2]);
      git(wt2, ['checkout', '--detach', commit2]);

      const [conc1, conc2] = await Promise.all([
        packageGitWorkspace(store, wt1, { onBundleCreate }),
        packageGitWorkspace(store, wt2, { onBundleCreate }),
      ]);
      assert.ok(conc1?.gitSync.bundleSha256);
      assert.equal(conc2?.gitSync.bundleSha256, conc1.gitSync.bundleSha256);
      assert.deepEqual(createdModes, ['shallow', 'shallow']);

      // Simulate CAS eviction of the cached bundle blob -> next call detects missing blob and rebuilds cleanly.
      const sha = conc1.gitSync.bundleSha256;
      const blobPath = cas.getLocalPath(sha);
      assert.ok(blobPath && fs.existsSync(blobPath), `expected CAS blob path for ${sha}`);
      fs.rmSync(blobPath);

      const rebuilt = await packageGitWorkspace(store, wt1, { onBundleCreate });
      assert.ok(rebuilt?.gitSync.bundleSha256);
      assert.equal(rebuilt.gitSync.bundleSha256, sha);
      assert.deepEqual(createdModes, ['shallow', 'shallow', 'shallow']);
    } finally {
      fs.rmSync(wtRoot, { recursive: true, force: true });
      cleanup();
    }
  });

  it('R73 P1: falls back cleanly when --no-ff merge pulls in pre-shallow-baseline ancestor and keeps post-baseline merges incremental', async () => {
    const { repoDir, cas, commit1: c0, cleanup } = makeTempRepo();
    const remoteWs = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-noff-remote-'));
    const turnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-noff-turn-'));
    try {
      // C0 already exists in repoDir. Add .gitignore to C0's descendant and fork sibling branch from C0.
      git(repoDir, ['checkout', '-b', 'feat-from-c0', c0]);
      fs.writeFileSync(path.join(repoDir, 'sibling.ts'), 'export const sibling = "from-c0";\n');
      git(repoDir, ['add', 'sibling.ts']);
      git(repoDir, ['commit', '-m', 'B1 from C0']);

      // Advance main to C1 (diverged from C0).
      git(repoDir, ['checkout', '-']);
      fs.writeFileSync(path.join(repoDir, '.gitignore'), '.build/\n');
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 2;\n');
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'C1 on main']);
      const c1 = git(repoDir, ['rev-parse', 'HEAD']);

      const store = { cas, excluded: [] };
      const controller = new AbortController();

      // Round 1: default shallow baseline at C1 (remote lacks C0).
      const round1Modes: string[] = [];
      const pkg1 = await packageGitWorkspace(store, repoDir, {
        onBundleCreate: (mode) => round1Modes.push(mode),
      });
      assert.ok(pkg1);
      assert.equal(pkg1.gitSync.shallow, true);
      assert.equal(pkg1.gitSync.incremental, undefined);
      assert.equal(pkg1.gitSync.baseCommit, c1);
      assert.deepEqual(round1Modes, ['shallow']);

      await hydrateGitSyncWorkspace({
        workspaceDir: remoteWs,
        turnDir,
        gitSync: pkg1.gitSync,
        blobBuffers: new Map(),
        blobStore: cas,
        signal: controller.signal,
      });
      assert.equal(git(remoteWs, ['rev-parse', 'HEAD']), c1);

      // Place an ignored build cache on the remote workspace to verify fallback preserves it.
      fs.mkdirSync(path.join(remoteWs, '.build'), { recursive: true });
      fs.writeFileSync(path.join(remoteWs, '.build', 'cache.o'), 'keep-me');

      // Host performs git merge (--no-ff) of sibling branch forked from C0 -> two-parent merge commit C2.
      git(repoDir, ['merge', '--no-ff', '-m', 'C2 merge feat-from-c0', 'feat-from-c0']);
      const c2 = git(repoDir, ['rev-parse', 'HEAD']);
      const parentsC2 = git(repoDir, ['rev-list', '--parents', '-n', '1', c2]).split(' ');
      assert.equal(parentsC2.length, 3, 'C2 must be a real two-parent merge commit');

      // Round 2: package with lastSyncedCommit = C1. Must NOT emit a doomed incremental bundle
      // requiring missing prerequisite C0; must fall back to shallow base bundle and hydrate cleanly.
      const round2Modes: string[] = [];
      const pkg2 = await packageGitWorkspace(store, repoDir, {
        lastSyncedCommit: c1,
        onBundleCreate: (mode) => round2Modes.push(mode),
      });
      assert.ok(pkg2);
      assert.equal(pkg2.gitSync.baseCommit, c2);
      assert.equal(pkg2.gitSync.incremental, undefined);
      assert.equal(pkg2.gitSync.shallow, true);
      assert.deepEqual(round2Modes, ['shallow']);

      await hydrateGitSyncWorkspace({
        workspaceDir: remoteWs,
        turnDir,
        gitSync: pkg2.gitSync,
        blobBuffers: new Map(),
        blobStore: cas,
        signal: controller.signal,
      });
      assert.equal(git(remoteWs, ['rev-parse', 'HEAD']), c2);
      assert.equal(fs.readFileSync(path.join(remoteWs, 'sibling.ts'), 'utf8'), 'export const sibling = "from-c0";\n');
      assert.equal(fs.readFileSync(path.join(remoteWs, 'app.ts'), 'utf8'), 'export const x = 2;\n');
      assert.equal(fs.readFileSync(path.join(remoteWs, '.build', 'cache.o'), 'utf8'), 'keep-me');

      // Round 3: linear commit C3 on top of C2 -> resumes incremental sync cleanly.
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 3;\n');
      git(repoDir, ['add', 'app.ts']);
      git(repoDir, ['commit', '-m', 'C3 linear after merge']);
      const c3 = git(repoDir, ['rev-parse', 'HEAD']);

      const pkg3 = await packageGitWorkspace(store, repoDir, { lastSyncedCommit: c2 });
      assert.ok(pkg3);
      assert.equal(pkg3.gitSync.incremental, true);
      assert.equal(pkg3.gitSync.parentCommit, c2);
      assert.equal(pkg3.gitSync.baseCommit, c3);

      await hydrateGitSyncWorkspace({
        workspaceDir: remoteWs,
        turnDir,
        gitSync: pkg3.gitSync,
        blobBuffers: new Map(),
        blobStore: cas,
        signal: controller.signal,
      });
      assert.equal(git(remoteWs, ['rev-parse', 'HEAD']), c3);
      assert.equal(fs.readFileSync(path.join(remoteWs, 'app.ts'), 'utf8'), 'export const x = 3;\n');

      // Round 4: --no-ff merge of a branch forked AT C3 (not before lastSyncedCommit) -> stays incremental!
      git(repoDir, ['checkout', '-b', 'feat-from-c3', c3]);
      fs.writeFileSync(path.join(repoDir, 'post.ts'), 'export const post = true;\n');
      git(repoDir, ['add', 'post.ts']);
      git(repoDir, ['commit', '-m', 'B2 from C3']);

      git(repoDir, ['checkout', '-']);
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 4;\n');
      git(repoDir, ['add', 'app.ts']);
      git(repoDir, ['commit', '-m', 'C4 on main']);

      git(repoDir, ['merge', '--no-ff', '-m', 'C5 merge feat-from-c3', 'feat-from-c3']);
      const c5 = git(repoDir, ['rev-parse', 'HEAD']);

      const pkg4 = await packageGitWorkspace(store, repoDir, { lastSyncedCommit: c3 });
      assert.ok(pkg4);
      assert.equal(pkg4.gitSync.incremental, true);
      assert.equal(pkg4.gitSync.parentCommit, c3);
      assert.equal(pkg4.gitSync.baseCommit, c5);

      await hydrateGitSyncWorkspace({
        workspaceDir: remoteWs,
        turnDir,
        gitSync: pkg4.gitSync,
        blobBuffers: new Map(),
        blobStore: cas,
        signal: controller.signal,
      });
      assert.equal(git(remoteWs, ['rev-parse', 'HEAD']), c5);
      assert.equal(fs.readFileSync(path.join(remoteWs, 'post.ts'), 'utf8'), 'export const post = true;\n');
      assert.equal(fs.readFileSync(path.join(remoteWs, 'app.ts'), 'utf8'), 'export const x = 4;\n');
      assert.equal(fs.readFileSync(path.join(remoteWs, '.build', 'cache.o'), 'utf8'), 'keep-me');
    } finally {
      fs.rmSync(remoteWs, { recursive: true, force: true });
      fs.rmSync(turnDir, { recursive: true, force: true });
      cleanup();
    }
  });

  it('a clean autocrlf clone sends no patch, then sends just the edited line and restores CRLF', async t => {
    const { repoDir, cas, cleanup } = makeTempRepo();
    t.after(cleanup);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-autocrlf-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const host = path.join(dir, 'host');
    const remote = path.join(dir, 'remote');
    fs.mkdirSync(remote);
    // Nine MiB of LF text would produce >17 MiB of spurious -/+ lines.
    const block = ('x'.repeat(127) + '\n').repeat(8192);
    for (let i = 0; i < 9; ++i) fs.writeFileSync(path.join(repoDir, 'bulk-' + i), block);
    fs.writeFileSync(path.join(repoDir, 'edit.txt'), 'one\ntwo\nthree\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'multiline files']);
    git(dir, ['clone', '-q', '-c', 'core.autocrlf=true', repoDir, host]);
    assert.equal(git(host, ['status', '--porcelain']), '');
    const target = path.join(host, 'edit.txt');
    assert.equal(fs.readFileSync(target, 'utf8'), 'one\r\ntwo\r\nthree\r\n');
    // Invalidate the index stat cache even on filesystems without racy timestamps.
    for (let i = 0; i < 9; ++i) fs.utimesSync(path.join(host, 'bulk-' + i), 1, 1);
    const store = { cas, excluded: [] };
    const clean = await packageGitWorkspace(store, host);
    assert.ok(clean);
    assert.equal(clean.gitSync.patchSha256, undefined);
    assert.equal(clean.gitSync.untrackedFiles, undefined);

    fs.writeFileSync(target, 'one\r\nedited\r\nthree\r\n');
    const changed = await packageGitWorkspace(store, host);
    assert.ok(changed);
    const gitSync = parseGitSyncManifest(changed.gitSync);
    assert.ok(gitSync?.patchSha256);
    const patch = cas.getSync(gitSync.patchSha256)!.data.toString('utf8');
    assert.equal(patch.trim(), git(host, ['diff', '--no-ext-diff', '--binary', 'HEAD', '--', 'edit.txt']));
    assert.match(patch, /\n-two\n\+edited\n/);
    const signal = new AbortController().signal;
    await hydrateGitSyncWorkspace({
      workspaceDir: remote, turnDir: dir, gitSync, blobBuffers: new Map(), blobStore: cas, signal,
    });
    assert.deepEqual(fs.readFileSync(path.join(remote, 'edit.txt')), fs.readFileSync(target));
    const before = await captureGitWorkspaceBefore(remote, signal, gitSync.checkoutEol);
    assert.deepEqual([...before.dirtyStates.keys()], ['edit.txt']);
    for (const name of ['edit.txt', 'script.sh']) fs.appendFileSync(path.join(remote, name), 'remote\r\n');
    const { artifacts } = await collectGitWorkspaceChanges(remote, before, cas, signal, true);
    assert.deepEqual(artifacts.map(a => a.path), ['edit.txt', 'script.sh']);
    for (const a of artifacts) assert.equal(a.baseSha256, computeSha256(fs.readFileSync(path.join(host, a.path))));
    const manifest = cas.putSync(Buffer.from(JSON.stringify({ gitSync }))).sha256;
    const ids = { turnId: 't-autocrlf', actorId: 'a-1', nodeId: 'n-1' };
    const outputSha256 = cas.putSync(Buffer.from(JSON.stringify({
      schemaVersion: 1, ...ids, inputBlobRefs: [manifest], artifacts,
    }))).sha256;
    const staged = await prepareWorkspaceApply(store, { ...changed.binding, manifest, gitSync }, {
      ...ids, outputSha256, outcome: 'ok', completedAt: Date.now(),
    });
    await staged.commit();
    for (const a of artifacts) assert.deepEqual(fs.readFileSync(path.join(host, a.path)), fs.readFileSync(path.join(remote, a.path)));
  });

  for (const autocrlf of [false, true]) {
    it(`worktree writeback preserves checkout bytes and clean blobs (autocrlf=${autocrlf})`, async t => {
      const eol = autocrlf ? '\r\n' : '\n';
      const { repoDir, cas, cleanup } = makeTempRepo();
      t.after(cleanup);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-encoding-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const host = path.join(dir, 'host');
      const remote = path.join(dir, 'remote');
      fs.mkdirSync(remote);
      git(repoDir, ['config', 'core.autocrlf', String(autocrlf)]);
      git(repoDir, ['config', 'core.eol', 'lf']);
      fs.mkdirSync(path.join(repoDir, 'scripts'));
      fs.writeFileSync(path.join(repoDir, 'scripts/.gitattributes'), '*.ps1 text working-tree-encoding=UTF-16LE eol=lf\n');
      fs.writeFileSync(path.join(repoDir, 'scripts/run.ps1'), 'Write-Host "old"\n', 'utf16le');
      fs.writeFileSync(path.join(repoDir, 'plain.txt'), 'old' + eol);
      fs.writeFileSync(path.join(repoDir, 'asset.bin'), Buffer.from([0, 1, 2]));
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'encoded files']);
      git(repoDir, ['worktree', 'add', '-b', 'worker', host]);
      const store = { cas, excluded: [] };
      const pkg = await packageGitWorkspace(store, host);
      assert.ok(pkg);
      const { gitSync } = pkg;
      assert.equal(gitSync.checkoutEol, autocrlf ? 'autocrlf' : undefined);
      assert.equal(gitSync.patchSha256, undefined);
      const signal = new AbortController().signal;
      await hydrateGitSyncWorkspace({
        workspaceDir: remote, turnDir: dir, gitSync, blobBuffers: new Map(), blobStore: cas, signal,
      });
      git(remote, ['config', 'core.autocrlf', String(autocrlf)]);
      const before = await captureGitWorkspaceBefore(remote, signal, gitSync.checkoutEol);
      const script = 'Write-Host "updated"\n';
      const binary = Buffer.from([0, 13, 10, 255]);
      const files: [string, Buffer, Buffer][] = [
        ['scripts/run.ps1', Buffer.from(script, 'utf16le'), Buffer.from(script)],
        ['plain.txt', Buffer.from('updated' + eol), Buffer.from('updated\n')],
        ['asset.bin', binary, binary],
      ];
      for (const [name, bytes] of files) fs.writeFileSync(path.join(remote, name), bytes);
      // Exercise rollback via checkout-index as well as the in-place read-tree path.
      const original = fs.readFileSync(path.join(host, 'script.sh'));
      if (autocrlf) fs.unlinkSync(path.join(remote, 'script.sh'));
      git(remote, ['add', '.']);
      git(remote, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'update']);
      assert.equal(git(remote, ['status', '--porcelain']), '');
      const { artifacts } = await collectGitWorkspaceChanges(remote, before, cas, signal, true);
      const manifest = cas.putSync(JSON.stringify({ gitSync })).sha256;
      const ids = { turnId: 't-encoding', actorId: 'a-1', nodeId: 'n-1' };
      const outputSha256 = cas.putSync(JSON.stringify({
        schemaVersion: 1, ...ids, inputBlobRefs: [manifest], artifacts,
      })).sha256;
      const worktree = { branch: 'worker', head: gitSync.baseCommit };
      const staged = await prepareWorkspaceApply(store, { ...pkg.binding, manifest, gitSync, worktree }, {
        ...ids, outputSha256, outcome: 'ok', completedAt: Date.now(),
      });
      const applied = await staged.commit();
      assert.equal(git(host, ['status', '--porcelain']), '');
      for (const [name, bytes, blob] of files) {
        assert.deepEqual(fs.readFileSync(path.join(host, name)), bytes);
        for (const cwd of [remote, host]) {
          assert.deepEqual(execFileSync('git', ['cat-file', 'blob', 'HEAD:' + name], { cwd }), blob);
        }
      }
      assert.equal(git(host, ['rev-parse', 'HEAD^{tree}']), git(remote, ['rev-parse', 'HEAD^{tree}']));
      await applied.rollback();
      assert.equal(git(host, ['rev-parse', 'HEAD']), worktree.head);
      assert.deepEqual(fs.readFileSync(path.join(host, 'script.sh')), original);
      assert.deepEqual(fs.readFileSync(path.join(host, 'plain.txt')), Buffer.from('old' + eol));
      assert.deepEqual(fs.readFileSync(path.join(host, 'scripts/run.ps1')), Buffer.from('Write-Host "old"\n', 'utf16le'));
    });
  }

  it('preserves a real CRLF-only change under -text and staged binary edits', async t => {
    const { repoDir, cas, cleanup } = makeTempRepo();
    t.after(cleanup);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-raw-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const remote = path.join(dir, 'remote');
    fs.mkdirSync(remote);
    git(repoDir, ['config', 'core.autocrlf', 'true']);
    fs.writeFileSync(path.join(repoDir, '.gitattributes'), 'raw.txt -text\nscript.sh text eol=lf\n');
    fs.writeFileSync(path.join(repoDir, 'raw.txt'), 'one\ntwo\n');
    fs.writeFileSync(path.join(repoDir, 'asset.bin'), Buffer.from([0, 1, 2]));
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'raw files']);
    fs.writeFileSync(path.join(repoDir, 'raw.txt'), 'one\r\ntwo\r\n');
    fs.writeFileSync(path.join(repoDir, 'asset.bin'), Buffer.from([0, 13, 10, 255]));
    git(repoDir, ['add', 'asset.bin']);
    const pkg = await packageGitWorkspace({ cas, excluded: [] }, repoDir);
    assert.ok(pkg?.gitSync.patchSha256);
    await hydrateGitSyncWorkspace({
      workspaceDir: remote, turnDir: dir, gitSync: pkg.gitSync,
      blobBuffers: new Map(), blobStore: cas, signal: new AbortController().signal,
    });
    for (const name of ['raw.txt', 'asset.bin', 'script.sh']) {
      assert.deepEqual(fs.readFileSync(path.join(remote, name)), fs.readFileSync(path.join(repoDir, name)));
    }
  });

  it('avoids false conflict on text=auto edits when remote env has core.eol=crlf while preserving explicit eol=crlf', async () => {
    const { repoDir, cas, cleanup } = makeTempRepo();
    const remoteWs = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-eol-remote-'));
    const turnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-eol-turn-'));
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-eol-home-'));
    const prevHome = process.env.HOME;
    const prevGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
    try {
      // Host (Linux/macOS): commit .gitattributes with `* text=auto` and explicit `*.cmd text eol=crlf`.
      fs.writeFileSync(path.join(repoDir, '.gitattributes'), '* text=auto\n*.cmd text eol=crlf\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 1;\nexport const y = 2;\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'run.cmd'), '@echo off\r\necho v1\r\n', 'utf8');
      git(repoDir, ['add', '.gitattributes', 'app.ts', 'run.cmd']);
      git(repoDir, ['commit', '-m', 'add gitattributes text=auto and eol=crlf']);

      const store = { cas, excluded: [] };
      const packaged = await packageGitWorkspace(store, repoDir);
      assert.ok(packaged);

      // Simulate Windows remote node where global gitconfig sets `core.eol = crlf`.
      const fakeGitConfig = path.join(fakeHome, '.gitconfig');
      fs.writeFileSync(fakeGitConfig, '[core]\n\teol = crlf\n', 'utf8');
      process.env.HOME = fakeHome;
      process.env.GIT_CONFIG_GLOBAL = fakeGitConfig;

      const controller = new AbortController();
      await hydrateGitSyncWorkspace({
        workspaceDir: remoteWs,
        turnDir,
        gitSync: packaged.gitSync,
        blobBuffers: new Map(),
        blobStore: cas,
        signal: controller.signal,
      });

      // `app.ts` (`* text=auto`) must check out with LF; `run.cmd` (`eol=crlf`) must keep CRLF.
      assert.equal(fs.readFileSync(path.join(remoteWs, 'app.ts'), 'utf8'), 'export const x = 1;\nexport const y = 2;\n');
      assert.equal(fs.readFileSync(path.join(remoteWs, 'run.cmd'), 'utf8'), '@echo off\r\necho v1\r\n');

      const before = await captureGitWorkspaceBefore(remoteWs, controller.signal);
      fs.writeFileSync(path.join(remoteWs, 'app.ts'), 'export const x = 1;\nexport const y = 3;\n', 'utf8');
      fs.writeFileSync(path.join(remoteWs, 'run.cmd'), '@echo off\r\necho v2\r\n', 'utf8');

      const { artifacts } = await collectGitWorkspaceChanges(remoteWs, before, cas, controller.signal, true);
      assert.equal(artifacts.length, 2);

      // Restore host env before host-side apply.
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobalConfig;

      const manifestSha = cas.putSync(Buffer.from(JSON.stringify({ prompt: 'edit', gitSync: packaged.gitSync }))).sha256;
      const binding: WorkspaceBinding = {
        ...packaged.binding,
        manifest: manifestSha,
        gitSync: packaged.gitSync,
      };
      const outputDoc = {
        schemaVersion: 1,
        turnId: 't-eol',
        actorId: 'a-1',
        nodeId: 'n-win',
        inputBlobRefs: [manifestSha],
        artifacts,
      };
      const outSha = cas.putSync(Buffer.from(JSON.stringify(outputDoc))).sha256;
      const receipt = {
        turnId: 't-eol',
        actorId: 'a-1',
        nodeId: 'n-win',
        outcome: 'ok' as const,
        outputSha256: outSha,
        completedAt: Date.now(),
      };

      // Host had zero concurrent edits -> prepareWorkspaceApply + commit must succeed without false conflict.
      const staged = await prepareWorkspaceApply(store, binding, receipt);
      await staged.commit();

      assert.equal(fs.readFileSync(path.join(repoDir, 'app.ts'), 'utf8'), 'export const x = 1;\nexport const y = 3;\n');
      assert.equal(fs.readFileSync(path.join(repoDir, 'run.cmd'), 'utf8'), '@echo off\r\necho v2\r\n');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobalConfig;
      fs.rmSync(remoteWs, { recursive: true, force: true });
      fs.rmSync(turnDir, { recursive: true, force: true });
      fs.rmSync(fakeHome, { recursive: true, force: true });
      cleanup();
    }
  });

  it('streams large bundles into CAS bundleChunks, authorizes/extracts all chunk refs, caches & recovers from chunk eviction, and hydrates cleanly', async () => {
    const { repoDir, casDir, cas, cleanup } = makeTempRepo();
    const remoteWs = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-chunked-remote-'));
    const turnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-chunked-turn-'));
    try {
      const payload = randomBytes(192 * 1024);
      fs.writeFileSync(path.join(repoDir, 'asset.bin'), payload);
      git(repoDir, ['add', 'asset.bin']);
      git(repoDir, ['commit', '-m', 'add binary asset']);
      const headCommit = git(repoDir, ['rev-parse', 'HEAD']);

      const store = { cas, excluded: [] };
      let builds = 0;
      const pkg = await packageGitWorkspace(store, repoDir, {
        singleBundleMaxBytes: 32 * 1024,
        bundleChunkBytes: 48 * 1024,
        onBundleCreate: () => { builds += 1; },
      });
      assert.ok(pkg);
      assert.equal(builds, 1);
      assert.equal(pkg.gitSync.bundleSha256, undefined);
      assert.ok(Array.isArray(pkg.gitSync.bundleChunks) && pkg.gitSync.bundleChunks.length >= 4);
      assert.ok(typeof pkg.gitSync.bundleBytes === 'number' && pkg.gitSync.bundleBytes > 192 * 1024);
      for (const chunkSha of pkg.gitSync.bundleChunks) {
        const blob = cas.getSync(chunkSha);
        assert.ok(blob);
        assert.ok(blob.data.byteLength <= 48 * 1024);
      }

      // Manifest ref extraction & CAS HTTP readManifestRefs must both authorize every chunk SHA.
      const manifestSha = cas.putSync(Buffer.from(JSON.stringify({ prompt: 'chunked', gitSync: pkg.gitSync }))).sha256;
      const extractedRefs = new Set(extractInputManifestBlobRefs(cas, manifestSha));
      const authorizedRefs = await readManifestRefs(casDir, manifestSha);
      for (const chunkSha of pkg.gitSync.bundleChunks) {
        assert.ok(extractedRefs.has(chunkSha), `extractInputManifestBlobRefs missing chunk ${chunkSha}`);
        assert.ok(authorizedRefs.has(chunkSha), `readManifestRefs missing chunk ${chunkSha}`);
      }

      // Base bundle cache hit reuses chunked bundle without rebuilding.
      const pkgCached = await packageGitWorkspace(store, repoDir, {
        singleBundleMaxBytes: 32 * 1024,
        bundleChunkBytes: 48 * 1024,
        onBundleCreate: () => { builds += 1; },
      });
      assert.equal(builds, 1);
      assert.deepEqual(pkgCached?.gitSync.bundleChunks, pkg.gitSync.bundleChunks);

      // Evicting a single chunk from CAS triggers automatic rebuild on next package call.
      const evictedChunkPath = cas.getLocalPath(pkg.gitSync.bundleChunks[1]!);
      assert.ok(evictedChunkPath);
      fs.rmSync(evictedChunkPath, { force: true });
      const pkgRebuilt = await packageGitWorkspace(store, repoDir, {
        singleBundleMaxBytes: 32 * 1024,
        bundleChunkBytes: 48 * 1024,
        onBundleCreate: () => { builds += 1; },
      });
      assert.equal(builds, 2);
      assert.ok(pkgRebuilt?.gitSync.bundleChunks?.length);

      // Streaming hydration reassembles bundleChunks and checks out exact binary bytes.
      const controller = new AbortController();
      await hydrateGitSyncWorkspace({
        workspaceDir: remoteWs,
        turnDir,
        gitSync: pkgRebuilt.gitSync,
        blobBuffers: new Map(),
        blobStore: cas,
        signal: controller.signal,
      });
      assert.equal(git(remoteWs, ['rev-parse', 'HEAD']), headCommit);
      assert.equal(
        computeSha256(fs.readFileSync(path.join(remoteWs, 'asset.bin'))),
        computeSha256(payload),
      );

      // Fail closed when reassembled chunked bundle exceeds caller maxBundleBytes or declared bundleBytes.
      await assert.rejects(
        () =>
          hydrateGitSyncWorkspace({
            workspaceDir: remoteWs,
            turnDir,
            gitSync: pkgRebuilt.gitSync,
            blobBuffers: new Map(),
            blobStore: cas,
            signal: controller.signal,
            maxBundleBytes: 64 * 1024,
          }),
        /remote_cas_git_sync_bundle_too_large:/,
      );
      await assert.rejects(
        () =>
          hydrateGitSyncWorkspace({
            workspaceDir: remoteWs,
            turnDir,
            gitSync: { ...pkgRebuilt.gitSync, bundleBytes: (pkgRebuilt.gitSync.bundleBytes ?? 0) + 17 },
            blobBuffers: new Map(),
            blobStore: cas,
            signal: controller.signal,
          }),
        /remote_cas_git_sync_bundle_size_mismatch:/,
      );
    } finally {
      fs.rmSync(remoteWs, { recursive: true, force: true });
      fs.rmSync(turnDir, { recursive: true, force: true });
      cleanup();
    }
  });

  it('breaks past the 32 MiB single-bundle ceiling with default 8 MiB CAS chunks and hydrates end-to-end', async () => {
    const { repoDir, cas, cleanup } = makeTempRepo();
    const remoteWs = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-34mb-remote-'));
    const turnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-gitsync-34mb-turn-'));
    try {
      const payload = randomBytes(34 * 1024 * 1024);
      fs.writeFileSync(path.join(repoDir, 'large.bin'), payload);
      git(repoDir, ['add', 'large.bin']);
      git(repoDir, ['commit', '-m', 'add 34 MiB incompressible asset']);
      const headCommit = git(repoDir, ['rev-parse', 'HEAD']);

      const store = { cas, excluded: [] };
      const pkg = await packageGitWorkspace(store, repoDir);
      assert.ok(pkg);
      assert.equal(pkg.gitSync.bundleSha256, undefined);
      assert.ok(pkg.gitSync.bundleBytes && pkg.gitSync.bundleBytes > GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES);
      assert.ok(Array.isArray(pkg.gitSync.bundleChunks) && pkg.gitSync.bundleChunks.length >= 5);
      for (const chunkSha of pkg.gitSync.bundleChunks) {
        const stat = await cas.stat(chunkSha);
        assert.ok(stat && (stat.rawBytes ?? 0) <= GIT_SYNC_BUNDLE_CHUNK_BYTES);
      }

      const controller = new AbortController();
      await hydrateGitSyncWorkspace({
        workspaceDir: remoteWs,
        turnDir,
        gitSync: pkg.gitSync,
        blobBuffers: new Map(),
        blobStore: cas,
        signal: controller.signal,
      });
      assert.equal(git(remoteWs, ['rev-parse', 'HEAD']), headCommit);
      assert.equal(
        computeSha256(fs.readFileSync(path.join(remoteWs, 'large.bin'))),
        computeSha256(payload),
      );
    } finally {
      fs.rmSync(remoteWs, { recursive: true, force: true });
      fs.rmSync(turnDir, { recursive: true, force: true });
      cleanup();
    }
  });
});
