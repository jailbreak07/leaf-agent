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
import { HostTurnExecutor } from '../src/host-turn-executor.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  BoundaryClient,
  ReadOnlyLocalStore,
  startWorktreeGcCoordinator,
} from '../src/index.ts';
import { collectAuthoritativeActiveWorktrees } from '../src/worktree-gc-coordinator.ts';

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

  it('protects recoverable issue sessions and idle archives across WorktreeGcCoordinator scans and reclaims after archiving or unbinding', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-session-wt-gc-'));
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
      const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const makeWt = async (id: string) => {
        const branch = `leaf/${id}/head`;
        const wt = await driver.create({ sourceDir: repoDir, id, branch });
        await backdateTree(wt.worktreeDir, oldTime);
        return { id, branch, dir: wt.worktreeDir };
      };
      const leadExited = await makeWt('w-lead-exited');
      const candClosed = await makeWt('w-cand-closed');
      const idleArchived = await makeWt('w-idle-archived');
      const leadKilled = await makeWt('w-lead-killed');
      const helperExited = await makeWt('w-helper-exited');

      await boundaryClient.upsertActor({ id: 'root', kind: 'root', name: 'Root', status: 'idle', workDir: repoDir });
      const register = async (wt: { id: string; branch: string; dir: string }, status: 'exited' | 'closed' | 'killed') => {
        await boundaryClient.upsertActor({
          id: wt.id,
          kind: 'worker',
          name: wt.id,
          parentId: 'root',
          status,
          workDir: wt.dir,
          workspace: { kind: 'worktree', id: wt.id, root: wt.dir, repo: repoDir, branch: wt.branch, writeScope: ['.'] },
        });
      };
      await register(leadExited, 'exited');
      await register(candClosed, 'closed');
      await register(idleArchived, 'closed');
      await register(leadKilled, 'killed');
      await register(helperExited, 'exited');

      const now = Date.now();
      const bindSession = db.raw.prepare(
        `INSERT INTO actor_issue_sessions (actor_id, issue_id, role, bound_work_dir, created_at)
         VALUES (?, 'issue-1', ?, ?, ?)`,
      );
      bindSession.run(leadExited.id, 'lead', leadExited.dir, now);
      bindSession.run(candClosed.id, 'candidate', candClosed.dir, now);
      bindSession.run(leadKilled.id, 'lead', leadKilled.dir, now);
      bindSession.run(helperExited.id, 'helper', helperExited.dir, now);
      db.raw.prepare('INSERT INTO idle_worker_archives (actor_id, closed_at) VALUES (?, ?)').run(idleArchived.id, now);

      const snap = await collectAuthoritativeActiveWorktrees({ client: boundaryClient, store: roStore });
      assert.equal(snap.ok, true);
      if (snap.ok) {
        for (const kept of [leadExited, candClosed, idleArchived]) {
          assert.ok(snap.activeWorktrees.includes(kept.dir), `snapshot must protect ${kept.id} dir`);
          assert.ok(snap.activeActorIds.includes(kept.id), `snapshot must protect ${kept.id} id`);
          assert.ok(snap.activeBranches.includes(kept.branch), `snapshot must protect ${kept.branch}`);
        }
        for (const drop of [leadKilled, helperExited]) {
          assert.ok(!snap.activeWorktrees.includes(drop.dir), `snapshot must not protect ${drop.id} dir`);
          assert.ok(!snap.activeActorIds.includes(drop.id), `snapshot must not protect ${drop.id} id`);
          assert.ok(!snap.activeBranches.includes(drop.branch), `snapshot must not protect ${drop.branch}`);
        }
      }

      const coordinator = startWorktreeGcCoordinator({
        client: boundaryClient,
        store: roStore,
        execdClient,
        runnerId: 'runner-1',
        intervalMs: 0,
        baseDir,
        minAgeMs: 30 * 60 * 1000,
      });

      const first = await coordinator.runOnce();
      assert.equal(first.ran, true);
      assert.ok(first.report);
      assert.equal(first.report.errors.length, 0, JSON.stringify(first.report.errors));
      assert.equal(first.report.pruned.length, 2);
      assert.equal(first.report.skippedActive.length, 3);
      for (const kept of [leadExited, candClosed, idleArchived]) {
        assert.equal(fs.existsSync(kept.dir), true, `first pass must keep ${kept.id}`);
      }
      for (const drop of [leadKilled, helperExited]) {
        assert.equal(fs.existsSync(drop.dir), false, `first pass must prune ${drop.id}`);
      }
      assert.deepEqual((await listRefs(repoDir, 'refs/heads/leaf/')).sort(), [
        `refs/heads/${candClosed.branch}`,
        `refs/heads/${idleArchived.branch}`,
        `refs/heads/${leadExited.branch}`,
      ]);

      // Archive lead, unbind candidate, and clear idle archive -> second pass reclaims all three.
      db.raw.prepare("UPDATE actor_issue_sessions SET role = 'archived' WHERE actor_id = ?").run(leadExited.id);
      db.raw.prepare('DELETE FROM actor_issue_sessions WHERE actor_id = ?').run(candClosed.id);
      db.raw.prepare('DELETE FROM idle_worker_archives WHERE actor_id = ?').run(idleArchived.id);

      const second = await coordinator.runOnce();
      coordinator.stop();
      assert.equal(second.ran, true);
      assert.ok(second.report);
      assert.equal(second.report.errors.length, 0, JSON.stringify(second.report.errors));
      assert.equal(second.report.pruned.length, 3);
      for (const released of [leadExited, candClosed, idleArchived]) {
        assert.equal(fs.existsSync(released.dir), false, `second pass must prune ${released.id}`);
      }
      assert.deepEqual(await listRefs(repoDir, 'refs/heads/leaf/'), []);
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

it('detaches only finished clean merged workers and restores their exact checkout on a leased follow-up', async t => {
  const k = await createTestKernel('leaf-rebind-', { idleSweepIntervalMs: 0 });
  t.after(k.cleanup);
  const repo = path.join(k.dir, 'repo');
  const baseDir = path.join(k.dir, 'xwt');
  const socketPath = path.join(k.dir, 'execd.sock');
  const env = { LEAF_DATA_DIR: k.dir, LEAF_WORKTREE_BASE_DIR: baseDir };
  const execd = createExecdDaemon({
    socketPath, sandboxMode: 'local', worktreeGc: { baseDir }, worktreeGcIntervalMs: 0, log: () => {},
  });
  const execdClient = createExecdClient({ socketPath });
  const events: unknown[] = [];
  const gc = startWorktreeGcCoordinator({
    runnerId: 'local', store: k.store, client: k.client, execdClient, intervalMs: 0, baseDir, env,
    minAgeMs: 0, emit: e => events.push(e),
  });
  const id = 'w-rebind';
  const branch = `leaf/${id}/head`;
  const root = path.join(baseDir, id);
  let calls = 0;
  const host = await HostTurnExecutor.create({
    runTurn: runFixtureTurn,
    dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath, env,
    idleSweepIntervalMs: 0, workerId: 'local', provider: {
      kind: 'mock', async generate() {
        calls++;
        assert.equal(await git(root, ['branch', '--show-current']), branch);
        assert.equal(await fsp.readFile(path.join(root, 'README.md'), 'utf8'), 'merged');
        return { text: 'done', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
      },
    },
  });
  try {
    await execd.start();
    await host.connect();
    await initRealGitRepo(repo);
    const driver = createWorktreeDriver('git', baseDir);
    const baseOid = await git(repo, ['rev-parse', 'HEAD']);
    await driver.create({ sourceDir: repo, id, branch });
    const workspace = { kind: 'worktree' as const, id, repo, root, branch, writeScope: ['README.md'], baseOid };
    await k.client.upsertActor({ id: 'root', kind: 'root', name: 'Root' });
    const issue = await k.client.createIssue({ title: 'implementation' });
    const other = await k.client.createIssue({ title: 'review' });
    await k.client.upsertActor({ id, name: id, kind: 'worker', model: 'mock/leaf-agent', parentId: 'root',
      workDir: root, workspace, issueId: issue.id });
    const db = k.db.raw;
    db.prepare("UPDATE issues SET status = 'done' WHERE id = ?").run(issue.id);
    db.prepare('INSERT INTO actor_issues VALUES (?, ?, 1)').run(id, other.id);
    const scan = async (dryRun = false) => {
      events.length = 0;
      const result = await gc.runOnce({ dryRun });
      assert.equal(result.ran, true, JSON.stringify(events));
      return fs.existsSync(root);
    };
    assert.equal(await scan(), true, 'secondary issue still open');
    db.prepare("UPDATE issues SET status = 'cancelled' WHERE id = ?").run(other.id);
    await fsp.writeFile(path.join(root, 'README.md'), 'merged');
    assert.equal(await scan(), true, 'dirty');
    await git(root, ['commit', '-am', 'worker change']);
    assert.equal(await scan(), true, 'unmerged');
    await git(repo, ['merge', '--ff-only', branch]);
    const oid = await git(repo, ['rev-parse', 'HEAD']);
    await fsp.writeFile(path.join(repo, 'README.md'), 'later');
    await git(repo, ['commit', '-am', 'later change']);
    await fsp.writeFile(path.join(root, 'scratch'), 'draft');
    assert.equal(await scan(), true, 'untracked');
    await fsp.unlink(path.join(root, 'scratch'));
    await k.client.request({ op: 'worktree_lease.acquire', nodeId: 'local', actorId: id,
      worktreePath: root, branch, leaseId: 'lease-protect' });
    assert.equal(await scan(), true, 'active lease');
    db.prepare("UPDATE worktree_leases SET status = 'waiting_node' WHERE actor_id = ?").run(id);
    assert.equal(await scan(), true, 'waiting node lease');
    db.prepare("UPDATE worktree_leases SET status = 'released' WHERE actor_id = ?").run(id);
    assert.equal(await scan(true), true, 'dry run');
    assert.equal(await scan(), false, JSON.stringify(events));
    assert.equal(k.store.actors.get(id)?.status, 'idle');
    assert.equal(JSON.parse(k.store.actors.get(id)!.detachedWorkspaceJson!).detachedHead, oid);
    const followUp = async () => {
      await k.client.postInbox({ senderId: 'root', targetActorId: id, kind: 'message', payload: { body: 'continue' } });
      return (await host.executeTurn({ actorId: id, sessionId: 'worker-session' })).summary;
    };
    await host.workerLifecycle.closeWorker(id, { reason: 'actor_closed' });
    const summary = await followUp();
    assert.notEqual(host.workerLifecycle.get(id)?.state, 'closed');
    assert.equal(summary.status, 'completed', summary.reason);
    assert.equal(calls, 1);
    assert.equal(k.store.actors.get(id)?.detachedWorkspaceJson, undefined);
    assert.deepEqual(k.store.actors.get(id)?.workspace, workspace);
    assert.equal(await git(root, ['rev-parse', 'HEAD']), oid);
    assert.equal(await scan(), false, JSON.stringify(events));
    await fsp.rename(repo, repo + '-moved');
    const failure = await followUp();
    assert.match(failure.reason ?? '', /Restore repository/);
    assert.equal(k.store.actors.get(id)?.status, 'held');
    assert.equal(calls, 1);
    assert.equal(fs.existsSync(root), false);
    await fsp.rename(repo + '-moved', repo);
    await k.client.request({ op: 'actor.resume', actorId: id });
    const retry = await host.executeTurn({ actorId: id, sessionId: 'worker-retry' });
    assert.equal(retry.summary.status, 'completed', retry.summary.reason);
    assert.equal(calls, 2);
  } finally {
    gc.stop();
    await host.close();
    await execdClient.close();
    await execd.close();
  }
});
