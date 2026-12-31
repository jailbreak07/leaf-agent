import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createWorktreeDriver, runGit } from '../../execd/src/index.ts';
import { startKernel, type KernelRuntime } from '../../kernel/src/index.ts';
import {
  cleanupActorWorktree,
  lookupActorWorktreeMeta,
  provisionActorWorktree,
  withProvisionedWorktree,
} from '../src/ctx/worktree-lifecycle.ts';
import { loadCtxEnv, parseCliArgs, type CtxEnv } from '../src/ctx/env.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { git, initTempGitRepo } from './helpers/git.ts';
import { runCtx } from './helpers/stdio.ts';

async function startLocalKernel(opts: {
  stateDbPath: string;
  tracesDir: string;
  socketPath: string;
  commandWorktreeRoot: string;
}): Promise<KernelRuntime> {
  return await startKernel(
    {
      ...opts,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    },
    cleanCtxTestEnv({ LEAF_SANDBOX_MODE: 'local' }),
  );
}

interface WorktreeKernelFixture {
  tmpDir: string;
  repoDir: string;
  worktreesDir: string;
  stateDbPath: string;
  tracesDir: string;
  socketPath: string;
  kernel: KernelRuntime;
  env: Record<string, string>;
  close: () => Promise<void>;
}

async function createWorktreeKernelFixture(opts: {
  prefix: string;
  worktreesRel?: string;
  initGit?: boolean;
  files?: Record<string, string>;
  commitMessage?: string;
  issues?: ReadonlyArray<readonly [id: string, num: number, title: string, priority?: number]>;
}): Promise<WorktreeKernelFixture> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), opts.prefix));
  const repoDir = path.join(tmpDir, 'repo');
  const worktreesDir = path.join(tmpDir, ...(opts.worktreesRel ? opts.worktreesRel.split('/') : ['worktrees']));
  const stateDbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const socketPath = path.join(tmpDir, 'kernel.sock');
  await fsp.mkdir(tracesDir, { recursive: true });
  await fsp.mkdir(worktreesDir, { recursive: true });
  if (opts.initGit !== false) {
    await initTempGitRepo(repoDir, {
      ...(opts.files ? { files: opts.files } : {}),
      ...(opts.commitMessage ? { commitMessage: opts.commitMessage } : {}),
    });
  } else {
    await fsp.mkdir(repoDir, { recursive: true });
  }

  const kernel = await startLocalKernel({ stateDbPath, tracesDir, socketPath, commandWorktreeRoot: repoDir });
  const now = Date.now();
  kernel.db.raw
    .prepare(`INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'root', 'idle', ?, ?)`)
    .run(repoDir, now);
  for (const [id, num, title, priority] of opts.issues ?? []) {
    kernel.db.raw
      .prepare(`INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES (?, ?, ?, 'doing', ?, ?, ?)`)
      .run(id, num, title, priority ?? 2, now, now);
  }

  const env: Record<string, string> = {
    LEAF_KERNEL_SOCK: socketPath,
    LEAF_STATE_DB: stateDbPath,
    LEAF_TRACES_DIR: tracesDir,
    LEAF_ACTOR_ID: 'root',
    LEAF_WORKTREE_BASE_DIR: worktreesDir,
  };

  return {
    tmpDir,
    repoDir,
    worktreesDir,
    stateDbPath,
    tracesDir,
    socketPath,
    kernel,
    env,
    async close() {
      await kernel.stop().catch(() => {});
      await fsp.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('CLI lookupActorWorktreeMeta & ctx actor kill borrowed/read-only worktree ownership fence', () => {
  it('returns null for read-only reviewers, non-worktree borrowed workers, and external manual worktrees; ctx actor kill preserves author worktree while still resolving owned worktrees after inbox GC', async () => {
    const fx = await createWorktreeKernelFixture({
      prefix: 'leaf-i3595-cli-ownership-',
      worktreesRel: 'xwt/leaf-vnext',
      files: { 'src/index.ts': 'export const version = 1;\n' },
      commitMessage: 'initial commit',
      issues: [['I3595', 3595, 'Worktree ownership test']],
    });
    const manualWtDir = path.join(fx.tmpDir, 'manual-external-wt');

    try {
      const authorSpawn = await runCtx(
        ['delegate', 'agy', 'Implement feature in isolated worktree', '--issue', 'I3595', '--id', 'del-sim-author', '--worktree', '--worktree-glob', 'src/**', '--json'],
        fx.env,
        fx.repoDir,
      );
      assert.equal(authorSpawn.code, 0, authorSpawn.stderr);
      const author = JSON.parse(authorSpawn.stdout) as {
        id: string;
        workDir: string;
        worktree: { branch: string; worktreePath: string; baseRepo: string; writeScope: string[] };
      };
      assert.deepEqual(author.worktree.writeScope, ['src/**']);
      const authorWtPath = author.worktree.worktreePath;
      const authorDraftFile = path.join(authorWtPath, 'src', 'wip-author.ts');
      await fsp.writeFile(authorDraftFile, 'export const authorWork = "must-not-be-deleted";\n');

      const reviewerSpawn = await runCtx(
        ['delegate', 'agy', 'Adversarial review of author worktree', '--issue', 'I3595', '--id', 'del-sim-reviewer', '--work-dir', authorWtPath, '--json'],
        fx.env,
        fx.repoDir,
      );
      assert.equal(reviewerSpawn.code, 1, 'ctx delegate must block borrowing another actor worktree');
      assert.match(reviewerSpawn.stderr, /Refusing to bind --work-dir.*managed worktree/);

      const borrowedWorkerSpawn = await runCtx(
        ['delegate', 'agy', 'Inspect author build artifacts', '--issue', 'I3595', '--id', 'w-borrowed-nonwt', '--work-dir', authorWtPath, '--json'],
        fx.env,
        fx.repoDir,
      );
      assert.equal(borrowedWorkerSpawn.code, 1, 'ctx delegate must block borrowing another actor worktree');
      assert.match(borrowedWorkerSpawn.stderr, /Refusing to bind --work-dir.*managed worktree/);

      const seedLegacyActor = fx.kernel.db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, workspace_json, issue_id, updated_at)
         VALUES (?, 'worker', ?, 'root', 'idle', ?, ?, ?, ?)`,
      );
      const now = Date.now();
      seedLegacyActor.run('del-sim-reviewer', 'agy:del-sim-reviewer', authorWtPath, JSON.stringify({ kind: 'dir', root: authorWtPath }), 'I3595', now);
      seedLegacyActor.run('w-borrowed-nonwt', 'w-borrowed-nonwt', authorWtPath, JSON.stringify({ kind: 'dir', root: authorWtPath }), null, now);

      await git(fx.repoDir, ['worktree', 'add', '-b', 'feat/manual-branch', manualWtDir, 'HEAD']);
      const manualFile = path.join(manualWtDir, 'manual-notes.txt');
      await fsp.writeFile(manualFile, 'manual user worktree must survive\n');
      const manualActorSpawn = await runCtx(
        ['delegate', 'agy', 'Use manual worktree', '--issue', 'I3595', '--id', 'w-manual-borrower', '--work-dir', manualWtDir, '--json'],
        fx.env,
        fx.repoDir,
      );
      assert.equal(manualActorSpawn.code, 0, manualActorSpawn.stderr);

      const symlinkAliasPath = path.join(fx.worktreesDir, 'w-symlink-alias');
      await fsp.symlink(authorWtPath, symlinkAliasPath);
      const symlinkActorSpawn = await runCtx(
        ['delegate', 'agy', 'Borrow via symlink alias', '--issue', 'I3595', '--id', 'w-symlink-alias', '--work-dir', symlinkAliasPath, '--json'],
        fx.env,
        fx.repoDir,
      );
      assert.equal(symlinkActorSpawn.code, 1, 'symlink alias to another actor worktree must be blocked');
      assert.match(symlinkActorSpawn.stderr, /Refusing to bind --work-dir.*managed worktree/);
      seedLegacyActor.run('w-symlink-alias', 'w-symlink-alias', symlinkAliasPath, JSON.stringify({ kind: 'dir', root: symlinkAliasPath }), null, now);

      const mainSubdir = path.join(fx.repoDir, 'packages', 'cli');
      const mainSubdirFile = path.join(mainSubdir, 'keep.ts');
      await fsp.mkdir(mainSubdir, { recursive: true });
      await fsp.writeFile(mainSubdirFile, 'export const mainRepoSubdir = true;\n');
      const subdirActorSpawn = await runCtx(
        ['delegate', 'agy', 'Run inside main repo subdir', '--issue', 'I3595', '--id', 'cli', '--work-dir', mainSubdir, '--json'],
        fx.env,
        fx.repoDir,
      );
      assert.equal(subdirActorSpawn.code, 0, subdirActorSpawn.stderr);

      const wtSubdir = path.join(authorWtPath, 'src', 'w-wt-subdir');
      await fsp.mkdir(wtSubdir, { recursive: true });
      await fsp.writeFile(path.join(wtSubdir, 'sub.ts'), 'export const wtSub = true;\n');
      const wtSubdirActorSpawn = await runCtx(
        ['delegate', 'agy', 'Run inside author worktree subdir', '--issue', 'I3595', '--id', 'w-wt-subdir', '--work-dir', wtSubdir, '--json'],
        fx.env,
        fx.repoDir,
      );
      assert.equal(wtSubdirActorSpawn.code, 1, 'subdirectory of another actor worktree must be blocked');
      assert.match(wtSubdirActorSpawn.stderr, /Refusing to bind --work-dir.*managed worktree/);
      seedLegacyActor.run('w-wt-subdir', 'w-wt-subdir', wtSubdir, JSON.stringify({ kind: 'dir', root: wtSubdir }), null, now);

      const ctxEnv = loadCtxEnv(cleanCtxTestEnv(fx.env), fx.repoDir);
      const authorMeta = await lookupActorWorktreeMeta('del-sim-author', ctxEnv);
      assert.ok(authorMeta, 'author must resolve its own worktree metadata');
      assert.equal(authorMeta.actorId, 'del-sim-author');
      assert.equal(authorMeta.branch, 'leaf/del-sim-author/head');
      assert.equal(fs.realpathSync(authorMeta.worktreePath), fs.realpathSync(authorWtPath));

      for (const nonOwner of ['del-sim-reviewer', 'w-borrowed-nonwt', 'w-manual-borrower', 'w-symlink-alias', 'cli', 'w-wt-subdir']) {
        assert.equal(await lookupActorWorktreeMeta(nonOwner, ctxEnv), null, `${nonOwner} must return null`);
      }

      assert.equal((await runCtx(['actor', 'kill', 'w-symlink-alias', '--json'], fx.env, fx.repoDir)).code, 0);
      assert.equal(fs.existsSync(authorWtPath), true);
      assert.equal(fs.existsSync(authorDraftFile), true);

      assert.equal((await runCtx(['actor', 'kill', 'cli', '--json'], fx.env, fx.repoDir)).code, 0);
      assert.equal(fs.existsSync(mainSubdirFile), true);

      assert.equal((await runCtx(['actor', 'kill', 'w-wt-subdir', '--json'], fx.env, fx.repoDir)).code, 0);
      assert.equal(fs.existsSync(path.join(wtSubdir, 'sub.ts')), true);

      const killReviewer = await runCtx(['actor', 'kill', 'del-sim-reviewer', '--delete-branch', '--json'], fx.env, fx.repoDir);
      assert.equal(killReviewer.code, 0, killReviewer.stderr);
      const killReviewerOut = JSON.parse(killReviewer.stdout) as { actorId: string; worktree?: unknown };
      assert.equal(killReviewerOut.actorId, 'del-sim-reviewer');
      assert.equal(killReviewerOut.worktree, undefined);
      assert.equal(fs.existsSync(authorWtPath), true);
      assert.equal(await fsp.readFile(authorDraftFile, 'utf8'), 'export const authorWork = "must-not-be-deleted";\n');
      assert.equal(
        await git(fx.repoDir, ['rev-parse', '--verify', 'refs/heads/leaf/del-sim-author/head']).then(() => true, () => false),
        true,
      );

      assert.equal((await runCtx(['actor', 'kill', 'w-borrowed-nonwt', '--json'], fx.env, fx.repoDir)).code, 0);
      assert.equal(fs.existsSync(authorWtPath), true);
      assert.equal(fs.existsSync(authorDraftFile), true);

      assert.equal((await runCtx(['actor', 'kill', 'w-manual-borrower', '--json'], fx.env, fx.repoDir)).code, 0);
      assert.equal(fs.existsSync(manualWtDir), true);
      assert.equal(fs.existsSync(manualFile), true);

      fx.kernel.db.raw.prepare(`DELETE FROM inbox WHERE target_actor_id = ?`).run('del-sim-author');
      const fallbackMeta = await lookupActorWorktreeMeta('del-sim-author', ctxEnv);
      assert.ok(fallbackMeta, 'owned worktree must still resolve via authoritative actors.workspace_json after inbox GC');
      assert.equal(fallbackMeta.actorId, 'del-sim-author');
      assert.equal(fallbackMeta.branch, 'leaf/del-sim-author/head');
      assert.equal(fs.realpathSync(fallbackMeta.worktreePath), fs.realpathSync(authorWtPath));
      assert.deepEqual(fallbackMeta.writeScope, ['src/**']);
    } finally {
      await fx.close();
    }
  });
  it('skills/issue/references/artifacts.md aligns with per-issue directory contract (deliverables/<issueId>/<slug>.html)', () => {
    const skillPath = path.resolve(import.meta.dirname, '../../../skills/issue/references/artifacts.md');
    const content = fs.readFileSync(skillPath, 'utf8');
    assert.ok(content.includes('<persistentWorkDir>/deliverables/<issueId>/<slug>.html'));
    assert.equal(content.includes('deliverables/<slug>-YYYY-MM-DD.html'), false);
  });
});

describe('worktree rollback preserves non-managed branches and cleans orphan worktrees', () => {
	// A normal checkout often has local drafts. They are reported and omitted while
	// the new worktree remains a clean snapshot of HEAD.
	it('creates from HEAD in a dirty source checkout and returns the omitted-file summary', async () => {
		const fx = await createGitRepoFixture();
		try {
			await fsp.writeFile(path.join(fx.repoDir, 'README.md'), '# local edit\n');
			await fsp.writeFile(path.join(fx.repoDir, 'draft.txt'), 'untracked draft\n');
			const meta = await provisionActorWorktree({
				actorId: 'w-dirty-source',
				sourceDir: fx.repoDir,
				rawWorktreeFlag: true,
				env: fx.ctxEnv.rawEnv,
			});
			assert.ok(meta);
			assert.equal(meta.sourceDirty?.length, 1);
			assert.deepEqual(meta.sourceDirty?.[0]?.files.sort(), ['README.md', 'draft.txt']);
			assert.equal(await fsp.readFile(path.join(meta.worktreePath, 'README.md'), 'utf8'), '# Rollback Test\n');
			assert.equal(fs.existsSync(path.join(meta.worktreePath, 'draft.txt')), false);
			await cleanupActorWorktree(meta, { deleteBranch: true, forceDeleteBranch: true });
		} finally {
			await fx.close();
		}
	});

  async function createGitRepoFixture(): Promise<{
    tmpDir: string;
    repoDir: string;
    worktreesDir: string;
    headOid: string;
    ctxEnv: CtxEnv;
    close: () => Promise<void>;
  }> {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i4349-wt-rollback-'));
    const repoDir = path.join(tmpDir, 'repo');
    const worktreesDir = path.join(tmpDir, 'worktrees');
    await fsp.mkdir(worktreesDir, { recursive: true });
    await initTempGitRepo(repoDir, { files: { 'README.md': '# Rollback Test\n' }, commitMessage: 'init' });
    const headOid = (await git(repoDir, ['rev-parse', 'HEAD'])).trim();
    const ctxEnv: CtxEnv = {
      stateDbPath: path.join(tmpDir, 'state.db'),
      tracesDir: path.join(tmpDir, 'traces'),
      socketPath: path.join(tmpDir, 'kernel.sock'),
      actorId: 'root',
      cwd: repoDir,
      rawEnv: cleanCtxTestEnv({ LEAF_WORKTREE_BASE_DIR: worktreesDir }),
    };
    return {
      tmpDir,
      repoDir,
      worktreesDir,
      headOid,
      ctxEnv,
      close: async () => { await fsp.rm(tmpDir, { recursive: true, force: true }); },
    };
  }

  async function branchExists(repoDir: string, branch: string): Promise<boolean> {
    try {
      await git(repoDir, ['rev-parse', '--verify', `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  }

  async function listWorktreePaths(repoDir: string): Promise<string[]> {
    const out = await git(repoDir, ['worktree', 'list', '--porcelain']);
    return out
      .split(/\r?\n/)
      .filter((line) => line.startsWith('worktree '))
      .map((line) => fs.realpathSync(line.slice('worktree '.length).trim()));
  }

  it('defaults to <dataDir>/worktrees even when delegated from a linked checkout without creating sibling .leaf-worktrees', async t => {
    const fx = await createGitRepoFixture();
    t.after(fx.close);
    const linked = path.join(fx.worktreesDir, 'linked');
    await git(fx.repoDir, ['worktree', 'add', '--detach', linked]);
    const dataDir = path.join(fx.tmpDir, 'leaf-data');
    await fsp.mkdir(dataDir, { recursive: true });
    const env = { ...fx.ctxEnv.rawEnv, LEAF_DATA_DIR: dataDir };
    delete env.LEAF_WORKTREE_BASE_DIR;
    const actorId = path.basename(fx.tmpDir);
    const meta = await provisionActorWorktree({ actorId, sourceDir: linked, rawWorktreeFlag: true, env });
    assert.ok(meta);
    try {
      assert.equal(meta.worktreePath, path.join(fs.realpathSync(dataDir), 'worktrees', actorId));
      assert.equal(fs.existsSync(path.join(fx.tmpDir, '.leaf-worktrees')), false);
      assert.equal(fs.statSync(meta.worktreePath).dev, fs.statSync(fx.repoDir).dev);
    } finally {
      await cleanupActorWorktree(meta, { deleteBranch: true, forceDeleteBranch: true });
    }
  });

  it('preserves active linked worktree HEAD without --base-ref and supports bare-repo linked worktrees', async t => {
    const fx = await createGitRepoFixture();
    t.after(fx.close);

    // 1. Standard repo with linked worktree ahead on a feature branch
    const mainHead = await git(fx.repoDir, ['rev-parse', 'HEAD']);
    const featureWt = path.join(fx.tmpDir, 'feature-linked-wt');
    await git(fx.repoDir, ['worktree', 'add', '-b', 'feature-x', featureWt]);
    await fsp.writeFile(path.join(featureWt, 'feature.txt'), 'from feature-x\n');
    await git(featureWt, ['add', 'feature.txt']);
    await git(featureWt, ['commit', '-qm', 'add feature.txt']);
    const featureHead = await git(featureWt, ['rev-parse', 'HEAD']);
    assert.notEqual(featureHead, mainHead);

    const dataDir = path.join(fx.tmpDir, 'leaf-data-linked');
    await fsp.mkdir(dataDir, { recursive: true });
    const env = { ...fx.ctxEnv.rawEnv, LEAF_DATA_DIR: dataDir };
    delete env.LEAF_WORKTREE_BASE_DIR;

    const featureMeta = await provisionActorWorktree({
      actorId: 'w-linked-feature',
      sourceDir: featureWt,
      rawWorktreeFlag: true,
      env,
    });
    assert.ok(featureMeta);
    try {
      assert.equal(featureMeta.baseOid, featureHead);
      assert.equal(fs.realpathSync(featureMeta.baseRepo), fs.realpathSync(featureWt));
      assert.equal(await git(featureMeta.worktreePath, ['rev-parse', 'HEAD']), featureHead);
      assert.equal(await fsp.readFile(path.join(featureMeta.worktreePath, 'feature.txt'), 'utf8'), 'from feature-x\n');
    } finally {
      await cleanupActorWorktree(featureMeta, { deleteBranch: true, forceDeleteBranch: true });
    }

    // 2. Bare repository + linked worktrees layout (`git clone --bare` + `git worktree add`)
    const bareDir = path.join(fx.tmpDir, 'bare.git');
    await git(fx.tmpDir, ['clone', '--bare', fx.repoDir, bareDir]);
    const bareMainWt = path.join(fx.tmpDir, 'bare-worktrees', 'main');
    const bareDevWt = path.join(fx.tmpDir, 'bare-worktrees', 'dev');
    await fsp.mkdir(path.dirname(bareMainWt), { recursive: true });
    await git(bareDir, ['worktree', 'add', bareMainWt, 'main']);
    await git(bareDir, ['worktree', 'add', '-b', 'dev', bareDevWt, 'main']);
    await fsp.writeFile(path.join(bareDevWt, 'dev.txt'), 'from bare dev\n');
    await git(bareDevWt, ['add', 'dev.txt']);
    await git(bareDevWt, ['-c', 'user.name=Test User', '-c', 'user.email=test@example.com', 'commit', '-qm', 'add dev.txt']);
    const bareMainHead = await git(bareMainWt, ['rev-parse', 'HEAD']);
    const bareDevHead = await git(bareDevWt, ['rev-parse', 'HEAD']);
    assert.notEqual(bareDevHead, bareMainHead);

    const bareMainMeta = await provisionActorWorktree({
      actorId: 'w-bare-main',
      sourceDir: bareMainWt,
      rawWorktreeFlag: true,
      env,
    });
    assert.ok(bareMainMeta);
    try {
      assert.equal(bareMainMeta.baseOid, bareMainHead);
      assert.equal(fs.realpathSync(bareMainMeta.baseRepo), fs.realpathSync(bareMainWt));
      assert.equal(await git(bareMainMeta.worktreePath, ['rev-parse', 'HEAD']), bareMainHead);
    } finally {
      await cleanupActorWorktree(bareMainMeta, { deleteBranch: true, forceDeleteBranch: true });
    }

    const bareDevMeta = await provisionActorWorktree({
      actorId: 'w-bare-dev',
      sourceDir: bareDevWt,
      rawWorktreeFlag: true,
      env,
    });
    assert.ok(bareDevMeta);
    try {
      assert.equal(bareDevMeta.baseOid, bareDevHead);
      assert.equal(fs.realpathSync(bareDevMeta.baseRepo), fs.realpathSync(bareDevWt));
      assert.equal(await fsp.readFile(path.join(bareDevMeta.worktreePath, 'dev.txt'), 'utf8'), 'from bare dev\n');
    } finally {
      await cleanupActorWorktree(bareDevMeta, { deleteBranch: true, forceDeleteBranch: true });
    }
  });

  it('--base-ref reuses builds when only untracked drafts are present', async t => {
    const fx = await createGitRepoFixture();
    t.after(fx.close);
    const pkg = path.join(fx.repoDir, 'packages/lib');
    const modules = path.join(fx.repoDir, 'node_modules');
    await fsp.mkdir(path.join(pkg, 'dist'), { recursive: true });
    await fsp.mkdir(modules);
    await fsp.writeFile(path.join(fx.repoDir, '.gitignore'), 'node_modules/\ndist/\n');
    await fsp.writeFile(path.join(pkg, 'package.json'), '{}');
    await git(fx.repoDir, ['add', '.']);
    await git(fx.repoDir, ['commit', '-qm', 'add package']);
    const baseRef = await git(fx.repoDir, ['rev-parse', 'HEAD']);
    await fsp.writeFile(path.join(pkg, 'feature.js'), 'export const feature = true;');
    await fsp.writeFile(path.join(pkg, 'dist/index.cjs'), 'module.exports = {feature:true};');
    await fsp.writeFile(path.join(modules, 'ok.js'), 'dependency');
    await fsp.symlink(path.join(pkg, 'dist'), path.join(modules, 'output'), process.platform === 'win32' ? 'junction' : 'dir');
    const parsed = parseCliArgs(['--worktree', '--base-ref', baseRef], { booleanFlags: ['isolate'] });
    await withProvisionedWorktree('w-pinned', fx.repoDir, parsed, fx.ctxEnv, async (wt, meta) => {
      assert.equal(meta?.baseOid, baseRef);
      const output = meta?.materialization?.directories?.find(e => e.path === 'packages/lib/dist');
      assert.notEqual(output?.strategy, 'skipped_source_changed');
      assert.equal(fs.existsSync(path.join(wt, 'packages/lib/dist')), true);
      assert.deepEqual((await fsp.readdir(path.join(wt, 'node_modules'))).sort(), ['ok.js', 'output']);
      assert.equal(await git(wt, ['status', '--porcelain', '-uall']), '');
    });
    assert.equal(await fsp.readFile(path.join(modules, 'output/index.cjs'), 'utf8'), 'module.exports = {feature:true};');
  });

  it('--base-ref revokes only copied dist trees when source changes between two packages', async t => {
    const fx = await createGitRepoFixture();
    t.after(fx.close);
    const dirs = ['apps/web/dist', 'packages/lib/dist'];
    await fsp.writeFile(path.join(fx.repoDir, '.gitignore'), 'node_modules/\napps/web/dist/\npackages/lib/dist/\n');
    for (const dir of dirs) {
      await fsp.mkdir(path.join(fx.repoDir, dir), { recursive: true });
      await fsp.writeFile(path.join(fx.repoDir, dir, '../package.json'), '{}');
      await fsp.writeFile(path.join(fx.repoDir, dir, 'index.js'), 'old');
    }
    const tracked = 'packages/tracked/dist/index.js';
    await fsp.mkdir(path.dirname(path.join(fx.repoDir, tracked)), { recursive: true });
    await fsp.writeFile(path.join(fx.repoDir, tracked), 'tracked');
    await git(fx.repoDir, ['add', '.']);
    await git(fx.repoDir, ['commit', '-qm', 'add packages']);
    const baseRef = await git(fx.repoDir, ['rev-parse', 'HEAD']);
    const modules = path.join(fx.repoDir, 'node_modules');
    await fsp.mkdir(modules);
    await fsp.writeFile(path.join(modules, 'dep.js'), 'dependency');
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    await fsp.symlink(path.join(fx.repoDir, 'packages/lib/dist'), path.join(modules, 'output'), type);
    await fsp.symlink(modules, path.join(fx.repoDir, 'apps/web/dist/deps'), type);

    // Synchronize the edit with the real rename instead of relying on a timer.
    const rename = fsp.rename;
    const published: string[] = [];
    t.mock.method(fsp, 'rename', async (src: fs.PathLike, dst: fs.PathLike) => {
      await rename(src, dst);
      if (path.basename(String(dst)) !== 'dist') return;
      published.push(await fsp.readFile(path.join(String(dst), 'index.js'), 'utf8'));
      if (published.length === 1) {
        await fsp.writeFile(path.join(fx.repoDir, 'README.md'), 'changed while copying');
        await fsp.writeFile(path.join(fx.repoDir, 'packages/lib/dist/index.js'), 'new');
      }
    });
    const parsed = parseCliArgs(['--worktree', '--base-ref', baseRef], { booleanFlags: ['isolate'] });
    await withProvisionedWorktree('w-race', fx.repoDir, parsed, fx.ctxEnv, async (wt, meta) => {
      assert.deepEqual(published, ['old', 'new']);
      for (const dir of dirs) {
        assert.equal(meta?.materialization?.directories?.find(e => e.path === dir)?.strategy, 'skipped_source_changed');
        assert.equal(fs.existsSync(path.join(wt, dir)), false);
      }
      assert.equal(await fsp.readFile(path.join(wt, tracked), 'utf8'), 'tracked');
      assert.deepEqual(await fsp.readdir(path.join(wt, 'node_modules')), ['dep.js']);
      assert.equal(await git(wt, ['status', '--porcelain', '-uall']), '');
    });
    assert.equal(await fsp.readFile(path.join(modules, 'output/index.js'), 'utf8'), 'new');
  });

  it('--base-ref still reuses dist when git reports an unreadable untracked directory', {
    skip: process.platform === 'win32' || process.getuid?.() === 0,
  }, async t => {
    const fx = await createGitRepoFixture();
    const hidden = path.join(fx.repoDir, 'unreadable');
    await fsp.mkdir(hidden);
    t.after(async () => {
      await fsp.chmod(hidden, 0o755);
      await fx.close();
    });
    await fsp.writeFile(path.join(fx.repoDir, '.gitignore'), 'dist/\n');
    await git(fx.repoDir, ['add', '.gitignore']);
    await git(fx.repoDir, ['commit', '-qm', 'ignore build outputs']);
    const baseRef = await git(fx.repoDir, ['rev-parse', 'HEAD']);
    await fsp.writeFile(path.join(hidden, 'feature.js'), 'untracked');
    await fsp.mkdir(path.join(fx.repoDir, 'dist'));
    await fsp.writeFile(path.join(fx.repoDir, 'dist/index.js'), 'untracked build');
    await fsp.chmod(hidden, 0o111);
    const scan = await runGit(fx.repoDir, ['ls-files', '--others', '--exclude-standard', '-z']);
    assert.equal(scan.stdout, '');
    assert.match(scan.stderr, /unreadable/);
    const parsed = parseCliArgs(['--worktree', '--base-ref', baseRef], { booleanFlags: ['isolate'] });
    await withProvisionedWorktree('w-unreadable', fx.repoDir, parsed, fx.ctxEnv, async (wt, meta) => {
      assert.notEqual(meta?.materialization?.directories?.find(e => e.path === 'dist')?.strategy, 'skipped_source_changed');
      assert.equal(fs.existsSync(path.join(wt, 'dist')), true);
      assert.equal(await git(wt, ['status', '--porcelain', '-uall']), '');
    });
  });

  it('withProvisionedWorktree rollback on custom non-managed branch removes orphan worktree and keeps branch intact', async () => {
    const fx = await createGitRepoFixture();
    try {
      const customBranch = 'feat/custom-login';
      let capturedWorktreePath = '';
      const parsed = parseCliArgs(['--worktree', '--branch', customBranch], { booleanFlags: ['isolate'] });

      await assert.rejects(
        () =>
          withProvisionedWorktree('w-custom-rollback', fx.repoDir, parsed, fx.ctxEnv, async (_workDir, worktree) => {
            assert.ok(worktree);
            capturedWorktreePath = worktree.worktreePath;
            assert.equal(worktree.branch, customBranch);
            assert.equal(fs.existsSync(capturedWorktreePath), true);
            throw new Error('simulated kernel actor.upsert failure');
          }),
        /simulated kernel actor\.upsert failure/,
      );

      assert.ok(capturedWorktreePath);
      assert.equal(fs.existsSync(capturedWorktreePath), false);
      assert.deepEqual(await listWorktreePaths(fx.repoDir), [fs.realpathSync(fx.repoDir)]);
      assert.equal(await branchExists(fx.repoDir, customBranch), true);
      await git(fx.repoDir, ['checkout', '-q', customBranch]);
      assert.equal((await git(fx.repoDir, ['rev-parse', 'HEAD'])).trim(), fx.headOid);
      await git(fx.repoDir, ['checkout', '-q', 'main']);
    } finally {
      await fx.close();
    }
  });

  it('withProvisionedWorktree rollback on managed branch removes both worktree and managed branch', async () => {
    const fx = await createGitRepoFixture();
    try {
      let capturedWorktreePath = '';
      let capturedBranch = '';
      const parsed = parseCliArgs(['--worktree'], { booleanFlags: ['isolate'] });

      await assert.rejects(
        () =>
          withProvisionedWorktree('w-managed-rollback', fx.repoDir, parsed, fx.ctxEnv, async (_workDir, worktree) => {
            assert.ok(worktree);
            capturedWorktreePath = worktree.worktreePath;
            capturedBranch = worktree.branch;
            assert.equal(capturedBranch, 'leaf/w-managed-rollback/head');
            throw new Error('simulated delegate failure');
          }),
        /simulated delegate failure/,
      );

      assert.equal(fs.existsSync(capturedWorktreePath), false);
      assert.deepEqual(await listWorktreePaths(fx.repoDir), [fs.realpathSync(fx.repoDir)]);
      assert.equal(await branchExists(fx.repoDir, capturedBranch), false);
    } finally {
      await fx.close();
    }
  });

  it('provisionActorWorktree rollback on verification failure preserves non-managed branch and cleans worktree', async () => {
    const fx = await createGitRepoFixture();
    try {
      const customBranch = 'feat/verify-head-fail';
      let capturedWorktreeDir = '';

      await assert.rejects(
        () =>
          provisionActorWorktree({
            actorId: 'w-prov-custom-fail',
            sourceDir: fx.repoDir,
            rawWorktreeFlag: true,
            explicitBranch: customBranch,
            env: fx.ctxEnv.rawEnv,
            verifyHeadOid: async (worktreeDir) => {
              capturedWorktreeDir = worktreeDir;
              assert.equal(fs.existsSync(worktreeDir), true);
              throw new Error('simulated HEAD verification mismatch');
            },
          }),
        /simulated HEAD verification mismatch/,
      );

      assert.ok(capturedWorktreeDir);
      assert.equal(fs.existsSync(capturedWorktreeDir), false);
      assert.deepEqual(await listWorktreePaths(fx.repoDir), [fs.realpathSync(fx.repoDir)]);
      assert.equal(await branchExists(fx.repoDir, customBranch), true);
      await git(fx.repoDir, ['checkout', '-q', customBranch]);
      await git(fx.repoDir, ['checkout', '-q', 'main']);
    } finally {
      await fx.close();
    }
  });

  it('provisionActorWorktree rollback on verification failure deletes managed branch and cleans worktree', async () => {
    const fx = await createGitRepoFixture();
    try {
      const managedBranch = 'leaf/w-prov-managed-fail/head';
      let capturedWorktreeDir = '';

      await assert.rejects(
        () =>
          provisionActorWorktree({
            actorId: 'w-prov-managed-fail',
            sourceDir: fx.repoDir,
            rawWorktreeFlag: true,
            env: fx.ctxEnv.rawEnv,
            verifyHeadOid: async (worktreeDir) => {
              capturedWorktreeDir = worktreeDir;
              throw new Error('simulated managed HEAD verification mismatch');
            },
          }),
        /simulated managed HEAD verification mismatch/,
      );

      assert.ok(capturedWorktreeDir);
      assert.equal(fs.existsSync(capturedWorktreeDir), false);
      assert.deepEqual(await listWorktreePaths(fx.repoDir), [fs.realpathSync(fx.repoDir)]);
      assert.equal(await branchExists(fx.repoDir, managedBranch), false);
    } finally {
      await fx.close();
    }
  });

  it('cleanupActorWorktree keeps fail-closed guard for deleteBranch:true on non-managed branch and succeeds with deleteBranch:false', async () => {
    const fx = await createGitRepoFixture();
    try {
      const customBranch = 'feat/cleanup-guard';
      const meta = await provisionActorWorktree({
        actorId: 'w-cleanup-guard',
        sourceDir: fx.repoDir,
        rawWorktreeFlag: true,
        explicitBranch: customBranch,
        env: fx.ctxEnv.rawEnv,
      });
      assert.ok(meta);

      await assert.rejects(
        () => cleanupActorWorktree(meta, { deleteBranch: true, forceDeleteBranch: true }),
        /Refusing to delete non-managed or protected branch/,
      );
      assert.equal(fs.existsSync(meta.worktreePath), true);
      assert.equal(await branchExists(fx.repoDir, customBranch), true);

      const res = await cleanupActorWorktree(meta, { deleteBranch: false, forceDeleteBranch: false });
      assert.deepEqual(res, { worktreeRemoved: true, branchDeleted: false });
      assert.equal(fs.existsSync(meta.worktreePath), false);
      assert.deepEqual(await listWorktreePaths(fx.repoDir), [fs.realpathSync(fx.repoDir)]);
      assert.equal(await branchExists(fx.repoDir, customBranch), true);
    } finally {
      await fx.close();
    }
  });
});

describe('GitWorktreeDriver wiring and full cmdPost flags', () => {
  const initSharedRepo = (repoDir: string) =>
    initTempGitRepo(repoDir, {
      files: {
        'src/shared.ts': 'export const version = 1;\nexport const label = "base";\n',
        'README.md': '# Test Repo\n',
      },
      commitMessage: 'initial commit',
    });
  it('forwards --to a,b, --read soon, --reply-to, --end, and --file cleanly to kernel inbox', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-wave8-a2-post-'));
    const stateDbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    await fsp.mkdir(tracesDir, { recursive: true });

    const kernel = await startKernel(
      {
        stateDbPath,
        tracesDir,
        socketPath,
        groupCommitMs: 1,
        idleSweepIntervalMs: 0,
        commandWorktreeRoot: tmpDir,
      },
      cleanCtxTestEnv({ LEAF_SANDBOX_MODE: 'local' }),
    );

    const env: Record<string, string> = {
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'sender-1',
    };

    try {
      const now = Date.now();
      const ins = kernel.db.raw.prepare(
        `INSERT OR IGNORE INTO actors (id, kind, name, parent_id, status, updated_at) VALUES (?, ?, ?, ?, 'idle', ?)`,
      );
      ins.run('sender-1', 'root', 'sender-1', null, now);
      ins.run('a', 'worker', 'a', 'sender-1', now);
      ins.run('b', 'worker', 'b', 'sender-1', now);

      // 1. Multi-recipient --to a,b --read soon --reply-to input42 --end
      const post1 = await runCtx(
        [
          'post',
          '--to',
          'a,b',
          '--read',
          'soon',
          '--reply-to',
          'input42',
          '--end',
          '--body',
          'Broadcast status update',
          '--json',
        ],
        env,
        tmpDir,
      );
      assert.equal(post1.code, 0, post1.stderr);
      const p1Data = JSON.parse(post1.stdout) as {
        posted: { targetActorId: string; inboxSeq: number };
        posts: Array<{ targetActorId: string; inboxSeq: number }>;
        end: boolean;
      };
      assert.equal(p1Data.posts.length, 2);
      assert.equal(p1Data.posts[0].targetActorId, 'a');
      assert.equal(p1Data.posts[1].targetActorId, 'b');
      assert.equal(p1Data.end, true);

      const rows = kernel.db.raw
        .prepare(
          `SELECT target_actor_id, sender_id, ref_id, read_urgency, payload
           FROM inbox
           WHERE target_actor_id IN ('a', 'b')
           ORDER BY seq ASC`,
        )
        .all() as Array<{
        target_actor_id: string;
        sender_id: string;
        ref_id: string | null;
        read_urgency: string;
        payload: string;
      }>;

      assert.equal(rows.length, 2);
      for (const [idx, target] of (['a', 'b'] as const).entries()) {
        assert.equal(rows[idx].target_actor_id, target);
        assert.equal(rows[idx].sender_id, 'sender-1');
        assert.equal(rows[idx].ref_id, null);
        assert.equal(rows[idx].read_urgency, 'soon');
        const payload = JSON.parse(rows[idx].payload) as {
          body: string;
          replyTo: string;
          end: boolean;
        };
        assert.equal(payload.body, 'Broadcast status update');
        assert.equal(payload.replyTo, 'input42');
        assert.equal(payload.end, true);
      }

      // 2. --file <path> + --read next
      const bodyFile = path.join(tmpDir, 'report.md');
      await fsp.writeFile(bodyFile, 'Report line 1\nReport line 2\n');
      const postFile = await runCtx(
        ['post', '--to', 'a', '--file', bodyFile, '--read', 'next', '--json'],
        env,
        tmpDir,
      );
      assert.equal(postFile.code, 0, postFile.stderr);
      const fileRow = kernel.db.raw
        .prepare(`SELECT read_urgency, payload FROM inbox WHERE target_actor_id = 'a' ORDER BY seq DESC LIMIT 1`)
        .get() as { read_urgency: string; payload: string };
      assert.equal(fileRow.read_urgency, 'next');
      assert.equal(JSON.parse(fileRow.payload).body, 'Report line 1\nReport line 2\n');

      // 3. Invalid --read value is rejected cleanly
      const badRead = await runCtx(
        ['post', '--to', 'a', '--read', 'urgent-invalid', '--body', 'nope'],
        env,
        tmpDir,
      );
      assert.equal(badRead.code, 1);
      assert.match(badRead.stderr, /Invalid --read value/);

      // 4. Periodic (--when 'every 2h') and conditional (--when 'if load5<2') forward payload.when cleanly
      const postEvery = await runCtx(
        ['post', '--to', 'a', '--body', 'Periodic check', '--when', 'every 2h', '--json'],
        env,
        tmpDir,
      );
      assert.equal(postEvery.code, 0, postEvery.stderr);
      const everyRow = kernel.db.raw
        .prepare(`SELECT payload, deliver_at FROM inbox WHERE target_actor_id = 'a' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload: string; deliver_at: number };
      const everyPayload = JSON.parse(everyRow.payload) as {
        body: string;
        when: string;
        _schedule: { kind: string; everyMs: number };
      };
      assert.equal(everyPayload.body, 'Periodic check');
      assert.equal(everyPayload.when, 'every 2h');
      assert.equal(everyPayload._schedule.kind, 'periodic');
      assert.equal(everyPayload._schedule.everyMs, 2 * 3_600_000);

      const postCond = await runCtx(
        ['post', '--to', 'a', '--body', 'Low load trigger', '--when', 'if load5<2', '--json'],
        env,
        tmpDir,
      );
      assert.equal(postCond.code, 0, postCond.stderr);
      const condRow = kernel.db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'a' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload: string };
      const condPayload = JSON.parse(condRow.payload) as {
        body: string;
        when: string;
        _schedule: { kind: string; condition: { clauses: Array<{ kind: string }> } };
      };
      assert.equal(condPayload.body, 'Low load trigger');
      assert.equal(condPayload.when, 'if load5<2');
      assert.equal(condPayload._schedule.kind, 'conditional');
      assert.equal(condPayload._schedule.condition.clauses[0].kind, 'load5');

      // 5. P2: implicit piped stdin without --file works (in-process & real child process)
      const beforePipedCount = (
        kernel.db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox`).get() as { n: number }
      ).n;

      const pipedInProc = await runCtxMain(['post', '--to', 'a', '--json'], {
        cwd: tmpDir,
        env: cleanCtxTestEnv(env),
        stdin: 'Heredoc body line 1\nHeredoc body line 2\n',
      });
      assert.equal(pipedInProc.exitCode, 0, pipedInProc.stderr);
      const pipedRow = kernel.db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'a' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload: string };
      assert.equal(JSON.parse(pipedRow.payload).body, 'Heredoc body line 1\nHeredoc body line 2\n');

      const ctxEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/ctx/index.ts');
      const runCtxSubprocessWithStdin = (args: string[], stdinData: string) =>
        new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(process.execPath, [ctxEntry, ...args], {
            cwd: tmpDir,
            env: cleanCtxTestEnv(env),
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', (d) => (stdout += d));
          child.stderr.on('data', (d) => (stderr += d));
          child.on('error', reject);
          child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
          child.stdin.end(stdinData);
        });

      const pipedProc = await runCtxSubprocessWithStdin(['post', '--to', 'b', '--json'], 'Subprocess heredoc body\n');
      assert.equal(pipedProc.code, 0, pipedProc.stderr);
      const pipedProcRow = kernel.db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'b' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload: string };
      assert.equal(JSON.parse(pipedProcRow.payload).body, 'Subprocess heredoc body\n');

      // Explicit `--file -` must also read stdin cleanly (not treated as missing flag value)
      const explicitFileDash = await runCtxMain(['post', '--to', 'a', '--file', '-', '--json'], {
        cwd: tmpDir,
        env: cleanCtxTestEnv(env),
        stdin: 'Explicit dash stdin body\n',
      });
      assert.equal(explicitFileDash.exitCode, 0, explicitFileDash.stderr);
      const explicitDashRow = kernel.db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'a' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload: string };
      assert.equal(JSON.parse(explicitDashRow.payload).body, 'Explicit dash stdin body\n');

      const countAfterValidPiped = (
        kernel.db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox`).get() as { n: number }
      ).n;
      assert.equal(countAfterValidPiped, beforePipedCount + 3);

      // 6. P2: empty/whitespace body (--body "", --body "  ", empty stdin, whitespace stdin, empty file)
      // MUST exit non-zero and NEVER post an empty body to kernel!
      const emptyBodyFlag = await runCtx(['post', '--to', 'a', '--body', ''], env, tmpDir);
      assert.notEqual(emptyBodyFlag.code, 0);
      assert.match(emptyBodyFlag.stderr, /empty message body/i);

      const wsBodyFlag = await runCtx(['post', '--to', 'a', '--body', '   \n\t  '], env, tmpDir);
      assert.notEqual(wsBodyFlag.code, 0);
      assert.match(wsBodyFlag.stderr, /empty message body/i);

      const emptyStdinInProc = await runCtxMain(['post', '--to', 'a'], {
        cwd: tmpDir,
        env: cleanCtxTestEnv(env),
        stdin: '',
      });
      assert.notEqual(emptyStdinInProc.exitCode, 0);
      assert.match(emptyStdinInProc.stderr, /empty message body/i);

      const wsStdinProc = await runCtxSubprocessWithStdin(['post', '--to', 'a'], '   \n\t\n');
      assert.notEqual(wsStdinProc.code, 0);
      assert.match(wsStdinProc.stderr, /empty message body/i);

      const emptyFile = path.join(tmpDir, 'empty.txt');
      await fsp.writeFile(emptyFile, '   \n');
      const emptyFileRes = await runCtx(['post', '--to', 'a', '--file', emptyFile], env, tmpDir);
      assert.notEqual(emptyFileRes.code, 0);
      assert.match(emptyFileRes.stderr, /empty message body/i);

      const countAfterRejects = (
        kernel.db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox`).get() as { n: number }
      ).n;
      assert.equal(countAfterRejects, countAfterValidPiped, 'rejected empty posts must not write any inbox rows');

      // 7. RBAC boundary: non-root worker `a` cannot post to sibling `b` or `user`,
      //    while posting to its own parent (`sender-1`) and self (`a`) succeeds.
      const workerAEnv = { ...env, LEAF_ACTOR_ID: 'a' };
      const deniedSibling = await runCtx(['post', '--to', 'b', '--body', 'Unauthorized sibling ping'], workerAEnv, tmpDir);
      assert.equal(deniedSibling.code, 1);
      assert.match(deniedSibling.stderr, /PERMISSION_DENIED/i);

      const deniedUser = await runCtx(['post', '--to', 'user', '--body', 'Unauthorized user ping'], workerAEnv, tmpDir);
      assert.equal(deniedUser.code, 1);
      assert.match(deniedUser.stderr, /PERMISSION_DENIED/i);

      const countAfterRbacRejects = (
        kernel.db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox`).get() as { n: number }
      ).n;
      assert.equal(countAfterRbacRejects, countAfterValidPiped, 'RBAC-denied posts must not write any inbox rows');

      const allowedParentAndSelf = await runCtx(
        ['post', '--to', 'parent,a', '--body', 'Authorized parent+self report', '--json'],
        workerAEnv,
        tmpDir,
      );
      assert.equal(allowedParentAndSelf.code, 0, allowedParentAndSelf.stderr);
      const allowedData = JSON.parse(allowedParentAndSelf.stdout) as {
        posts: Array<{ targetActorId: string; inboxSeq: number }>;
      };
      assert.deepEqual(
        allowedData.posts.map((p) => p.targetActorId),
        ['sender-1', 'a'],
      );
    } finally {
      await kernel.stop();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('P0-1 regression: rejects worktree id traversal and preserves pre-existing directories on worktree add failure', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-wave8-p0-wt-'));
    const repoDir = path.join(tmpDir, 'repo');
    const baseDir = path.join(tmpDir, 'worktrees');
    const parentSentinel = path.join(tmpDir, 'parent-sentinel.txt');
    try {
      await initSharedRepo(repoDir);
      await fsp.mkdir(baseDir, { recursive: true });
      await fsp.writeFile(parentSentinel, 'do-not-delete\n');

      const driver = createWorktreeDriver('git', baseDir);

      // 1. Reject '.', '..', '../escape', and path separators
      for (const badId of ['.', '..', '../escape', 'a/b', 'a\\b']) {
        await assert.rejects(
          () => driver.create({ sourceDir: repoDir, id: badId, baseDir }),
          /Invalid worktree id/,
        );
      }
      assert.equal(fs.existsSync(parentSentinel), true);
      assert.equal(fs.existsSync(baseDir), true);

      // 2. Pre-existing directory with live data must survive when git worktree add fails
      const existingDir = path.join(baseDir, 'existing-worker');
      const existingFile = path.join(existingDir, 'precious.txt');
      await fsp.mkdir(existingDir, { recursive: true });
      await fsp.writeFile(existingFile, 'live-worker-state\n');

      await assert.rejects(() =>
        driver.create({
          sourceDir: repoDir,
          id: 'existing-worker',
          branch: 'leaf/existing-worker',
          baseDir,
        }),
      );
      assert.equal(fs.existsSync(existingDir), true);
      assert.equal(await fsp.readFile(existingFile, 'utf8'), 'live-worker-state\n');
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
