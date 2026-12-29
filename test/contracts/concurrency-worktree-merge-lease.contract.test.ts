import assert from 'node:assert/strict';
import { execFile as execFileCb, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  createWorktreeDriver,
  WriteScopeViolationError,
} from '../../packages/execd/src/worktree/driver.ts';
import { startKernel } from '../../packages/kernel/src/index.ts';

const execFile = promisify(execFileCb);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BIN_CTX = path.join(REPO_ROOT, 'packages/cli/bin/ctx');

interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await execFile('git', ['-C', cwd, ...args], {
    maxBuffer: 8 * 1024 * 1024,
  });
  return String(res.stdout ?? '').trim();
}

function runCtxBin(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string = REPO_ROOT,
): Promise<CmdResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN_CTX, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function initTempGitRepo(repoDir: string): Promise<void> {
  await fsp.mkdir(repoDir, { recursive: true });
  await execFile('git', ['init', '-q', '-b', 'main', repoDir]);
  await git(repoDir, ['config', 'user.email', 'contract@leaf.local']);
  await git(repoDir, ['config', 'user.name', 'Leaf Contract']);
  await fsp.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await fsp.mkdir(path.join(repoDir, 'docs'), { recursive: true });
  await fsp.writeFile(
    path.join(repoDir, 'src', 'config.ts'),
    [
      'export const VERSION = 1;',
      'export const MODE = "baseline";',
      'export const RETRIES = 3;',
      '',
    ].join('\n'),
  );
  await fsp.writeFile(path.join(repoDir, 'README.md'), '# Concurrency Contract Repo\n');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-q', '-m', 'initial commit']);
}

async function listWorktreePaths(repoDir: string): Promise<string[]> {
  const raw = await git(repoDir, ['worktree', 'list', '--porcelain']);
  return raw
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => fs.realpathSync(line.slice('worktree '.length).trim()));
}

describe('Zero-mock concurrency contract: Worktree isolation + native Git integration and actor cleanup', () => {
  it('1. spawns 3 concurrent disjoint git worktrees, edits in parallel, merges cleanly into main, and leaves 0 orphan worktrees', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-contract-wt-disjoint-'));
    const repoDir = path.join(tmpDir, 'repo');
    const worktreesDir = path.join(tmpDir, 'worktrees');
    const stateDbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    await fsp.mkdir(tracesDir, { recursive: true });
    await initTempGitRepo(repoDir);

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

    const env: NodeJS.ProcessEnv = {
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'root',
      LEAF_WORKTREE_BASE_DIR: worktreesDir,
    };

    try {
      kernel.db.raw
        .prepare(
          `INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at)
           VALUES ('root', 'root', 'root', 'idle', ?, ?)`,
        )
        .run(repoDir, Date.now());
      kernel.db.raw.prepare("INSERT INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I1', 1, 'Worktree cleanup', 'doing', 2, ?, ?)").run(Date.now(), Date.now());

      const workers = [
        { id: 'w1', scope: 'src/w1/**,docs/w1.md', srcFile: 'src/w1/mod.ts', docFile: 'docs/w1.md', val: 'alpha-1' },
        { id: 'w2', scope: 'src/w2/**,docs/w2.md', srcFile: 'src/w2/mod.ts', docFile: 'docs/w2.md', val: 'beta-2' },
        { id: 'w3', scope: 'src/w3/**,docs/w3.md', srcFile: 'src/w3/mod.ts', docFile: 'docs/w3.md', val: 'gamma-3' },
      ] as const;

      // Spawn all 3 real git worktrees concurrently via packages/cli/bin/ctx
      const spawnResults = await Promise.all(
        workers.map((w) =>
          runCtxBin(
            ['delegate', 'agy', '--issue', 'I1', `Disjoint work for ${w.id}`, '--id', w.id, '--worktree', '--worktree-glob', w.scope, '--json'],
            env,
            repoDir,
          ),
        ),
      );

      const spawned = spawnResults.map((res, idx) => {
        assert.equal(res.code, 0, `spawn ${workers[idx].id} failed: ${res.stderr}`);
        return JSON.parse(res.stdout) as {
          id: string;
          workDir: string;
          worktree: { branch: string; worktreePath: string; baseRepo: string; writeScope: string[] };
        };
      });

      const realRepoDir = fs.realpathSync(repoDir);
      const uniquePaths = new Set(spawned.map((s) => s.workDir));
      assert.equal(uniquePaths.size, 3, 'all 3 worktrees must have distinct directories');
      for (let i = 0; i < workers.length; i += 1) {
        assert.equal(spawned[i].id, workers[i].id);
        assert.equal(spawned[i].worktree.branch, `leaf/${workers[i].id}/head`);
        assert.equal(spawned[i].worktree.baseRepo, realRepoDir);
        assert.deepEqual(spawned[i].worktree.writeScope, workers[i].scope.split(','));
        assert.notEqual(spawned[i].workDir, realRepoDir);
        assert.equal(
          await git(spawned[i].workDir, ['rev-parse', '--abbrev-ref', 'HEAD']),
          `leaf/${workers[i].id}/head`,
        );
      }

      // Verify git reports main + 3 active worktrees (4 total)
      const listedBefore = await listWorktreePaths(repoDir);
      assert.equal(listedBefore.length, 4, `expected 4 worktrees (main + 3), got ${listedBefore.length}`);

      // Verify real WorktreeDriver writeScope enforcement across sibling scopes
      const driver = createWorktreeDriver('git', worktreesDir);
      for (let i = 0; i < workers.length; i += 1) {
        const w = workers[i];
        const wtRoot = spawned[i].workDir;
        const allowedScopes = [`src/${w.id}`, `docs/${w.id}.md`];
        assert.ok(driver.assertWithinWriteScope(wtRoot, w.srcFile, allowedScopes));
        const other = workers[(i + 1) % workers.length];
        assert.throws(
          () => driver.assertWithinWriteScope(wtRoot, other.srcFile, allowedScopes),
          WriteScopeViolationError,
        );
        assert.throws(
          () => driver.assertWithinWriteScope(wtRoot, '../escape.ts', allowedScopes),
          WriteScopeViolationError,
        );
      }

      // Write and commit disjoint files in parallel across all 3 worktrees
      await Promise.all(
        workers.map(async (w, idx) => {
          const wtDir = spawned[idx].workDir;
          const srcAbs = path.join(wtDir, w.srcFile);
          const docAbs = path.join(wtDir, w.docFile);
          await fsp.mkdir(path.dirname(srcAbs), { recursive: true });
          await fsp.mkdir(path.dirname(docAbs), { recursive: true });
          await fsp.writeFile(srcAbs, `export const ${w.id} = ${JSON.stringify(w.val)};\n`);
          await fsp.writeFile(docAbs, `# ${w.id}\nvalue=${w.val}\n`);
          await git(wtDir, ['add', w.srcFile, w.docFile]);
          await git(wtDir, ['commit', '-q', '-m', `feat(${w.id}): add disjoint files`]);
        }),
      );

      // Verify zero cross-contamination before merge
      for (let i = 0; i < workers.length; i += 1) {
        assert.equal(fs.existsSync(path.join(repoDir, workers[i].srcFile)), false);
        const siblingDir = spawned[(i + 1) % workers.length].workDir;
        assert.equal(fs.existsSync(path.join(siblingDir, workers[i].srcFile)), false);
      }

      // Integrate serially in the target checkout, then retire the workers in one batch.
      for (const worker of spawned) {
        await git(repoDir, ['merge', '--no-edit', worker.worktree.branch]);
      }
      const killed = await runCtxBin(['actor', 'kill', ...workers.map(w => w.id), '--json'], env, repoDir);
      assert.equal(killed.code, 0, killed.stderr);
      const { results } = JSON.parse(killed.stdout);
      assert.equal(results.length, workers.length);
      for (const result of results) {
        assert.equal(result.worktreeRemoved, true);
        assert.equal(result.branchDeleted, true);
      }

      // Verify all 3 disjoint edits landed cleanly with zero file stomp
      for (const w of workers) {
        assert.equal(
          await fsp.readFile(path.join(repoDir, w.srcFile), 'utf8'),
          `export const ${w.id} = ${JSON.stringify(w.val)};\n`,
        );
        assert.equal(
          await fsp.readFile(path.join(repoDir, w.docFile), 'utf8'),
          `# ${w.id}\nvalue=${w.val}\n`,
        );
      }

      // Verify zero git index corruption, clean working tree, intact object DB
      assert.equal(await git(repoDir, ['status', '--porcelain']), '');
      await git(repoDir, ['fsck', '--no-progress']);

      // Verify 0 orphan worktrees and 0 leftover managed branches
      for (const s of spawned) {
        assert.equal(fs.existsSync(s.workDir), false, `worktree dir ${s.workDir} should be removed`);
      }
      const listedAfter = await listWorktreePaths(repoDir);
      assert.deepEqual(listedAfter, [realRepoDir], 'only main repo should remain in git worktree list');
      assert.equal(await git(repoDir, ['branch', '--list', 'leaf/*']), '');
    } finally {
      await kernel.stop();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('2. detects conflicting concurrent worktrees on same lines, rolls back main cleanly, and preserves worker B branch/commits intact', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-contract-wt-conflict-'));
    const repoDir = path.join(tmpDir, 'repo');
    const worktreesDir = path.join(tmpDir, 'worktrees');
    const stateDbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    await fsp.mkdir(tracesDir, { recursive: true });
    await initTempGitRepo(repoDir);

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

    const env: NodeJS.ProcessEnv = {
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'root',
      LEAF_WORKTREE_BASE_DIR: worktreesDir,
    };

    try {
      kernel.db.raw
        .prepare(
          `INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at)
           VALUES ('root', 'root', 'root', 'idle', ?, ?)`,
        )
        .run(repoDir, Date.now());
      kernel.db.raw.prepare("INSERT INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I1', 1, 'Worktree cleanup', 'doing', 2, ?, ?)").run(Date.now(), Date.now());

      // Concurrently spawn 2 real git worktrees from the same base commit
      const [spawnA, spawnB] = await Promise.all([
        runCtxBin(
          ['delegate', 'agy', '--issue', 'I1', 'Worker A config update', '--id', 'worker-a', '--worktree', '--worktree-glob', 'src/config.ts', '--json'],
          env,
          repoDir,
        ),
        runCtxBin(
          ['delegate', 'agy', '--issue', 'I1', 'Worker B config update', '--id', 'worker-b', '--worktree', '--worktree-glob', 'src/config.ts', '--json'],
          env,
          repoDir,
        ),
      ]);
      assert.equal(spawnA.code, 0, spawnA.stderr);
      assert.equal(spawnB.code, 0, spawnB.stderr);

      const workerA = JSON.parse(spawnA.stdout) as { workDir: string; worktree: { branch: string; writeScope: string[] } };
      const workerB = JSON.parse(spawnB.stdout) as { workDir: string; worktree: { branch: string; writeScope: string[] } };
      assert.deepEqual(workerA.worktree.writeScope, ['src/config.ts']);
      assert.deepEqual(workerB.worktree.writeScope, ['src/config.ts']);

      const contentA = [
        'export const VERSION = 10;',
        'export const MODE = "worker-a-production";',
        'export const RETRIES = 5;',
        '',
      ].join('\n');
      const contentB = [
        'export const VERSION = 20;',
        'export const MODE = "worker-b-canary";',
        'export const RETRIES = 9;',
        '',
      ].join('\n');

      // Both workers edit the EXACT same lines of src/config.ts concurrently and commit
      await Promise.all([
        (async () => {
          await fsp.writeFile(path.join(workerA.workDir, 'src', 'config.ts'), contentA);
          await git(workerA.workDir, ['add', 'src/config.ts']);
          await git(workerA.workDir, ['commit', '-q', '-m', 'worker-a: update config']);
        })(),
        (async () => {
          await fsp.writeFile(path.join(workerB.workDir, 'src', 'config.ts'), contentB);
          await git(workerB.workDir, ['add', 'src/config.ts']);
          await git(workerB.workDir, ['commit', '-q', '-m', 'worker-b: update config']);
        })(),
      ]);

      const workerBCommitBefore = await git(workerB.workDir, ['rev-parse', 'HEAD']);

      // Merge worker-a into main -> must succeed cleanly
      await git(repoDir, ['merge', '--ff-only', workerA.worktree.branch]);
      assert.equal(await fsp.readFile(path.join(repoDir, 'src', 'config.ts'), 'utf8'), contentA);
      assert.equal(await git(repoDir, ['status', '--porcelain']), '');

      const mainHeadAfterA = await git(repoDir, ['rev-parse', 'HEAD']);

      await assert.rejects(git(repoDir, ['merge', '--no-edit', workerB.worktree.branch]));
      assert.equal(await git(repoDir, ['diff', '--name-only', '--diff-filter=U']), 'src/config.ts');
      await git(repoDir, ['merge', '--abort']);

      // Clean rollback proof on main: zero dirty files, zero staged index entries, no MERGE_HEAD
      assert.equal(await git(repoDir, ['status', '--porcelain']), '');
      assert.equal(await git(repoDir, ['diff']), '');
      assert.equal(await git(repoDir, ['diff', '--cached']), '');
      assert.equal(await git(repoDir, ['rev-parse', 'HEAD']), mainHeadAfterA);
      assert.equal(fs.existsSync(path.join(repoDir, '.git', 'MERGE_HEAD')), false);

      const mainConfigAfter = await fsp.readFile(path.join(repoDir, 'src', 'config.ts'), 'utf8');
      assert.equal(mainConfigAfter, contentA, 'main src/config.ts must remain intact at worker-a state');
      assert.doesNotMatch(mainConfigAfter, /<<<<<<<|=======|>>>>>>>/);

      // Worker B's branch, commits, and worktree MUST remain intact for manual resolution
      assert.equal(fs.existsSync(workerB.workDir), true, 'worker-b worktree must remain intact after conflict');
      assert.equal(
        await git(repoDir, ['rev-parse', 'refs/heads/leaf/worker-b/head']),
        workerBCommitBefore,
        'worker-b branch commit SHA must be preserved',
      );
      assert.equal(
        await fsp.readFile(path.join(workerB.workDir, 'src', 'config.ts'), 'utf8'),
        contentB,
        'worker-b edits must remain intact',
      );
      assert.equal(await git(workerB.workDir, ['status', '--porcelain']), '');

      // Batch cleanup must name the preserved branch and remove only the merged one.
      const killed = await runCtxBin(['actor', 'kill', 'worker-a', 'worker-b'], env, repoDir);
      assert.equal(killed.code, 0, killed.stderr);
      assert.match(killed.stdout, /preserved unmerged branch leaf\/worker-b\/head/);
      assert.deepEqual(await listWorktreePaths(repoDir), [fs.realpathSync(repoDir)]);
      assert.equal(await git(repoDir, ['branch', '--list', 'leaf/*', '--format=%(refname:short)']), workerB.worktree.branch);
      assert.equal(await git(repoDir, ['rev-parse', workerB.worktree.branch]), workerBCommitBefore);
    } finally {
      await kernel.stop();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
