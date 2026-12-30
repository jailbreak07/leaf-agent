import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { assertWithinWriteScope, assertWorkDirWithinWriteScope, WriteScopeViolationError } from '../../execd/src/index.ts';
import { normalizeWriteScopes } from '../../execd/src/worktree/scope.ts';
import { startKernel, type KernelRuntime, openKernelDb } from '../../kernel/src/index.ts';
import {
  expandBraceGlob,
  provisionActorWorktree,
  splitBraceAwareCsv,
  lookupActorWorktreeMeta,
} from '../src/ctx/worktree-lifecycle.ts';
import { loadCtxEnv, withKernelClient } from '../src/ctx/env.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { git, initTempGitRepo } from './helpers/git.ts';
import { runCtx } from './helpers/stdio.ts';
import { loadLeafUpConfig } from '../src/config.ts';
import { cmdBgList } from '../src/ctx/commands/wait-list.ts';
import { startLocalInlineStack } from '../src/local-inline.ts';
import { createActorToolExecutor } from '../../runner/src/host-turn-env.ts';
import { resolveDelegateWorktreePaths } from '../../runner/src/harness-child-env.ts';
import { createToolBatch } from '../../runner/src/pi-core/calls.ts';
import { makeTmpDir } from './helpers/tmp.ts';

interface ScopeKernelFixture {
  tmpDir: string;
  repoDir: string;
  worktreesDir: string;
  stateDbPath: string;
  tracesDir: string;
  socketPath: string;
  kernel: KernelRuntime;
  env: NodeJS.ProcessEnv;
  close: () => Promise<void>;
}

async function createScopeKernelFixture(opts: {
  prefix: string;
  files?: Record<string, string>;
  commitMessage?: string;
  issues?: ReadonlyArray<readonly [id: string, num: number, title?: string, priority?: number]>;
}): Promise<ScopeKernelFixture> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), opts.prefix));
  const repoDir = path.join(tmpDir, 'repo');
  const worktreesDir = path.join(tmpDir, 'worktrees');
  const stateDbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const socketPath = path.join(tmpDir, 'kernel.sock');
  await fsp.mkdir(tracesDir, { recursive: true });
  await fsp.mkdir(worktreesDir, { recursive: true });
  await initTempGitRepo(repoDir, {
    files: opts.files ?? { 'README.md': '# Test Repo\n' },
    commitMessage: opts.commitMessage ?? 'init',
  });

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

  const now = Date.now();
  kernel.db.raw
    .prepare(
      `INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at)
       VALUES ('root', 'root', 'root', 'idle', ?, ?)`,
    )
    .run(repoDir, now);
  for (const [id, num, title, priority] of opts.issues ?? []) {
    kernel.db.raw
      .prepare(
        `INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at)
         VALUES (?, ?, ?, 'doing', ?, ?, ?)`,
      )
      .run(id, num, title ?? `Issue ${id}`, priority ?? 2, now, now);
  }

  const env = cleanCtxTestEnv({
    LEAF_KERNEL_SOCK: socketPath,
    LEAF_STATE_DB: stateDbPath,
    LEAF_TRACES_DIR: tracesDir,
    LEAF_ACTOR_ID: 'root',
    LEAF_WORKTREE_BASE_DIR: worktreesDir,
  });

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

const BRACE_REPO_FILES = {
  'packages/execd/src/a.ts': 'export const a = 1;\n',
  'packages/harness/src/b.ts': 'export const b = 1;\n',
  'packages/gateway/src/c.ts': 'export const c = 1;\n',
};

describe('worktree brace-glob writeScope', () => {
  it('splits CSV without breaking inside {a,b} braces and expands alternations cleanly for assertWithinWriteScope', async () => {
    assert.deepEqual(
      splitBraceAwareCsv('packages/{execd,harness,runner}/**'),
      ['packages/execd/**', 'packages/harness/**', 'packages/runner/**'],
    );
    assert.deepEqual(
      splitBraceAwareCsv('packages/{execd,harness}/**, scripts/run-ratchets.mjs'),
      ['packages/execd/**', 'packages/harness/**', 'scripts/run-ratchets.mjs'],
    );
    assert.deepEqual(
      splitBraceAwareCsv('packages/{store,kernel}/src/{a,b}.ts'),
      [
        'packages/store/src/a.ts',
        'packages/store/src/b.ts',
        'packages/kernel/src/a.ts',
        'packages/kernel/src/b.ts',
      ],
    );
    assert.deepEqual(
      expandBraceGlob('packages/{a,{b,c}}/**'),
      ['packages/a/**', 'packages/b/**', 'packages/c/**'],
    );

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3572-scope-'));
    try {
      await fsp.mkdir(path.join(tmpDir, 'packages', 'execd', 'src'), { recursive: true });
      await fsp.mkdir(path.join(tmpDir, 'packages', 'harness', 'src'), { recursive: true });
      await fsp.mkdir(path.join(tmpDir, 'packages', 'gateway', 'src'), { recursive: true });

      const expanded = splitBraceAwareCsv('packages/{execd,harness}/**');
      const normalized = normalizeWriteScopes(tmpDir, expanded);
      assert.ok(assertWithinWriteScope(tmpDir, 'packages/execd/src/new.ts', normalized));
      assert.ok(assertWithinWriteScope(tmpDir, 'packages/harness/src/new.ts', normalized));
      assert.throws(
        () => assertWithinWriteScope(tmpDir, 'packages/gateway/src/out.ts', normalized),
        WriteScopeViolationError,
      );
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects empty/whitespace brace alternatives and .. path traversal in expandBraceGlob and splitBraceAwareCsv', async () => {
    const emptyBraceCases = [
      'packages/{,cli}/**',
      'packages/{cli,}/**',
      'packages/{cli, }/**',
      'packages/{,cli}',
      'packages/{cli,}',
      '{,cli}/**',
      'packages/{a,{,b}}/**',
    ];
    for (const bad of emptyBraceCases) {
      assert.throws(() => expandBraceGlob(bad), /empty brace alternation/i, `expandBraceGlob must reject: ${bad}`);
      assert.throws(() => splitBraceAwareCsv(bad), /empty brace alternation/i, `splitBraceAwareCsv must reject: ${bad}`);
    }

    const traversalCases = [
      'packages/{../secret,cli}/**',
      'packages/{../secret,cli}',
      'packages/{..\\secret,cli}/**',
      'packages/{.,..}/**',
      'packages/../secret',
    ];
    for (const bad of traversalCases) {
      assert.throws(() => expandBraceGlob(bad), /path traversal segment "\.\."/i, `expandBraceGlob must reject: ${bad}`);
      assert.throws(() => splitBraceAwareCsv(bad), /path traversal segment "\.\."/i, `splitBraceAwareCsv must reject: ${bad}`);
    }
  });

  it('provisionActorWorktree + ctx delegate --worktree-glob "packages/{execd,harness}/**" expands both scopes', async () => {
    const fx = await createScopeKernelFixture({
      prefix: 'leaf-i3572-brace-',
      files: { ...BRACE_REPO_FILES, 'package-lock.json': '{}' },
      commitMessage: 'initial',
      issues: [['I3572', 3572, 'Brace glob writeScope']],
    });
    try {
      const directMeta = await provisionActorWorktree({
        actorId: 'w-direct-brace',
        sourceDir: fx.repoDir,
        rawWorktreeFlag: 'packages/{execd,harness}/**',
        worktreeBaseDir: fx.worktreesDir,
        env: process.env,
      });
      assert.ok(directMeta);
      assert.equal(directMeta.materialization?.nodeModulesStrategy, 'skipped_missing');
      assert.match(directMeta.materialization?.offlineInstallHint ?? '', /^npm ci /);
      assert.deepEqual(directMeta.writeScope, ['packages/execd/**', 'packages/harness/**']);

      const spawnRes = await runCtxMain(
        ['delegate', 'agy', 'Edit execd and harness', '--issue', 'I3572', '--id', 'w-brace-ok', '--worktree-glob', 'packages/{execd,harness}/**', '--json'],
        { cwd: fx.repoDir, env: fx.env },
      );
      assert.equal(spawnRes.exitCode, 0, spawnRes.stderr);
      const spawned = JSON.parse(spawnRes.stdout) as { workDir: string; worktree: typeof directMeta };
      assert.deepEqual(spawned.worktree.materialization, directMeta.materialization);
      assert.deepEqual(spawned.worktree.writeScope, ['packages/execd/**', 'packages/harness/**']);
    } finally {
      await fx.close();
    }
  });
});

describe('cross-platform Windows Named Pipe / inline IPC', () => {
  it('loadCtxEnv and cmdBgList preserve Windows Named Pipes without path.resolve mangling or fs.statSync().isSocket()', async () => {
    const tmp = makeTmpDir('leaf-i3549-win-ipc-');
    try {
      const ctxEnv = loadCtxEnv(
        {
          LEAF_DATA_DIR: path.join(tmp, 'data'),
          LEAF_KERNEL_SOCK: '//./pipe/leaf-kernel-win-test',
          LEAF_EXECD_SOCK: '//./pipe/leaf-execd-win-test',
          LEAF_ACTOR_ID: 'root',
        },
        tmp,
      );
      assert.equal(ctxEnv.socketPath, '\\\\.\\pipe\\leaf-kernel-win-test');

      // cmdBgList dials the normalized Windows Named Pipe rather than failing fs.statSync().isSocket() or prepending cwd!
      await assert.rejects(
        () => cmdBgList(['--json'], ctxEnv),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('\\\\.\\pipe\\leaf-execd-win-test') &&
          !err.message.includes(path.join(tmp, 'pipe')),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('startLocalInlineStack boots single-process local inline mode end-to-end with InProcessKernelBridge', async () => {
    const tmp = makeTmpDir('leaf-i3549-inline-');
    const config = loadLeafUpConfig(
      {
        mode: 'local',
        processModel: 'inline',
        dataDir: path.join(tmp, 'data'),
        gatewayPort: 0,
        runnerCount: 0,
      },
      { LEAF_MODE: 'local', LEAF_TEST_FAST_SQLITE: '1' },
    );
    const stack = await startLocalInlineStack(config, { LEAF_MODE: 'local', LEAF_TEST_FAST_SQLITE: '1' }, true);
    try {
      assert.equal(stack.ready.mode, 'local');
      const res = await fetch(`${stack.ready.gateway.url}/healthz`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok?: boolean };
      assert.equal(body.ok, true);
    } finally {
      await stack.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

const initObsGitRepo = (repoDir: string) =>
  initTempGitRepo(repoDir, { files: { 'src/app.ts': 'export const app = 1;\n' } });

describe('Wave D4-1: Authoritative workspace_json and 3-axis worker observability', () => {
  it('lookupActorWorktreeMeta trusts ONLY actors.workspace_json — rejects forged directory/branch names and legacy inbox payloads', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d4-1-auth-ws-'));
    const repoDir = path.join(tmpDir, 'repo');
    const worktreesDir = path.join(tmpDir, 'worktrees');
    const stateDbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(worktreesDir, { recursive: true });
    await initObsGitRepo(repoDir);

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
      const now = Date.now();
      kernel.db.raw
        .prepare(
          `INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at)
           VALUES ('root', 'root', 'root', 'idle', ?, ?)`,
        )
        .run(repoDir, now);
      kernel.db.raw
        .prepare(
          `INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at)
           VALUES ('I3717', 3717, 'D4-1 authoritative workspace', 'doing', 2, ?, ?)`,
        )
        .run(now, now);

      const branches = await git(repoDir, ['branch', '--list']);
      const worktrees = await git(repoDir, ['worktree', 'list', '--porcelain']);
      const invalid = await runCtx(
        ['delegate', 'codex-typo', 'Work on src', '--issue', 'I3717', '--id', 'w-invalid', '--worktree'],
        env, repoDir,
      );
      assert.equal(invalid.code, 1);
      assert.match(invalid.stderr, /Invalid delegate CLI.*codex.*auto/);
      assert.equal(kernel.db.raw.prepare('SELECT id FROM actors WHERE id = ?').get('w-invalid'), undefined);
      assert.equal(await git(repoDir, ['branch', '--list']), branches);
      assert.equal(await git(repoDir, ['worktree', 'list', '--porcelain']), worktrees);

      // 1. Provisioned worker persists authoritative workspace_json in actors table
      const delRes = await runCtx(
        ['delegate', 'agy', 'Work on src', '--issue', 'I3717', '--id', 'w-auth', '--worktree', '--worktree-glob', 'src/**', '--json'],
        env,
        repoDir,
      );
      assert.equal(delRes.code, 0, delRes.stderr);
      const delOut = JSON.parse(delRes.stdout) as { workDir: string; worktree: { branch: string; worktreePath: string } };
      const wsRow = kernel.db.raw
        .prepare(`SELECT workspace_json FROM actors WHERE id = ?`)
        .get('w-auth') as { workspace_json: string | null };
      assert.ok(wsRow.workspace_json, 'actors.workspace_json must be persisted at delegate/spawn time');
      const parsedWs = JSON.parse(wsRow.workspace_json!) as { kind: string; branch: string; writeScope: string[] };
      assert.equal(parsedWs.kind, 'worktree');
      assert.equal(parsedWs.branch, 'leaf/w-auth/head');
      assert.deepEqual(parsedWs.writeScope, ['src/**']);

      // 2. Delete all inbox rows -> lookupActorWorktreeMeta STILL returns exact writeScope ['src/**'] (no inbox scraping, no ['.'] widening!)
      kernel.db.raw.prepare(`DELETE FROM inbox WHERE target_actor_id = ?`).run('w-auth');
      const ctxEnv = loadCtxEnv(cleanCtxTestEnv(env), repoDir);
      const authMeta = await lookupActorWorktreeMeta('w-auth', ctxEnv);
      assert.ok(authMeta);
      assert.equal(authMeta.branch, 'leaf/w-auth/head');
      assert.deepEqual(authMeta.writeScope, ['src/**']);

      // 3. Forged actor whose directory basename AND git branch happen to match actorId + forged inbox payload
      //    MUST return null because actors.workspace_json is NOT kind='worktree'!
      const forgedWtDir = path.join(worktreesDir, 'w-forged');
      await git(repoDir, ['worktree', 'add', '-b', 'leaf/w-forged', forgedWtDir, 'HEAD']);
      kernel.db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, read_only, workspace_json, updated_at)
           VALUES ('w-forged', 'worker', 'w-forged', 'root', 'idle', ?, 0, ?, ?)`,
        )
        .run(forgedWtDir, JSON.stringify({ kind: 'dir', root: forgedWtDir }), now);
      kernel.db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
           VALUES ('w-forged', 'root', 'delegate', ?, ?, ?)`,
        )
        .run(
          JSON.stringify({
            goal: 'forged inbox',
            worktree: { branch: 'leaf/w-forged', worktreePath: forgedWtDir, baseRepo: repoDir, writeScope: ['.'] },
          }),
          now,
          now,
        );
      assert.equal(
        await lookupActorWorktreeMeta('w-forged', ctxEnv),
        null,
        'forged directory/branch name + inbox payload MUST NOT bypass authoritative actors.workspace_json',
      );

      // 4. Kernel rejects deprecated workspace.kind="ro" on actor.upsert write boundary
      await assert.rejects(
        () =>
          withKernelClient(ctxEnv, (client) =>
            client.request({
              op: 'actor.upsert',
              actor: {
                id: 'w-bad-ws',
                kind: 'worker',
                name: 'w-bad-ws',
                parentId: 'root',
                workspace: {
                  kind: 'ro',
                  root: delOut.worktree.worktreePath,
                } as unknown as import('../../platform/src/index.ts').ActorWorkspaceBinding,
              },
            }),
          ),
        /Invalid workspace\.kind "ro": expected "dir", "worktree", or "none"/,
      );
    } finally {
      await kernel.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ctx ps and ctx show cleanly separate the 3 objective worker reuse axes (liveness, context used/cap + gen, workspace dirty/clean)', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d4-1-observability-'));
    const repoDir = path.join(tmpDir, 'repo');
    const worktreesDir = path.join(tmpDir, 'worktrees');
    const stateDbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(worktreesDir, { recursive: true });
    await initObsGitRepo(repoDir);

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
      LEAF_COMPACT_AT_TOKENS: '200000',
    };

    try {
      const now = Date.now();
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'root', 'idle', ?, ?)`)
        .run(repoDir, now);
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I3719', 3719, '3-axis worker observability', 'doing', 2, ?, ?)`)
        .run(now, now);

      // Worker 1: worktree worker with measured context watermark, context_generation=2, resumable session, dirty file
      const del1 = await runCtx(
        ['delegate', 'agy', 'Work on feature', '--issue', 'I3719', '--id', 'w-obs-1', '--worktree', '--worktree-glob', 'src/**', '--json'],
        env,
        repoDir,
      );
      assert.equal(del1.code, 0, del1.stderr);
      const w1 = JSON.parse(del1.stdout) as { workDir: string };
      await fsp.writeFile(path.join(w1.workDir, 'src', 'dirty-wip.ts'), 'export const wip = true;\n');

      kernel.db.raw.prepare(`UPDATE actors SET context_generation = 2 WHERE id = 'w-obs-1'`).run();
      kernel.db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('msg-obs-1', 'w-obs-1', 'turn-1', 'assistant', 'delegate', 'turn 1 done', NULL, 200, 1, ?, ?)`,
        )
        .run(
          now + 100,
          JSON.stringify({ contextTokens: 62_000, externalSessionId: 'ext-sess-obs-1' }),
        );

      // Worker 2: directory-bound worker with NO measured context (must show unknown/200000, NOT 0/200000)
      const del2 = await runCtx(
        ['delegate', 'agy', 'Audit only', '--issue', 'I3719', '--id', 'w-obs-dir', '--work-dir', repoDir, '--json'],
        env,
        repoDir,
      );
      assert.equal(del2.code, 0, del2.stderr);

      // Verify `ctx ps --json` separates all 3 axes cleanly
      const psJsonRes = await runCtx(['ps', '--json'], env, repoDir);
      assert.equal(psJsonRes.code, 0, psJsonRes.stderr);
      const psJson = JSON.parse(psJsonRes.stdout) as {
        actors: Array<{
          id: string;
          liveness: {
            status: string;
            processState: string;
            sessionId: string | null;
            sessionResumable: boolean;
          };
          context: {
            used: number | null;
            cap: number;
            ctx: string;
            remaining: number | null;
            contextGeneration: number;
          };
          workspaceState: {
            kind: string;
            branch: string | null;
            gitStatus: string;
            dirtyFiles: number | null;
            writeScope: string[];
          };
        }>;
      };
      const obs1 = psJson.actors.find((a) => a.id === 'w-obs-1');
      assert.ok(obs1, 'w-obs-1 must appear in ctx ps --json');
      assert.equal(obs1.liveness.processState, 'idle');
      assert.equal(obs1.liveness.sessionId, 'ext-sess-obs-1');
      assert.equal(obs1.liveness.sessionResumable, true);
      assert.equal(obs1.context.used, 62_000);
      assert.equal(obs1.context.cap, 200_000);
      assert.equal(obs1.context.ctx, '62000/200000');
      assert.equal(obs1.context.remaining, 138_000);
      assert.equal(obs1.context.contextGeneration, 2);
      assert.equal(obs1.workspaceState.kind, 'worktree');
      assert.equal(obs1.workspaceState.branch, 'leaf/w-obs-1/head');
      assert.equal(obs1.workspaceState.gitStatus, 'dirty');
      assert.equal(obs1.workspaceState.dirtyFiles, 1);
      assert.deepEqual(obs1.workspaceState.writeScope, ['src/**']);

      const obsDir = psJson.actors.find((a) => a.id === 'w-obs-dir');
      assert.ok(obsDir, 'w-obs-dir must appear in ctx ps --json');
      assert.equal(obsDir.liveness.processState, 'idle');
      assert.equal(obsDir.liveness.sessionResumable, false);
      assert.equal(obsDir.context.used, null, 'unmeasured context MUST be null, never 0');
      assert.equal(obsDir.context.ctx, 'unknown/200000');
      assert.equal(obsDir.context.remaining, null);
      assert.equal(obsDir.workspaceState.kind, 'dir');

      // Verify human `ctx ps` and `ctx ps --full` display the 3 axes
      const psText = await runCtx(['ps'], env, repoDir);
      assert.equal(psText.code, 0, psText.stderr);
      assert.match(psText.stdout, /w-obs-1.*ctx=62000\/200000\(g2\).*session=resumable.*wt=leaf\/w-obs-1\/head\(dirty:1\)/);
      assert.doesNotMatch(psText.stdout, /scope=ro/);

      const psFull = await runCtx(['ps', '--full'], env, repoDir);
      assert.equal(psFull.code, 0, psFull.stderr);
      assert.match(psFull.stdout, /w-obs-1.*proc=idle\(resumable\)\tctx=62000\/200000\(g2\)\tws=worktree:leaf\/w-obs-1\/head\(dirty:1\)/);
      assert.match(psFull.stdout, /w-obs-dir.*proc=idle\tctx=unknown\/200000\(g0\)\tws=dir/);

      // Verify `ctx show w-obs-1` (text + json) cleanly separates all 3 axes
      const showDirtyText = await runCtx(['show', 'w-obs-1'], env, repoDir);
      assert.equal(showDirtyText.code, 0, showDirtyText.stderr);
      assert.match(showDirtyText.stdout, /liveness: process=idle session=resumable\(ext-sess-obs-1\)/);
      assert.match(showDirtyText.stdout, /context_watermark: ctx=62000\/200000 gen=2 compacts=0 remaining=138000/);
      assert.match(showDirtyText.stdout, /workspace: kind=worktree branch=leaf\/w-obs-1\/head git=dirty\(1\) scope=src\/\*\*/);

      // Commit the dirty file -> workspace flips from dirty(1) to clean.
      await git(w1.workDir, ['add', 'src/dirty-wip.ts']);
      await git(w1.workDir, ['commit', '-q', '-m', 'commit dirty wip']);

      const showCleanJson = await runCtx(['show', 'w-obs-1', '--json'], env, repoDir);
      assert.equal(showCleanJson.code, 0, showCleanJson.stderr);
      const cleanObj = JSON.parse(showCleanJson.stdout) as {
        workspaceState: { gitStatus: string; dirtyFiles: number };
      };
      assert.equal(cleanObj.workspaceState.gitStatus, 'clean');
      assert.equal(cleanObj.workspaceState.dirtyFiles, 0);

      // Verify a running actor with NO sessionId reports sessionResumable=false, and a closed
      // worktree actor in `ctx ps --all --json` skips git status probing (gitStatus='unknown').
      kernel.db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, read_only, workspace_json, updated_at)
           VALUES ('w-running-nosid', 'worker', 'w-running-nosid', 'root', 'running', ?, 0, ?, ?),
                  ('w-closed-wt', 'worker', 'w-closed-wt', 'root', 'closed', ?, 0, ?, ?)`,
        )
        .run(
          repoDir,
          JSON.stringify({ kind: 'dir', root: repoDir }),
          now + 200,
          repoDir,
          JSON.stringify({
            kind: 'worktree',
            id: 'w-closed-wt',
            root: repoDir,
            repo: repoDir,
            branch: 'leaf/w-closed-wt',
            writeScope: ['.'],
          }),
          now + 200,
        );
      const psAllRes = await runCtx(['ps', '--all', '--json'], env, repoDir);
      assert.equal(psAllRes.code, 0, psAllRes.stderr);
      const psAll = JSON.parse(psAllRes.stdout) as {
        actors: Array<{
          id: string;
          liveness: { processState: string; sessionId: string | null; sessionResumable: boolean };
          workspaceState: { gitStatus: string; dirtyFiles: number | null };
        }>;
      };
      const runningNoSid = psAll.actors.find((a) => a.id === 'w-running-nosid');
      assert.ok(runningNoSid);
      assert.equal(runningNoSid.liveness.processState, 'running');
      assert.equal(runningNoSid.liveness.sessionId, null);
      assert.equal(runningNoSid.liveness.sessionResumable, false);

      const closedWt = psAll.actors.find((a) => a.id === 'w-closed-wt');
      assert.ok(closedWt);
      assert.equal(closedWt.workspaceState.gitStatus, 'unknown');
      assert.equal(closedWt.workspaceState.dirtyFiles, null);
    } finally {
      await kernel.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('canonical workspace_json actors support native Git integration and actor cleanup without leaking worktrees/branches', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-canonical-worktree-cleanup-'));
    const repoDir = path.join(tmpDir, 'repo');
    const worktreesDir = path.join(tmpDir, 'worktrees');
    const stateDbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(worktreesDir, { recursive: true });
    await initObsGitRepo(repoDir);

    const wtMergeDir = path.join(worktreesDir, 'w-wt-merge');
    const wtKillDir = path.join(worktreesDir, 'w-wt-kill');
    await git(repoDir, ['worktree', 'add', '-b', 'leaf/w-wt-merge', wtMergeDir, 'HEAD']);
    await git(repoDir, ['worktree', 'add', '-b', 'leaf/w-wt-kill', wtKillDir, 'HEAD']);
    await fsp.writeFile(path.join(wtMergeDir, 'src', 'feature.ts'), 'export const feature = 1;\n');
    await git(wtMergeDir, ['add', 'src/feature.ts']);
    await git(wtMergeDir, ['commit', '-q', '-m', 'worktree feature commit']);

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

    const now = Date.now();
    kernel.db.raw
      .prepare(
        `INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, read_only, updated_at)
         VALUES ('root', 'root', 'root', 'idle', ?, 0, ?)`,
      )
      .run(repoDir, now);
    kernel.db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, read_only, workspace_json, updated_at)
         VALUES ('w-wt-merge', 'worker', 'w-wt-merge', 'root', 'idle', ?, 0, ?, ?),
                ('w-wt-kill', 'worker', 'w-wt-kill', 'root', 'idle', ?, 0, ?, ?),
                ('w-no-wt', 'worker', 'w-no-wt', 'root', 'idle', ?, 0, NULL, ?)`,
      )
      .run(
        wtMergeDir,
        JSON.stringify({ kind: 'worktree', id: 'w-wt-merge', root: wtMergeDir, repo: repoDir, branch: 'leaf/w-wt-merge', writeScope: ['src/**'] }),
        now,
        wtKillDir,
        JSON.stringify({ kind: 'worktree', id: 'w-wt-kill', root: wtKillDir, repo: repoDir, branch: 'leaf/w-wt-kill', writeScope: ['src/**'] }),
        now,
        repoDir,
        now,
      );

    const env: Record<string, string> = {
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'root',
      LEAF_WORKTREE_BASE_DIR: worktreesDir,
    };

    try {
      const mergeRow = kernel.db.raw
        .prepare(`SELECT workspace_json FROM actors WHERE id = 'w-wt-merge'`)
        .get() as { workspace_json: string | null };
      assert.ok(mergeRow.workspace_json);
      assert.deepEqual(JSON.parse(mergeRow.workspace_json!).writeScope, ['src/**']);

      const killRow = kernel.db.raw
        .prepare(`SELECT workspace_json FROM actors WHERE id = 'w-wt-kill'`)
        .get() as { workspace_json: string | null };
      assert.ok(killRow.workspace_json);
      assert.equal(JSON.parse(killRow.workspace_json!).branch, 'leaf/w-wt-kill');

      const noWtRow = kernel.db.raw
        .prepare(`SELECT workspace_json FROM actors WHERE id = 'w-no-wt'`)
        .get() as { workspace_json: string | null };
      assert.equal(noWtRow.workspace_json, null);

      await git(repoDir, ['merge', '--ff-only', 'leaf/w-wt-merge']);
      const mergeRes = await runCtx(['actor', 'kill', 'w-wt-merge', '--json'], env, repoDir);
      assert.equal(mergeRes.code, 0, mergeRes.stderr);
      const mergeOut = JSON.parse(mergeRes.stdout) as { worktreeRemoved: boolean; branchDeleted: boolean };
      assert.equal(mergeOut.worktreeRemoved, true);
      assert.equal(mergeOut.branchDeleted, true);
      assert.equal(fs.existsSync(wtMergeDir), false);
      assert.equal(fs.existsSync(path.join(repoDir, 'src', 'feature.ts')), true);
      await assert.rejects(() => git(repoDir, ['rev-parse', '--verify', 'refs/heads/leaf/w-wt-merge']));

      // 2. `ctx actor kill --delete-branch` succeeds and removes worktree + branch
      const killRes = await runCtx(['actor', 'kill', 'w-wt-kill', '--delete-branch', '--json'], env, repoDir);
      assert.equal(killRes.code, 0, killRes.stderr);
      const killOut = JSON.parse(killRes.stdout) as { worktreeRemoved: boolean; branchDeleted: boolean };
      assert.equal(killOut.worktreeRemoved, true);
      assert.equal(killOut.branchDeleted, true);
      assert.equal(fs.existsSync(wtKillDir), false);
      await assert.rejects(() => git(repoDir, ['rev-parse', '--verify', 'refs/heads/leaf/w-wt-kill']));
    } finally {
      await kernel.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P1 legacy kind=ro/read_only=1 rows degrade safely to kind=dir on read, writes reject kind=ro, and mismatched workDir vs workspace.root is rejected', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d4-1-upsert-inv-'));
    const repoDir = path.join(tmpDir, 'repo');
    const otherDir = path.join(tmpDir, 'other');
    const stateDbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    await fsp.mkdir(repoDir, { recursive: true });
    await fsp.mkdir(otherDir, { recursive: true });
    await fsp.mkdir(tracesDir, { recursive: true });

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
    };
    const ctxEnv = loadCtxEnv(cleanCtxTestEnv(env), repoDir);

    try {
      const now = Date.now();
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'root', 'idle', ?, ?)`)
        .run(repoDir, now);

      // Seed a historical DB row persisted before (read_only=1, workspace_json kind='ro')
      kernel.db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, read_only, workspace_json, updated_at)
           VALUES ('w-legacy-ro', 'worker', 'w-legacy-ro', 'root', 'idle', ?, 1, ?, ?)`,
        )
        .run(repoDir, JSON.stringify({ kind: 'ro', root: repoDir }), now);

      // Reading legacy row via actor.get & ctx show degrades cleanly to kind='dir' without crashing
      const legacyActor = await withKernelClient(ctxEnv, (client) =>
        client.request<{ workspace?: { kind: string; root: string } } | null>({
          op: 'actor.get',
          actorId: 'w-legacy-ro',
        }),
      );
      assert.deepEqual(legacyActor?.workspace, { kind: 'dir', root: repoDir });

      const showLegacy = await runCtx(['show', 'w-legacy-ro', '--json'], env, repoDir);
      assert.equal(showLegacy.code, 0, showLegacy.stderr);
      const showLegacyObj = JSON.parse(showLegacy.stdout) as {
        workspace?: { kind: string; root: string };
        workspaceState: { kind: string; root: string };
      };
      assert.deepEqual(showLegacyObj.workspace, { kind: 'dir', root: repoDir });
      assert.equal(showLegacyObj.workspaceState.kind, 'dir');
      assert.equal(showLegacyObj.workspaceState.root, repoDir);

      // Upsert same workDir on legacy row -> normalizes read_only=0 and workspace_json kind='dir'
      await withKernelClient(ctxEnv, (client) =>
        client.request({
          op: 'actor.upsert',
          actor: {
            id: 'w-legacy-ro',
            kind: 'worker',
            name: 'w-legacy-ro',
            parentId: 'root',
            workDir: repoDir,
          },
        }),
      );
      const after = kernel.db.raw
        .prepare(`SELECT read_only, workspace_json FROM actors WHERE id = 'w-legacy-ro'`)
        .get() as { read_only: number; workspace_json: string };
      assert.equal(after.read_only, 0);
      assert.deepEqual(JSON.parse(after.workspace_json), { kind: 'dir', root: repoDir });

      // Reject mismatched explicit workDir vs workspace.root on actor.upsert and actor.patch
      await assert.rejects(
        () =>
          withKernelClient(ctxEnv, (client) =>
            client.request({
              op: 'actor.upsert',
              actor: {
                id: 'w-mismatch',
                kind: 'worker',
                name: 'w-mismatch',
                parentId: 'root',
                workDir: otherDir,
                workspace: { kind: 'dir', root: repoDir },
              },
            }),
          ),
        /Mismatched explicit workDir/,
      );
      await assert.rejects(
        () =>
          withKernelClient(ctxEnv, (client) =>
            client.request({
              op: 'actor.patch',
              actorId: 'w-legacy-ro',
              patch: {
                workDir: otherDir,
                workspace: { kind: 'dir', root: repoDir },
              },
            }),
          ),
        /Mismatched explicit workDir/,
      );

      // Reject deprecated workspace.kind='ro' on BOTH actor.upsert and actor.patch
      await assert.rejects(
        () =>
          withKernelClient(ctxEnv, (client) =>
            client.request({
              op: 'actor.upsert',
              actor: {
                id: 'w-ro-reject',
                kind: 'worker',
                name: 'w-ro-reject',
                parentId: 'root',
                workspace: {
                  kind: 'ro',
                  root: repoDir,
                } as unknown as import('../../platform/src/index.ts').ActorWorkspaceBinding,
              },
            }),
          ),
        /Invalid workspace\.kind "ro"/,
      );
      await assert.rejects(
        () =>
          withKernelClient(ctxEnv, (client) =>
            client.request({
              op: 'actor.patch',
              actorId: 'w-legacy-ro',
              patch: {
                workspace: {
                  kind: 'ro',
                  root: repoDir,
                } as unknown as import('../../platform/src/index.ts').ActorWorkspaceBinding,
              },
            }),
          ),
        /Invalid workspace\.kind "ro"/,
      );

      // Reject deprecated readOnly=true on BOTH actor.upsert and actor.patch with INVALID_ARGUMENT
      await assert.rejects(
        () =>
          withKernelClient(ctxEnv, (client) =>
            client.request({
              op: 'actor.upsert',
              actor: {
                id: 'w-ro-bool-reject',
                kind: 'worker',
                name: 'w-ro-bool-reject',
                parentId: 'root',
                workDir: repoDir,
                readOnly: true,
              } as unknown as import('../../kernel/src/index.ts').ActorUpsertInput,
            }),
          ),
        (err: unknown) => {
          const e = err as { code?: string; message?: string };
          assert.equal(e.code, 'INVALID_ARGUMENT');
          assert.match(String(e.message ?? ''), /Actor readOnly=true is no longer supported/);
          return true;
        },
      );
      await assert.rejects(
        () =>
          withKernelClient(ctxEnv, (client) =>
            client.request({
              op: 'actor.patch',
              actorId: 'w-legacy-ro',
              patch: {
                readOnly: true,
              } as unknown as import('../../kernel/src/index.ts').ActorPatchInput,
            }),
          ),
        (err: unknown) => {
          const e = err as { code?: string; message?: string };
          assert.equal(e.code, 'INVALID_ARGUMENT');
          assert.match(String(e.message ?? ''), /Actor readOnly=true is no longer supported/);
          return true;
        },
      );

      // Legacy clients sending readOnly: false MUST remain accepted on both actor.upsert and actor.patch
      await withKernelClient(ctxEnv, (client) =>
        client.request({
          op: 'actor.upsert',
          actor: {
            id: 'w-ro-false-compat',
            kind: 'worker',
            name: 'w-ro-false-compat',
            parentId: 'root',
            workDir: repoDir,
            readOnly: false,
          } as unknown as import('../../kernel/src/index.ts').ActorUpsertInput,
        }),
      );
      await withKernelClient(ctxEnv, (client) =>
        client.request({
          op: 'actor.patch',
          actorId: 'w-ro-false-compat',
          patch: {
            workDir: otherDir,
            readOnly: false,
          } as unknown as import('../../kernel/src/index.ts').ActorPatchInput,
        }),
      );

      // Rebinding workspace or workDir via actor.patch MUST reset legacy read_only=1 column to 0
      kernel.db.raw
        .prepare(`UPDATE actors SET read_only = 1 WHERE id = ?`)
        .run('w-legacy-ro');
      await withKernelClient(ctxEnv, (client) =>
        client.request({
          op: 'actor.patch',
          actorId: 'w-legacy-ro',
          patch: { workspace: { kind: 'dir', root: otherDir } },
        }),
      );
      const afterPatchWs = kernel.db.raw
        .prepare(`SELECT read_only, work_dir FROM actors WHERE id = 'w-legacy-ro'`)
        .get() as { read_only: number; work_dir: string };
      assert.equal(afterPatchWs.read_only, 0);
      assert.equal(afterPatchWs.work_dir, otherDir);

      kernel.db.raw
        .prepare(`UPDATE actors SET read_only = 1 WHERE id = ?`)
        .run('w-legacy-ro');
      await withKernelClient(ctxEnv, (client) =>
        client.request({
          op: 'actor.patch',
          actorId: 'w-legacy-ro',
          patch: { workDir: repoDir },
        }),
      );
      const afterPatchDir = kernel.db.raw
        .prepare(`SELECT read_only, work_dir FROM actors WHERE id = 'w-legacy-ro'`)
        .get() as { read_only: number; work_dir: string };
      assert.equal(afterPatchDir.read_only, 0);
      assert.equal(afterPatchDir.work_dir, repoDir);
    } finally {
      await kernel.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('worktree subdirectory preservation on ctx delegate --work-dir <repo>/<subdir> --worktree', () => {
  it('preserves repo subdirectory in actor.workDir while keeping workspace.root at worktree root and cleans up cleanly', async () => {
    const fx = await createScopeKernelFixture({
      prefix: 'leaf-wt-subdir-',
      files: {
        'README.md': '# Repo Root\n',
        'sub/hello.txt': 'hello from subdir\n',
        'packages/app/index.ts': 'export const app = 1;\n',
      },
      commitMessage: 'init monorepo',
      issues: [['I1', 1, 'Subdir worktree test']],
    });
    try {
      const subDir = path.join(fx.repoDir, 'sub');
      const nestedDir = path.join(fx.repoDir, 'packages', 'app');

      // 1. Direct provisionActorWorktree preserves relSubdir while keeping worktreePath at git root
      const directMeta = await provisionActorWorktree({
        actorId: 'w-subdir-direct',
        sourceDir: subDir,
        rawWorktreeFlag: true,
        worktreeBaseDir: fx.worktreesDir,
        env: fx.env,
      });
      assert.ok(directMeta);
      assert.equal(directMeta.workDir, path.join(directMeta.worktreePath, 'sub'));
      assert.ok(fs.existsSync(path.join(directMeta.worktreePath, '.git')));
      assert.ok(fs.existsSync(path.join(directMeta.workDir, 'hello.txt')));

      // 2. ctx delegate --work-dir <repo>/sub --worktree persists workDir=<wt>/sub & workspace.root=<wt>
      const spawnRes = await runCtxMain(
        ['delegate', 'api', 'Check subdir cwd', '--issue', 'I1', '--id', 'w-subdir-api', '--work-dir', subDir, '--worktree', '--json'],
        { cwd: fx.repoDir, env: fx.env },
      );
      assert.equal(spawnRes.exitCode, 0, spawnRes.stderr);
      const spawned = JSON.parse(spawnRes.stdout) as {
        id: string;
        workDir: string;
        worktree: { worktreePath: string; workDir?: string; branch: string; baseRepo: string; writeScope: string[] };
      };
      const expectedSubWorkDir = path.join(spawned.worktree.worktreePath, 'sub');
      assert.equal(spawned.workDir, expectedSubWorkDir);
      assert.equal(spawned.worktree.workDir, expectedSubWorkDir);
      assert.deepEqual(spawned.worktree.writeScope, ['.']);

      const ctxEnv = loadCtxEnv(fx.env, fx.repoDir);
      const actorRec = await withKernelClient(ctxEnv, (client) =>
        client.request<{ id: string; workDir: string; workspace?: { kind: string; root: string; branch?: string; writeScope?: string[] } }>({
          op: 'actor.get',
          actorId: 'w-subdir-api',
        }),
      );
      assert.equal(actorRec?.workDir, expectedSubWorkDir);
      assert.equal(actorRec?.workspace?.kind, 'worktree');
      assert.equal(actorRec?.workspace?.root, spawned.worktree.worktreePath);

      // 3. ctx show reports work_dir=<wt>/sub and clean git status from worktree root
      const showRes = await runCtx(['show', 'w-subdir-api', '--json'], fx.env, fx.repoDir);
      assert.equal(showRes.code, 0, showRes.stderr);
      const showObj = JSON.parse(showRes.stdout) as {
        work_dir: string;
        workspace?: { kind: string; root: string };
        workspaceState: { kind: string; root: string; gitStatus: string };
      };
      assert.equal(showObj.work_dir, expectedSubWorkDir);
      assert.equal(showObj.workspace?.root, spawned.worktree.worktreePath);
      assert.equal(showObj.workspaceState.root, spawned.worktree.worktreePath);
      assert.equal(showObj.workspaceState.gitStatus, 'clean');

      // 4. Runner delegate path resolution & API tool executor actually run inside <wt>/sub
      const wtInfo = resolveDelegateWorktreePaths(
        {
          id: 'w-subdir-api',
          kind: 'worker',
          name: 'w-subdir-api',
          status: 'idle',
          workDir: actorRec!.workDir,
          workspace: actorRec!.workspace as import('../../platform/src/index.ts').ActorWorkspaceBinding,
        } as unknown as import('../../runner/src/store-ro.ts').ActorRecord,
        [],
      );
      assert.equal(wtInfo.worktreeRoot, path.resolve(spawned.worktree.worktreePath));
      assert.equal(wtInfo.delegateCwd, path.resolve(expectedSubWorkDir));

      const toolExec = createActorToolExecutor({
        dbPath: fx.stateDbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        actorId: 'w-subdir-api',
        actorKind: 'worker',
        parentId: 'root',
        actorWorkDir: actorRec!.workDir,
        actorWorktreeRoot: actorRec!.workspace!.root,
        writeScope: actorRec!.workspace!.writeScope,
        env: { ...fx.env, LEAF_SANDBOX_MODE: 'local', LEAF_EXECD_SOCK: '' },
      });
      try {
        const batch = createToolBatch('a-subdir-1');
        const pwdOutcome = await toolExec.executeCall(batch, {
          callId: 'c-pwd',
          tool: 'bash',
          args: { command: 'pwd && ls -1 && git rev-parse --show-toplevel' },
        });
        assert.equal(pwdOutcome.record.isError, false, pwdOutcome.record.text);
        const lines = pwdOutcome.record.text.trim().split('\n').map((l) => l.trim());
        assert.equal(fs.realpathSync(lines[0]!), fs.realpathSync(expectedSubWorkDir));
        assert.ok(lines.includes('hello.txt'), `expected hello.txt in subdir ls output: ${pwdOutcome.record.text}`);
        assert.ok(!lines.includes('README.md'), `must not list repo root README.md in subdir ls output: ${pwdOutcome.record.text}`);
        assert.equal(fs.realpathSync(lines.at(-1)!), fs.realpathSync(spawned.worktree.worktreePath));

        const readOutcome = await toolExec.executeCall(batch, {
          callId: 'c-read',
          tool: 'read',
          args: { path: 'hello.txt' },
        });
        assert.equal(readOutcome.record.isError, false, readOutcome.record.text);
        assert.match(readOutcome.record.text, /hello from subdir/);
      } finally {
        await toolExec.close?.();
      }

      // 5. Relative --work-dir packages/app with --worktree-glob "packages/app/**" preserves nested subdir
      const nestedRes = await runCtxMain(
        [
          'delegate', 'api', 'Check nested subdir',
          '--issue', 'I1', '--id', 'w-subdir-nested',
          '--work-dir', 'packages/app',
          '--worktree-glob', 'packages/app/**',
          '--json',
        ],
        { cwd: fx.repoDir, env: fx.env },
      );
      assert.equal(nestedRes.exitCode, 0, nestedRes.stderr);
      const nested = JSON.parse(nestedRes.stdout) as {
        workDir: string;
        worktree: { worktreePath: string; writeScope: string[] };
      };
      assert.equal(nested.workDir, path.join(nested.worktree.worktreePath, 'packages', 'app'));
      assert.deepEqual(nested.worktree.writeScope, ['packages/app/**']);
      assert.equal(fs.realpathSync(nested.workDir), fs.realpathSync(path.join(nested.worktree.worktreePath, 'packages', 'app')));
      assert.ok(fs.existsSync(nestedDir));

      // 6. ctx actor kill cleanly removes worktree root and managed branch
      const killRes = await runCtx(['actor', 'kill', 'w-subdir-api', '--json'], fx.env, fx.repoDir);
      assert.equal(killRes.code, 0, killRes.stderr);
      const killed = JSON.parse(killRes.stdout) as { worktreeRemoved?: boolean; branchDeleted?: boolean };
      assert.equal(killed.worktreeRemoved, true);
      assert.equal(killed.branchDeleted, true);
      assert.equal(fs.existsSync(spawned.worktree.worktreePath), false);

      const killNested = await runCtx(['actor', 'kill', 'w-subdir-nested', '--json'], fx.env, fx.repoDir);
      assert.equal(killNested.code, 0, killNested.stderr);
      assert.equal(fs.existsSync(nested.worktree.worktreePath), false);
    } finally {
      await fx.close();
    }
  });

  it('fails clearly and cleans up temporary worktree and branch when target subdirectory is missing in HEAD or --base-ref', async () => {
    const fx = await createScopeKernelFixture({
      prefix: 'leaf-wt-subdir-missing-',
      files: { 'README.md': '# Repo Root\n' },
      commitMessage: 'base commit without sub',
      issues: [['I1', 1, 'Missing subdir rollback test']],
    });
    try {
      const baseOid = (await git(fx.repoDir, ['rev-parse', 'HEAD'])).trim();
      // Create an empty untracked directory (git status --porcelain ignores empty dirs, so driver.create runs!)
      const emptyUntrackedSub = path.join(fx.repoDir, 'uncommitted-empty-sub');
      fs.mkdirSync(emptyUntrackedSub, { recursive: true });

      const failUntracked = await runCtxMain(
        ['delegate', 'api', 'Should fail', '--issue', 'I1', '--id', 'w-missing-sub-1', '--work-dir', emptyUntrackedSub, '--worktree', '--json'],
        { cwd: fx.repoDir, env: fx.env },
      );
      assert.notEqual(failUntracked.exitCode, 0);
      const err1 = (JSON.parse(failUntracked.stderr) as { error: string }).error;
      assert.match(err1, /subdirectory "uncommitted-empty-sub".*does not exist in created worktree/i);
      assert.equal(fs.existsSync(path.join(fx.worktreesDir, 'w-missing-sub-1')), false);
      const branchesAfter1 = await git(fx.repoDir, ['branch', '--list', 'leaf/w-missing-sub-1/*']);
      assert.equal(branchesAfter1.trim(), '');

      // Commit a new subdir, then pass --base-ref <older commit> where that subdir did not exist yet
      const committedSub = path.join(fx.repoDir, 'later-sub');
      fs.mkdirSync(committedSub, { recursive: true });
      fs.writeFileSync(path.join(committedSub, 'file.txt'), 'later\n', 'utf8');
      await git(fx.repoDir, ['add', 'later-sub/file.txt']);
      await git(fx.repoDir, ['commit', '-m', 'add later-sub']);

      const failBaseRef = await runCtxMain(
        [
          'delegate', 'api', 'Should fail on older base-ref',
          '--issue', 'I1', '--id', 'w-missing-sub-2',
          '--work-dir', committedSub,
          '--worktree', '--base-ref', baseOid, '--json',
        ],
        { cwd: fx.repoDir, env: fx.env },
      );
      assert.notEqual(failBaseRef.exitCode, 0);
      const err2 = (JSON.parse(failBaseRef.stderr) as { error: string }).error;
      assert.match(err2, /subdirectory "later-sub".*does not exist in created worktree/i);
      assert.equal(fs.existsSync(path.join(fx.worktreesDir, 'w-missing-sub-2')), false);
      const branchesAfter2 = await git(fx.repoDir, ['branch', '--list', 'leaf/w-missing-sub-2/*']);
      assert.equal(branchesAfter2.trim(), '');

      // Kernel must still reject worktree actor.upsert when workDir escapes workspace.root
      const ctxEnv = loadCtxEnv(fx.env, fx.repoDir);
      await assert.rejects(
        () =>
          withKernelClient(ctxEnv, (client) =>
            client.request({
              op: 'actor.upsert',
              actor: {
                id: 'w-escape-wt',
                kind: 'worker',
                name: 'w-escape-wt',
                parentId: 'root',
                workDir: fx.repoDir,
                workspace: {
                  kind: 'worktree',
                  id: 'w-escape-wt',
                  root: path.join(fx.worktreesDir, 'w-escape-wt'),
                  repo: fx.repoDir,
                  branch: 'leaf/w-escape-wt/head',
                  writeScope: ['.'],
                },
              },
            }),
          ),
        /Mismatched explicit workDir/,
      );
    } finally {
      await fx.close();
    }
  });

  it('normalizes monorepo subdir --worktree-glob (relative, repo-prefixed, cross-package, negation) and keeps assertWorkDirWithinWriteScope consistent', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-mono-subdir-scope-'));
    const repoDir = path.join(tmpDir, 'mono');
    const worktreesDir = path.join(tmpDir, 'worktrees');
    await fsp.mkdir(worktreesDir, { recursive: true });
    await initTempGitRepo(repoDir, {
      files: {
        'README.md': '# Monorepo\n',
        'apps/web/src/app.ts': 'export const web = 1;\n',
        'apps/web/src/generated/auto.ts': 'export const gen = 1;\n',
        'packages/shared/src/util.ts': 'export const util = 1;\n',
      },
      commitMessage: 'init monorepo',
    });

    const webDir = path.join(repoDir, 'apps', 'web');
    const realRepo = fs.realpathSync(repoDir);
    try {
      // 1. Subdir-relative glob `src/**` maps to `apps/web/src/**` and keeps workDir at `<wt>/apps/web`
      const relMeta = await provisionActorWorktree({
        actorId: 'w-mono-rel',
        sourceDir: webDir,
        rawWorktreeFlag: true,
        worktreeGlobFlag: 'src/**',
        worktreeBaseDir: worktreesDir,
        env: process.env,
      });
      assert.ok(relMeta);
      assert.equal(fs.realpathSync(relMeta.baseRepo), realRepo);
      assert.equal(relMeta.workDir, path.join(relMeta.worktreePath, 'apps', 'web'));
      assert.deepEqual(relMeta.writeScope, ['apps/web/src/**']);
      assert.equal(
        assertWorkDirWithinWriteScope(relMeta.worktreePath, relMeta.workDir!, relMeta.writeScope),
        fs.realpathSync(relMeta.workDir!),
      );
      assert.ok(assertWithinWriteScope(relMeta.worktreePath, path.join(relMeta.worktreePath, 'apps/web/src/app.ts'), relMeta.writeScope));
      assert.throws(
        () => assertWithinWriteScope(relMeta.worktreePath, path.join(relMeta.worktreePath, 'packages/shared/src/util.ts'), relMeta.writeScope),
        WriteScopeViolationError,
      );

      // 2. Repo-root-prefixed glob `apps/web/src/**` is preserved without double-prefixing
      const prefixedMeta = await provisionActorWorktree({
        actorId: 'w-mono-prefixed',
        sourceDir: webDir,
        rawWorktreeFlag: true,
        worktreeGlobFlag: 'apps/web/src/**',
        worktreeBaseDir: worktreesDir,
        env: process.env,
      });
      assert.ok(prefixedMeta);
      assert.equal(prefixedMeta.workDir, path.join(prefixedMeta.worktreePath, 'apps', 'web'));
      assert.deepEqual(prefixedMeta.writeScope, ['apps/web/src/**']);
      assert.ok(assertWorkDirWithinWriteScope(prefixedMeta.worktreePath, prefixedMeta.workDir!, prefixedMeta.writeScope));

      // 3. Negation rule `!src/generated/**` normalizes cleanly and blocks excluded subtree
      const negMeta = await provisionActorWorktree({
        actorId: 'w-mono-neg',
        sourceDir: webDir,
        rawWorktreeFlag: true,
        worktreeGlobFlag: 'src/**,!src/generated/**',
        worktreeBaseDir: worktreesDir,
        env: process.env,
      });
      assert.ok(negMeta);
      assert.deepEqual(negMeta.writeScope, ['apps/web/src/**', '!apps/web/src/generated/**']);
      assert.ok(assertWorkDirWithinWriteScope(negMeta.worktreePath, negMeta.workDir!, negMeta.writeScope));
      assert.ok(assertWithinWriteScope(negMeta.worktreePath, path.join(negMeta.worktreePath, 'apps/web/src/app.ts'), negMeta.writeScope));
      assert.throws(
        () => assertWithinWriteScope(negMeta.worktreePath, path.join(negMeta.worktreePath, 'apps/web/src/generated/auto.ts'), negMeta.writeScope),
        WriteScopeViolationError,
      );

      // 4. Cross-package explicit scope `packages/shared/**` delegated from `apps/web` stays repo-root-relative
      //    and anchors workDir to worktree root so startup writeScope check succeeds without widening scope
      const crossMeta = await provisionActorWorktree({
        actorId: 'w-mono-cross',
        sourceDir: webDir,
        rawWorktreeFlag: true,
        worktreeGlobFlag: 'packages/shared/**',
        worktreeBaseDir: worktreesDir,
        env: process.env,
      });
      assert.ok(crossMeta);
      assert.deepEqual(crossMeta.writeScope, ['packages/shared/**']);
      assert.equal(crossMeta.workDir, undefined);
      assert.equal(
        assertWorkDirWithinWriteScope(crossMeta.worktreePath, crossMeta.workDir ?? crossMeta.worktreePath, crossMeta.writeScope),
        fs.realpathSync(crossMeta.worktreePath),
      );
      assert.ok(assertWithinWriteScope(crossMeta.worktreePath, path.join(crossMeta.worktreePath, 'packages/shared/src/util.ts'), crossMeta.writeScope));
      assert.throws(
        () => assertWithinWriteScope(crossMeta.worktreePath, path.join(crossMeta.worktreePath, 'apps/web/src/app.ts'), crossMeta.writeScope),
        WriteScopeViolationError,
      );

      // 5. Mixed subdir + cross-package glob preserves subdir workDir and allows both scopes
      const mixedMeta = await provisionActorWorktree({
        actorId: 'w-mono-mixed',
        sourceDir: webDir,
        rawWorktreeFlag: true,
        worktreeGlobFlag: 'src/**,packages/shared/**',
        worktreeBaseDir: worktreesDir,
        env: process.env,
      });
      assert.ok(mixedMeta);
      assert.deepEqual(mixedMeta.writeScope, ['apps/web/src/**', 'packages/shared/**']);
      assert.equal(mixedMeta.workDir, path.join(mixedMeta.worktreePath, 'apps', 'web'));
      assert.ok(assertWorkDirWithinWriteScope(mixedMeta.worktreePath, mixedMeta.workDir!, mixedMeta.writeScope));
      assert.ok(assertWithinWriteScope(mixedMeta.worktreePath, path.join(mixedMeta.worktreePath, 'apps/web/src/app.ts'), mixedMeta.writeScope));
      assert.ok(assertWithinWriteScope(mixedMeta.worktreePath, path.join(mixedMeta.worktreePath, 'packages/shared/src/util.ts'), mixedMeta.writeScope));
      assert.throws(
        () => assertWithinWriteScope(mixedMeta.worktreePath, path.join(mixedMeta.worktreePath, 'README.md'), mixedMeta.writeScope),
        WriteScopeViolationError,
      );

      // 6. Traversal in negation and negation-only scopes fail closed without creating worktrees
      for (const badGlob of ['!../outside/**', 'src/**,!../outside/**', '!src/generated/**']) {
        await assert.rejects(
          () =>
            provisionActorWorktree({
              actorId: 'w-mono-bad',
              sourceDir: webDir,
              rawWorktreeFlag: true,
              worktreeGlobFlag: badGlob,
              worktreeBaseDir: worktreesDir,
              env: process.env,
            }),
          /forbidden|positive include/i,
        );
      }
      assert.equal(fs.existsSync(path.join(worktreesDir, 'w-mono-bad')), false);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
