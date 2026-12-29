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

describe('Terminal worktree retention for killed/closed/exited actors during WorktreeGcCoordinator scans', () => {
  it('retains killed and closed worktrees with unmerged commits or uncommitted dirty files while pruning clean merged ones', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-term-wt-retain-'));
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

      // 1. Killed actor with an unmerged commit.
      const killedCommitted = await driver.create({
        sourceDir: repoDir,
        id: 'w-killed-unmerged',
        branch: 'leaf/w-killed-unmerged/head',
      });
      await fsp.writeFile(path.join(killedCommitted.worktreeDir, 'killed-feature.ts'), 'export const k = 1;\n', 'utf8');
      await git(killedCommitted.worktreeDir, ['add', 'killed-feature.ts']);
      await git(killedCommitted.worktreeDir, ['commit', '-m', 'unmerged work from killed actor']);

      // 2. Closed actor with uncommitted dirty + untracked files (no commit ahead of main).
      const closedDirty = await driver.create({
        sourceDir: repoDir,
        id: 'w-closed-dirty',
        branch: 'leaf/w-closed-dirty/head',
      });
      await fsp.writeFile(path.join(closedDirty.worktreeDir, 'uncommitted-notes.txt'), 'draft changes\n', 'utf8');

      // 3. Killed actor with uncommitted dirty modification to tracked file.
      const killedDirty = await driver.create({
        sourceDir: repoDir,
        id: 'w-killed-dirty',
        branch: 'leaf/w-killed-dirty/head',
      });
      await fsp.appendFile(path.join(killedDirty.worktreeDir, 'README.md'), '\nWIP edit\n', 'utf8');

      // 4. Clean merged killed actor (should be pruned).
      const killedClean = await driver.create({
        sourceDir: repoDir,
        id: 'w-killed-clean',
        branch: 'leaf/w-killed-clean/head',
      });

      // 5. Clean merged closed actor (should be pruned).
      const closedClean = await driver.create({
        sourceDir: repoDir,
        id: 'w-closed-clean',
        branch: 'leaf/w-closed-clean/head',
      });

      // Backdate all worktrees past the 30-minute GC minAgeMs window.
      const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
      for (const wt of [killedCommitted, closedDirty, killedDirty, killedClean, closedClean]) {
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
        status: 'killed' | 'closed',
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
      await registerWorktreeActor('w-killed-dirty', 'killed', killedDirty.worktreeDir, 'leaf/w-killed-dirty/head');
      await registerWorktreeActor('w-killed-clean', 'killed', killedClean.worktreeDir, 'leaf/w-killed-clean/head');
      await registerWorktreeActor('w-closed-clean', 'closed', closedClean.worktreeDir, 'leaf/w-closed-clean/head');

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
      assert.equal(pass.report.errors.length, 0);
      assert.equal(pass.report.scanned, 5);
      assert.equal(pass.report.pruned.length, 2, 'only the 2 clean merged terminal worktrees should be pruned');

      // Protected worktrees and their branches remain completely intact on disk.
      assert.equal(fs.existsSync(killedCommitted.worktreeDir), true, 'killed unmerged worktree must be retained');
      assert.equal(fs.existsSync(closedDirty.worktreeDir), true, 'closed dirty worktree must be retained');
      assert.equal(fs.existsSync(killedDirty.worktreeDir), true, 'killed dirty worktree must be retained');

      // Clean merged terminal worktrees are pruned as expected.
      assert.equal(fs.existsSync(killedClean.worktreeDir), false, 'clean killed worktree must be pruned');
      assert.equal(fs.existsSync(closedClean.worktreeDir), false, 'clean closed worktree must be pruned');

      const remainingBranches = (await listRefs(repoDir, 'refs/heads/leaf/')).sort();
      assert.deepEqual(remainingBranches, [
        'refs/heads/leaf/w-closed-dirty/head',
        'refs/heads/leaf/w-killed-dirty/head',
        'refs/heads/leaf/w-killed-unmerged/head',
      ]);

      // Verify the retained dirty file and commit content are untouched.
      assert.equal(
        fs.readFileSync(path.join(closedDirty.worktreeDir, 'uncommitted-notes.txt'), 'utf8'),
        'draft changes\n',
      );
      const aheadCount = await git(repoDir, ['rev-list', '--count', 'main..refs/heads/leaf/w-killed-unmerged/head']);
      assert.equal(aheadCount, '1');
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
