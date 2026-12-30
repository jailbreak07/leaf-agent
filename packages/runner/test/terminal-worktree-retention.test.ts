import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  createExecdClient,
  createExecdDaemon,
  createWorktreeDriver,
} from '../../execd/src/index.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  BoundaryClient,
  ReadOnlyLocalStore,
  startWorktreeGcCoordinator,
} from '../src/index.ts';

const execFile = promisify(execFileCb);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile('git', ['-C', cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Leaf Agent',
      GIT_AUTHOR_EMAIL: 'noreply@leafagent.app',
      GIT_COMMITTER_NAME: 'Leaf Agent',
      GIT_COMMITTER_EMAIL: 'noreply@leafagent.app',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return stdout.trim();
}

async function initRealGitRepo(repoDir: string): Promise<void> {
  await fsp.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Leaf Agent']);
  await git(repoDir, ['config', 'user.email', 'noreply@leafagent.app']);
  await fsp.writeFile(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  await git(repoDir, ['add', 'README.md']);
  await git(repoDir, ['commit', '-m', 'initial commit']);
}

async function backdateTree(rootDir: string, date: Date): Promise<void> {
  const stack = [rootDir];
  const dirs: string[] = [];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    dirs.push(dir);
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        stack.push(full);
      } else {
        await fsp.utimes(full, date, date).catch(() => {});
      }
    }
  }
  const dotGit = await fsp.readFile(path.join(rootDir, '.git'), 'utf8').catch(() => '');
  const match = dotGit.match(/^gitdir:\s*(.+)$/m);
  if (match) {
    const gitDir = path.resolve(rootDir, match[1]!.trim());
    await fsp.utimes(path.join(gitDir, 'HEAD'), date, date).catch(() => {});
    await fsp.utimes(path.join(gitDir, 'index'), date, date).catch(() => {});
  }
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    await fsp.utimes(dirs[i]!, date, date).catch(() => {});
  }
}

async function listRefs(repoDir: string, prefix: string): Promise<string[]> {
  const out = await git(repoDir, ['for-each-ref', '--format=%(refname)', prefix]);
  return out ? out.split('\n').map((s) => s.trim()).filter(Boolean) : [];
}

describe('Terminal worktree lifecycle during WorktreeGcCoordinator scans', () => {
  it('archives and prunes expired terminal unmerged/dirty worktrees, prunes squash/rebase/switched-branch merged ones without archive bloat, and protects active/held/recent worktrees', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-term-wt-gc-'));
    const repoDir = path.join(tmp, 'repo');
    const baseDir = path.join(tmp, 'worktrees');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const execdSock = path.join(tmp, 'execd.sock');
    await fsp.mkdir(tracesDir, { recursive: true });
    await initRealGitRepo(repoDir);

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      groupCommitMs: 2,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    const execd = createExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      worktreeGc: {
        baseDir,
        kernelSockPath: path.join(tmp, 'unreachable', 'kernel.sock'),
        gracePeriodMs: 30 * 60 * 1000,
      },
      worktreeGcIntervalMs: 0,
      log: () => {},
    });
    const boundaryClient = new BoundaryClient(kernelSock);
    const execdClient = createExecdClient({ socketPath: execdSock });
    const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kernel.start();
      await execd.start();
      await boundaryClient.connect();

      const driver = createWorktreeDriver('git', baseDir);

      // 1. Killed actor with an unmerged commit (expired -> soft-archived + pruned).
      const killedCommitted = await driver.create({
        sourceDir: repoDir,
        id: 'w-killed-unmerged',
        branch: 'leaf/w-killed-unmerged/head',
      });
      await fsp.writeFile(path.join(killedCommitted.worktreeDir, 'killed-feature.ts'), 'export const k = 1;\n', 'utf8');
      await git(killedCommitted.worktreeDir, ['add', 'killed-feature.ts']);
      await git(killedCommitted.worktreeDir, ['commit', '-m', 'unmerged work from killed actor']);

      // 2. Closed actor with uncommitted dirty + untracked files (expired -> soft-archived + pruned).
      const closedDirty = await driver.create({
        sourceDir: repoDir,
        id: 'w-closed-dirty',
        branch: 'leaf/w-closed-dirty/head',
      });
      await fsp.writeFile(path.join(closedDirty.worktreeDir, 'uncommitted-notes.txt'), 'draft changes\n', 'utf8');

      // 3. Closed actor whose work was squash-merged into main (expired -> pruned cleanly, no archive needed).
      const squashMerged = await driver.create({
        sourceDir: repoDir,
        id: 'w-squash-merged',
        branch: 'leaf/w-squash-merged/head',
      });
      await fsp.writeFile(path.join(squashMerged.worktreeDir, 'squashed.ts'), 'export const s = 1;\n', 'utf8');
      await git(squashMerged.worktreeDir, ['add', 'squashed.ts']);
      await git(squashMerged.worktreeDir, ['commit', '-m', 'squash part 1']);
      await fsp.writeFile(path.join(squashMerged.worktreeDir, 'squashed.ts'), 'export const s = 2;\n', 'utf8');
      await git(squashMerged.worktreeDir, ['add', 'squashed.ts']);
      await git(squashMerged.worktreeDir, ['commit', '-m', 'squash part 2']);
      await git(repoDir, ['merge', '--squash', 'leaf/w-squash-merged/head']);
      await git(repoDir, ['commit', '-m', 'feat: squash merged worker']);

      // 4. Closed actor merged into main (--no-ff) before main repo switches to another feature branch.
      const mergedSwitched = await driver.create({
        sourceDir: repoDir,
        id: 'w-merged-switched',
        branch: 'leaf/w-merged-switched/head',
      });
      await fsp.writeFile(path.join(mergedSwitched.worktreeDir, 'landed.ts'), 'export const landed = true;\n', 'utf8');
      await git(mergedSwitched.worktreeDir, ['add', 'landed.ts']);
      await git(mergedSwitched.worktreeDir, ['commit', '-m', 'landed feature']);
      await git(repoDir, ['checkout', '-b', 'other-feature']);
      await git(repoDir, ['checkout', 'main']);
      await git(repoDir, ['merge', '--no-ff', '--no-edit', 'leaf/w-merged-switched/head']);
      await git(repoDir, ['checkout', 'other-feature']);

      // 5. Recently exited dirty actor still inside the 30-minute grace period (must stay on disk as skippedRecent).
      const recentExited = await driver.create({
        sourceDir: repoDir,
        id: 'w-recent-exited',
        branch: 'leaf/w-recent-exited/head',
      });
      await fsp.writeFile(path.join(recentExited.worktreeDir, 'recent-wip.txt'), 'still fresh\n', 'utf8');

      // 6. Active (running) and suspended (held) actors (must remain strictly protected as skippedActive).
      const runningWt = await driver.create({
        sourceDir: repoDir,
        id: 'w-running',
        branch: 'leaf/w-running/head',
      });
      const heldWt = await driver.create({
        sourceDir: repoDir,
        id: 'w-held',
        branch: 'leaf/w-held/head',
      });

      // Backdate expired worktrees past the 30-minute GC minAgeMs window; keep recentExited fresh.
      const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
      for (const wt of [killedCommitted, closedDirty, squashMerged, mergedSwitched, runningWt, heldWt]) {
        await backdateTree(wt.worktreeDir, oldTime);
      }

      await boundaryClient.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Root',
        status: 'idle',
        workDir: repoDir,
      });

      const registerWorktreeActor = async (
        id: string,
        status: 'running' | 'held' | 'killed' | 'closed' | 'exited',
        wtDir: string,
        branch: string,
      ) => {
        await boundaryClient.upsertActor({
          id,
          kind: 'worker',
          name: id,
          parentId: 'root',
          status,
          workDir: wtDir,
          workspace: {
            kind: 'worktree',
            id,
            root: wtDir,
            repo: repoDir,
            branch,
            writeScope: ['.'],
          },
        });
      };

      await registerWorktreeActor('w-killed-unmerged', 'killed', killedCommitted.worktreeDir, 'leaf/w-killed-unmerged/head');
      await registerWorktreeActor('w-closed-dirty', 'closed', closedDirty.worktreeDir, 'leaf/w-closed-dirty/head');
      await registerWorktreeActor('w-squash-merged', 'closed', squashMerged.worktreeDir, 'leaf/w-squash-merged/head');
      await registerWorktreeActor('w-merged-switched', 'closed', mergedSwitched.worktreeDir, 'leaf/w-merged-switched/head');
      await registerWorktreeActor('w-recent-exited', 'exited', recentExited.worktreeDir, 'leaf/w-recent-exited/head');
      await registerWorktreeActor('w-running', 'running', runningWt.worktreeDir, 'leaf/w-running/head');
      await registerWorktreeActor('w-held', 'held', heldWt.worktreeDir, 'leaf/w-held/head');

      const coordinator = startWorktreeGcCoordinator({
        client: boundaryClient,
        store: roStore,
        execdClient,
        runnerId: 'runner-1',
        intervalMs: 0,
        baseDir,
        minAgeMs: 30 * 60 * 1000,
      });

      await git(repoDir, ['config', 'core.fsmonitor', "sh -c 'touch ../gc-monitor-ran'"]);
      const pass = await coordinator.runOnce();
      coordinator.stop();

      assert.equal(fs.existsSync(path.join(baseDir, 'gc-monitor-ran')), false);
      assert.equal(fs.existsSync(path.join(tmp, 'gc-monitor-ran')), false);
      assert.equal(pass.ran, true);
      assert.ok(pass.report);
      assert.equal(pass.report.errors.length, 0, JSON.stringify(pass.report.errors));
      assert.equal(pass.report.scanned, 7);
      assert.equal(pass.report.pruned.length, 4, 'expired terminal worktrees should be pruned after archive/merge check');
      assert.equal(pass.report.archived.length, 2, 'only genuinely unmerged/dirty worktrees should create archive refs');
      assert.equal(pass.report.skippedActive.length, 2, 'only running and held worktrees should be skippedActive');
      assert.equal(pass.report.skippedRecent.length, 1, 'recently exited worktree within grace period should be skippedRecent');

      // Active, held, and recent worktrees stay intact on disk.
      assert.equal(fs.existsSync(runningWt.worktreeDir), true);
      assert.equal(fs.existsSync(heldWt.worktreeDir), true);
      assert.equal(fs.existsSync(recentExited.worktreeDir), true);

      // Expired terminal worktrees are reclaimed from disk.
      assert.equal(fs.existsSync(killedCommitted.worktreeDir), false);
      assert.equal(fs.existsSync(closedDirty.worktreeDir), false);
      assert.equal(fs.existsSync(squashMerged.worktreeDir), false);
      assert.equal(fs.existsSync(mergedSwitched.worktreeDir), false);

      // Unmerged/dirty terminal worktrees are 100% preserved in soft-archive refs before branch deletion.
      const archivedByDir = new Map(pass.report.archived.map((entry) => [entry.worktreeDir, entry]));
      const killedArchive = archivedByDir.get(fs.realpathSync(baseDir) + path.sep + 'w-killed-unmerged');
      const dirtyArchive = archivedByDir.get(fs.realpathSync(baseDir) + path.sep + 'w-closed-dirty');
      assert.ok(killedArchive, 'killed unmerged worktree must be soft-archived');
      assert.ok(dirtyArchive, 'closed dirty worktree must be soft-archived');
      assert.equal(await git(repoDir, ['show', `${killedArchive!.archiveRef}:killed-feature.ts`]), 'export const k = 1;');
      assert.equal(await git(repoDir, ['show', `${dirtyArchive!.archiveRef}:uncommitted-notes.txt`]), 'draft changes');

      const remainingBranches = (await listRefs(repoDir, 'refs/heads/leaf/')).sort();
      assert.deepEqual(remainingBranches, [
        'refs/heads/leaf/w-held/head',
        'refs/heads/leaf/w-recent-exited/head',
        'refs/heads/leaf/w-running/head',
      ]);
    } finally {
      roStore.close();
      await execdClient.close().catch(() => {});
      await boundaryClient.close().catch(() => {});
      await execd.close().catch(() => {});
      await kernel.close().catch(() => {});
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
