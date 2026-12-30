import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { git } from './helpers/git.ts';
import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { runGit } from '../../execd/src/index.ts';
import { startKernel } from '../../kernel/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';

const execFile = promisify(execFileCb);

function findBlobPayloadsWithPrefix(prefixHex: string, count: number): string[] {
  const found: string[] = [];
  for (let i = 0; found.length < count; i += 1) {
    const body = `gc-auto-probe-${i}\n`;
    const header = `blob ${Buffer.byteLength(body)}\0`;
    const sha = crypto.createHash('sha1').update(header).update(body).digest('hex');
    if (sha.startsWith(prefixHex)) {
      found.push(body);
    }
  }
  return found;
}

describe('worktree provisioning preserves repo gc.auto while Leaf git commands pass -c gc.auto=0', () => {
  it('leaves user repo gc.auto untouched while Leaf git commands suppress auto-gc per invocation', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-merge-gc-'));
    const repoDir = path.join(tmpDir, 'repo');
    const worktreesDir = path.join(tmpDir, 'worktrees');
    const stateDbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    await fsp.mkdir(repoDir, { recursive: true });
    await fsp.mkdir(tracesDir, { recursive: true });

    await execFile('git', ['init', '-q', '-b', 'main', repoDir]);
    await git(repoDir, ['config', 'user.email', 'test@leaf.local']);
    await git(repoDir, ['config', 'user.name', 'Leaf Test']);
    // Configure gc.auto=1 + gc.autoDetach=false so an unprotected git command would synchronously pack/prune loose refs.
    await git(repoDir, ['config', 'gc.auto', '1']);
    await git(repoDir, ['config', 'gc.autoDetach', 'false']);
    await fsp.writeFile(path.join(repoDir, 'README.md'), '# Repo\n');
    await git(repoDir, ['add', 'README.md']);
    await git(repoDir, ['commit', '-q', '-m', 'init']);

    // Create a loose sibling ref under refs/heads/leaf/
    await git(repoDir, ['branch', 'leaf/sibling-loose']);
    const siblingLooseRefPath = path.join(repoDir, '.git', 'refs', 'heads', 'leaf', 'sibling-loose');
    assert.equal(fs.existsSync(siblingLooseRefPath), true);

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

    const env: Record<string, string> = {
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'root',
      LEAF_WORKTREE_BASE_DIR: worktreesDir,
    };

    try {
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'root', 'idle', ?, ?)`)
        .run(repoDir, Date.now());
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I1', 1, 'GC auto merge test', 'doing', 2, ?, ?)`)
        .run(Date.now(), Date.now());

      const delRes = await runCtxMain(
        ['delegate', 'agy', 'Work on feature', '--issue', 'I1', '--id', 'w-gc-test', '--worktree', '--json'],
        { cwd: repoDir, env: cleanCtxTestEnv(env) },
      );
      assert.equal(delRes.exitCode, 0, delRes.stderr);
      const delData = JSON.parse(delRes.stdout) as { worktree: { branch: string }; workDir: string };
      // User repo's `.git/config` gc.auto MUST remain untouched (never permanently overwritten to 0).
      assert.equal(await git(repoDir, ['config', '--local', '--get', 'gc.auto']), '1');

      await fsp.writeFile(path.join(delData.workDir, 'worker.txt'), 'hello\n');
      await git(delData.workDir, ['add', 'worker.txt']);
      await git(delData.workDir, ['commit', '-q', '-m', 'worker change']);

      // Advance main so `git merge` performs a true non-fast-forward merge commit (which invokes git gc --auto unless `-c gc.auto=0` is passed).
      await fsp.writeFile(path.join(repoDir, 'main-only.txt'), 'main\n');
      await git(repoDir, ['add', 'main-only.txt']);
      await git(repoDir, ['commit', '-q', '-m', 'main advance']);

      // Plant 2 loose objects in objects/17/ so git's `too_many_loose_objects()` exceeds gc.auto=1 threshold (ceil(1/256)=1).
      for (const payload of findBlobPayloadsWithPrefix('17', 2)) {
        const tmpObj = path.join(tmpDir, 'obj-input.txt');
        await fsp.writeFile(tmpObj, payload);
        await git(repoDir, ['hash-object', '-w', tmpObj]);
      }
      assert.ok(
        fs.readdirSync(path.join(repoDir, '.git', 'objects', '17')).length >= 2,
        'expected >= 2 loose objects in objects/17 to trip gc.auto=1',
      );

      // Leaf's own `runGit` injects per-command `-c gc.auto=0` so loose sibling refs stay unpruned
      // without mutating the user's `.git/config`.
      await runGit(repoDir, ['merge', '--no-edit', delData.worktree.branch], { safeDirectory: true });
      assert.equal(await fsp.readFile(path.join(repoDir, 'worker.txt'), 'utf8'), 'hello\n');
      assert.equal(
        fs.existsSync(siblingLooseRefPath),
        true,
        'Leaf per-command -c gc.auto=0 must prevent packing/pruning loose sibling refs even when repo gc.auto=1',
      );
      assert.equal(await git(repoDir, ['config', '--local', '--get', 'gc.auto']), '1');
    } finally {
      await kernel.stop();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles parallel worker delegations without mutating .git/config or tripping .git/config.lock races', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-concurrent-gc-lock-'));
    const repoDir = path.join(tmpDir, 'repo');
    const worktreesDir = path.join(tmpDir, 'worktrees');
    const stateDbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    await fsp.mkdir(repoDir, { recursive: true });
    await fsp.mkdir(tracesDir, { recursive: true });

    await execFile('git', ['init', '-q', '-b', 'main', repoDir]);
    await git(repoDir, ['config', 'user.email', 'test@leaf.local']);
    await git(repoDir, ['config', 'user.name', 'Leaf Test']);
    await git(repoDir, ['config', 'gc.auto', '1']);
    await fsp.writeFile(path.join(repoDir, 'README.md'), '# Concurrent GC Lock\n');
    await git(repoDir, ['add', 'README.md']);
    await git(repoDir, ['commit', '-q', '-m', 'init']);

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

    const env: Record<string, string> = {
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'root',
      LEAF_WORKTREE_BASE_DIR: worktreesDir,
    };

    try {
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'root', 'idle', ?, ?)`)
        .run(repoDir, Date.now());
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I1', 1, 'Concurrent gc lock', 'doing', 2, ?, ?)`)
        .run(Date.now(), Date.now());

      const workers = 12;
      const results = await Promise.all(
        Array.from({ length: workers }, (_, i) =>
          runCtxMain(
            ['delegate', 'agy', `Parallel task ${i}`, '--issue', 'I1', '--id', `w-conc-gc-${i}`, '--worktree', '--json'],
            { cwd: repoDir, env: cleanCtxTestEnv(env) },
          ),
        ),
      );
      for (const res of results) {
        assert.equal(res.exitCode, 0, res.stderr);
        assert.doesNotMatch(res.stderr, /config\.lock/);
      }
      assert.equal(await git(repoDir, ['config', '--local', '--get', 'gc.auto']), '1');
    } finally {
      await kernel.stop();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
