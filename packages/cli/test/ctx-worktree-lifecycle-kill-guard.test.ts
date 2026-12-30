import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startKernel } from '../../kernel/src/index.ts';
import { loadCtxEnv, withKernelClient } from '../src/ctx/env.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { git, initTempGitRepo } from './helpers/git.ts';

describe('worktree-lifecycle & ctx actor kill unmerged-branch guard + lease release', () => {
  it('preserves user repo gc.auto on worktree provisioning, blocks --delete-branch on unmerged commits, allows --force-delete-branch, and releases residual worktree_leases', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i4611-kill-guard-'));
    const repoDir = path.join(tmpDir, 'repo');
    const worktreesDir = path.join(tmpDir, 'worktrees');
    const stateDbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    await fsp.mkdir(tracesDir, { recursive: true });
    await initTempGitRepo(repoDir, { files: { 'README.md': '# Repo\n' }, commitMessage: 'init' });

    const prevSandboxMode = process.env.LEAF_SANDBOX_MODE;
    process.env.LEAF_SANDBOX_MODE = 'local';
    const kernel = await startKernel({
      stateDbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      commandWorktreeRoot: repoDir,
    });
    if (prevSandboxMode === undefined) delete process.env.LEAF_SANDBOX_MODE;
    else process.env.LEAF_SANDBOX_MODE = prevSandboxMode;

    const env = cleanCtxTestEnv({
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'root',
      LEAF_WORKTREE_BASE_DIR: worktreesDir,
    });

    try {
      const now = Date.now();
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'root', 'idle', ?, ?)`)
        .run(repoDir, now);
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I4611', 4611, 'CLI slimming slice 1', 'doing', 2, ?, ?)`)
        .run(now, now);

      // 1. Delegate worker with --worktree and verify user repo gc.auto is NOT mutated
      const delUnmerged = await runCtxMain(
        ['delegate', 'agy', 'Unmerged feature', '--issue', 'I4611', '--id', 'w-unmerged', '--worktree', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(delUnmerged.exitCode, 0, delUnmerged.stderr);
      const unmergedOut = JSON.parse(delUnmerged.stdout) as {
        workDir: string;
        worktree: { branch: string; worktreePath: string };
      };
      await assert.rejects(() => git(repoDir, ['config', '--local', '--get', 'gc.auto']));

      // Commit unmerged work on worker branch
      await fsp.writeFile(path.join(unmergedOut.workDir, 'unmerged.txt'), 'important work\n');
      await git(unmergedOut.workDir, ['add', 'unmerged.txt']);
      await git(unmergedOut.workDir, ['commit', '-q', '-m', 'feat: unmerged commit']);

      // Acquire a real worktree_lease for w-unmerged via Kernel RPC and keep the local lease-holder
      // connection open across ctx actor kill:, local-node leases release immediately on IPC close.
      const directCtxEnv = loadCtxEnv(env, repoDir);
      await withKernelClient(directCtxEnv, async (leaseClient) => {
        const acquired = await leaseClient.request<{ ok: boolean; lease: { leaseId: string; leaseEpoch: number } }>({
          op: 'worktree_lease.acquire',
          nodeId: 'local',
          actorId: 'w-unmerged',
          worktreePath: unmergedOut.worktree.worktreePath,
          branch: unmergedOut.worktree.branch,
          ttlMs: 60_000,
        });
        assert.equal(acquired.ok, true);
        const leaseId = acquired.lease.leaseId;

        // 2. `ctx actor kill --delete-branch` MUST refuse unmerged branch BEFORE killing actor or deleting worktree
        const refused = await runCtxMain(
          ['actor', 'kill', 'w-unmerged', '--delete-branch', '--json'],
          { env, cwd: repoDir },
        );
        assert.equal(refused.exitCode, 1);
        assert.match(refused.stderr, /unmerged commit\(s\)/i);
        assert.match(refused.stderr, /--force-delete-branch/);
        assert.equal(fs.existsSync(unmergedOut.workDir), true, 'worktree must survive refused kill');
        assert.ok(await git(repoDir, ['rev-parse', '--verify', `refs/heads/${unmergedOut.worktree.branch}`]));
        const actorRowBefore = kernel.db.raw
          .prepare(`SELECT status FROM actors WHERE id = 'w-unmerged'`)
          .get() as { status: string };
        assert.notEqual(actorRowBefore.status, 'killed', 'actor must not be killed when branch guard refuses');

        // 3. `ctx actor kill --force-delete-branch` explicitly discards unmerged branch + worktree + releases residual lease
        const forced = await runCtxMain(
          ['actor', 'kill', 'w-unmerged', '--force-delete-branch', '--json'],
          { env, cwd: repoDir },
        );
        assert.equal(forced.exitCode, 0, forced.stderr);
        const forcedOut = JSON.parse(forced.stdout) as {
          worktreeRemoved: boolean;
          branchDeleted: boolean;
          releasedLeaseIds?: string[];
        };
        assert.equal(forcedOut.worktreeRemoved, true);
        assert.equal(forcedOut.branchDeleted, true);
        assert.deepEqual(forcedOut.releasedLeaseIds, [leaseId]);
        assert.equal(fs.existsSync(unmergedOut.workDir), false);
        await assert.rejects(() =>
          git(repoDir, ['rev-parse', '--verify', `refs/heads/${unmergedOut.worktree.branch}`]),
        );
        const leaseAfter = kernel.db.raw
          .prepare(`SELECT status, released_at FROM worktree_leases WHERE lease_id = ?`)
          .get(leaseId) as { status: string; released_at: number | null };
        assert.equal(leaseAfter.status, 'released');
        assert.ok(leaseAfter.released_at !== null);
      });

      // 4. Merged branch (0 unmerged commits) deletes cleanly with plain `--delete-branch` (no force needed)
      const delMerged = await runCtxMain(
        ['delegate', 'agy', 'Already merged work', '--issue', 'I4611', '--id', 'w-merged', '--worktree', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(delMerged.exitCode, 0, delMerged.stderr);
      const mergedOut = JSON.parse(delMerged.stdout) as {
        workDir: string;
        worktree: { branch: string };
      };
      const killMerged = await runCtxMain(
        ['actor', 'kill', 'w-merged', '--delete-branch', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(killMerged.exitCode, 0, killMerged.stderr);
      const killMergedOut = JSON.parse(killMerged.stdout) as {
        worktreeRemoved: boolean;
        branchDeleted: boolean;
      };
      assert.equal(killMergedOut.worktreeRemoved, true);
      assert.equal(killMergedOut.branchDeleted, true);
      assert.equal(fs.existsSync(mergedOut.workDir), false);
      await assert.rejects(() =>
        git(repoDir, ['rev-parse', '--verify', `refs/heads/${mergedOut.worktree.branch}`]),
      );

      // 5. Squash-merged branch also deletes cleanly with plain `--delete-branch`
      const delSquash = await runCtxMain(
        ['delegate', 'agy', 'Squash merged work', '--issue', 'I4611', '--id', 'w-squash', '--worktree', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(delSquash.exitCode, 0, delSquash.stderr);
      const squashOut = JSON.parse(delSquash.stdout) as { workDir: string; worktree: { branch: string } };
      await fsp.writeFile(path.join(squashOut.workDir, 'squashed.txt'), 'squash content\n');
      await git(squashOut.workDir, ['add', 'squashed.txt']);
      await git(squashOut.workDir, ['commit', '-q', '-m', 'feat: squash commit']);
      await git(repoDir, ['merge', '--squash', squashOut.worktree.branch]);
      await git(repoDir, ['commit', '-q', '-m', 'squash merge into main']);
      const killSquash = await runCtxMain(
        ['actor', 'kill', 'w-squash', '--delete-branch', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(killSquash.exitCode, 0, killSquash.stderr);
      const killSquashOut = JSON.parse(killSquash.stdout) as { worktreeRemoved: boolean; branchDeleted: boolean };
      assert.equal(killSquashOut.worktreeRemoved, true);
      assert.equal(killSquashOut.branchDeleted, true);
      assert.equal(fs.existsSync(squashOut.workDir), false);
      await assert.rejects(() =>
        git(repoDir, ['rev-parse', '--verify', `refs/heads/${squashOut.worktree.branch}`]),
      );
    } finally {
      await kernel.stop();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('default ctx actor kill auto-deletes merged managed branch, preserves unmerged branch + pendingCleanup, and propagates cleanup failures with exit code 1', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-r84-kill-cleanup-'));
    const repoDir = path.join(tmpDir, 'repo');
    const worktreesDir = path.join(tmpDir, 'worktrees');
    const lockedWtDir = path.join(tmpDir, 'locked-worktrees');
    const stateDbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(worktreesDir, { recursive: true });
    await fsp.mkdir(lockedWtDir, { recursive: true });
    await initTempGitRepo(repoDir, { files: { 'README.md': '# Repo\n' }, commitMessage: 'init' });

    const prevSandboxMode = process.env.LEAF_SANDBOX_MODE;
    process.env.LEAF_SANDBOX_MODE = 'local';
    const kernel = await startKernel({
      stateDbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      commandWorktreeRoot: repoDir,
    });
    if (prevSandboxMode === undefined) delete process.env.LEAF_SANDBOX_MODE;
    else process.env.LEAF_SANDBOX_MODE = prevSandboxMode;

    const env = cleanCtxTestEnv({
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'root',
      LEAF_WORKTREE_BASE_DIR: worktreesDir,
    });
    const lockedEnv = cleanCtxTestEnv({
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'root',
      LEAF_WORKTREE_BASE_DIR: lockedWtDir,
    });

    try {
      const now = Date.now();
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'root', 'idle', ?, ?)`)
        .run(repoDir, now);
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I4349', 4349, 'R84 #2', 'doing', 1, ?, ?)`)
        .run(now, now);

      // 1. Default `ctx actor kill` (no --delete-branch) on a merged/0-ahead managed branch
      //    auto-deletes the branch and clears workspace_json.
      const delClean = await runCtxMain(
        ['delegate', 'agy', 'Clean worker', '--issue', 'I4349', '--id', 'w-clean-auto', '--worktree', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(delClean.exitCode, 0, delClean.stderr);
      const cleanOut = JSON.parse(delClean.stdout) as { workDir: string; worktree: { branch: string } };
      const killClean = await runCtxMain(['actor', 'kill', 'w-clean-auto', '--json'], { env, cwd: repoDir });
      assert.equal(killClean.exitCode, 0, killClean.stderr);
      const killCleanObj = JSON.parse(killClean.stdout) as { worktreeRemoved: boolean; branchDeleted: boolean };
      assert.equal(killCleanObj.worktreeRemoved, true);
      assert.equal(killCleanObj.branchDeleted, true);
      assert.equal(fs.existsSync(cleanOut.workDir), false);
      await assert.rejects(() => git(repoDir, ['rev-parse', '--verify', `refs/heads/${cleanOut.worktree.branch}`]));
      const cleanRow = kernel.db.raw
        .prepare(`SELECT workspace_json FROM actors WHERE id = 'w-clean-auto'`)
        .get() as { workspace_json: string | null };
      assert.equal(cleanRow.workspace_json, null);

      // 2. Default `ctx actor kill` on an UNMERGED managed branch removes the worktree directory,
      //    preserves the unmerged branch AND preserves pendingCleanup in actors.workspace_json.
      const delUnmerged = await runCtxMain(
        ['delegate', 'agy', 'Unmerged worker', '--issue', 'I4349', '--id', 'w-keep-unmerged', '--worktree', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(delUnmerged.exitCode, 0, delUnmerged.stderr);
      const unmergedOut = JSON.parse(delUnmerged.stdout) as { workDir: string; worktree: { branch: string } };
      await fsp.writeFile(path.join(unmergedOut.workDir, 'keep.txt'), 'unmerged commit\n');
      await git(unmergedOut.workDir, ['add', 'keep.txt']);
      await git(unmergedOut.workDir, ['commit', '-q', '-m', 'feat: keep me']);

      const killUnmerged = await runCtxMain(['actor', 'kill', 'w-keep-unmerged', '--json'], { env, cwd: repoDir });
      assert.equal(killUnmerged.exitCode, 0, killUnmerged.stderr);
      const killUnmergedObj = JSON.parse(killUnmerged.stdout) as {
        worktreeRemoved: boolean;
        branchDeleted: boolean;
        branchPreserved?: boolean;
      };
      assert.equal(killUnmergedObj.worktreeRemoved, true);
      assert.equal(killUnmergedObj.branchDeleted, false);
      assert.equal(killUnmergedObj.branchPreserved, true);
      assert.equal(fs.existsSync(unmergedOut.workDir), false);
      assert.ok(await git(repoDir, ['rev-parse', '--verify', `refs/heads/${unmergedOut.worktree.branch}`]));
      const preservedRow = kernel.db.raw
        .prepare(`SELECT workspace_json FROM actors WHERE id = 'w-keep-unmerged'`)
        .get() as { workspace_json: string | null };
      assert.ok(preservedRow.workspace_json, 'workspace_json must keep pendingCleanup while unmerged branch survives');
      assert.equal(JSON.parse(preservedRow.workspace_json!).pendingCleanup.branch, unmergedOut.worktree.branch);

      // Follow-up `ctx actor kill --force-delete-branch` uses preserved pendingCleanup to delete branch & clear workspace_json
      const followUpDiscard = await runCtxMain(
        ['actor', 'kill', 'w-keep-unmerged', '--force-delete-branch', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(followUpDiscard.exitCode, 0, followUpDiscard.stderr);
      await assert.rejects(() => git(repoDir, ['rev-parse', '--verify', `refs/heads/${unmergedOut.worktree.branch}`]));
      const clearedRow = kernel.db.raw
        .prepare(`SELECT workspace_json FROM actors WHERE id = 'w-keep-unmerged'`)
        .get() as { workspace_json: string | null };
      assert.equal(clearedRow.workspace_json, null);

      // A detached target at the exact worker tip still leaves the main branch behind.
      const delegated = await runCtxMain(
        ['delegate', 'agy', 'Detached target', '--issue', 'I4349', '--id', 'w-detached', '--worktree', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(delegated.exitCode, 0, delegated.stderr);
      const { workDir, worktree } = JSON.parse(delegated.stdout);
      await git(workDir, ['commit', '--allow-empty', '-m', 'needs a named target']);
      const tip = await git(workDir, ['rev-parse', 'HEAD']);
      await git(repoDir, ['switch', '--detach', tip]);
      const preserved = await runCtxMain(['actor', 'kill', 'w-detached'], { env, cwd: repoDir });
      assert.equal(preserved.exitCode, 0, preserved.stderr);
      assert.match(preserved.stdout, /preserved unmerged branch leaf\/w-detached\/head/);
      assert.equal(await git(repoDir, ['rev-parse', worktree.branch]), tip);

      // After a real merge, a plain retry can release the retained branch.
      await git(repoDir, ['switch', 'main']);
      await git(repoDir, ['merge', '--ff-only', worktree.branch]);
      const retried = await runCtxMain(['actor', 'kill', 'w-detached', '--json'], { env, cwd: repoDir });
      assert.equal(retried.exitCode, 0, retried.stderr);
      assert.equal(JSON.parse(retried.stdout).branchDeleted, true);
      await assert.rejects(git(repoDir, ['rev-parse', '--verify', worktree.branch]));

      // A lost pointer must leave the actor retryable with the files and branch intact.
      const lost = await runCtxMain(
        ['delegate', 'agy', 'Lost pointer', '--issue', 'I4349', '--id', 'w-lost', '--worktree', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(lost.exitCode, 0, lost.stderr);
      const { workDir: lostDir, worktree: lostWt } = JSON.parse(lost.stdout);
      const dotGit = path.join(lostDir, '.git');
      const pointer = await fsp.readFile(dotGit);
      await fsp.writeFile(path.join(lostDir, 'draft'), 'keep me');
      await fsp.unlink(dotGit);
      const retryKill = () => runCtxMain(['actor', 'kill', 'w-lost', '--json'], { env, cwd: repoDir });
      const pending = await retryKill();
      assert.equal(pending.exitCode, 1);
      assert.equal(JSON.parse(pending.stdout).cleanup, 'pending');
      const row = kernel.db.raw.prepare("SELECT workspace_json FROM actors WHERE id = 'w-lost'").get() as { workspace_json: string };
      assert.equal(JSON.parse(row.workspace_json).pendingCleanup.root, lostDir);
      assert.equal(await fsp.readFile(path.join(lostDir, 'draft'), 'utf8'), 'keep me');
      await git(repoDir, ['rev-parse', '--verify', lostWt.branch]);
      await fsp.writeFile(dotGit, pointer);
      const repaired = await retryKill();
      assert.equal(repaired.exitCode, 0, repaired.stderr);
      assert.equal(fs.existsSync(lostDir), false);
      const archive = await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/leaf/archive/w-lost-*']);
      assert.equal(await git(repoDir, ['show', archive + ':draft']), 'keep me');

      // 3. Multi-target `ctx actor kill` surfaces cleanup failure with exit code 1 while still killing healthy siblings.
      const delLocked = await runCtxMain(
        ['delegate', 'agy', 'Locked cleanup', '--issue', 'I4349', '--id', 'w-locked-multi', '--worktree', '--json'],
        { env: lockedEnv, cwd: repoDir },
      );
      assert.equal(delLocked.exitCode, 0, delLocked.stderr);
      const delSibling = await runCtxMain(
        ['delegate', 'agy', 'Healthy sibling', '--issue', 'I4349', '--id', 'w-healthy-multi', '--worktree', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(delSibling.exitCode, 0, delSibling.stderr);

      await fsp.chmod(lockedWtDir, 0o555);
      try {
        const multiKill = await runCtxMain(
          ['actor', 'kill', 'w-locked-multi', 'w-healthy-multi', '--json'],
          { env, cwd: repoDir },
        );
        assert.equal(multiKill.exitCode, 1, 'multi-target kill must exit 1 when any target worktree cleanup fails');
        const multiObj = JSON.parse(multiKill.stdout) as {
          ok: boolean;
          succeeded: string[];
          failed: string[];
          results: Array<{ ok: boolean; targetId: string; cleanup?: string; cleanupError?: string }>;
        };
        assert.equal(multiObj.ok, false);
        assert.deepEqual(multiObj.succeeded, ['w-healthy-multi']);
        assert.deepEqual(multiObj.failed, ['w-locked-multi']);
        const lockedRes = multiObj.results.find((r) => r.targetId === 'w-locked-multi');
        assert.equal(lockedRes?.cleanup, 'pending');
        assert.ok(lockedRes?.cleanupError && lockedRes.cleanupError.length > 0);
      } finally {
        await fsp.chmod(lockedWtDir, 0o755).catch(() => {});
      }
    } finally {
      await kernel.stop();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
