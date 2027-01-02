// Consolidated ctx delegate contracts: auto-doing promotion, --worktree arg parsing,
// Codex/Devin routing, hard --issue gate, --work-dir borrow guard, --base-ref, roleModels,
// and fresh-install coldstart delegate auto & API/onboarding routing.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  RUNNER_CAPACITY_META_KEY,
  startKernel,
  type ActorRecord,
  type KernelRuntime,
} from '../../kernel/src/index.ts';
import {
  OFFICIAL_PROVIDER_DEFAULT_MODELS,
  parseActorWorkspaceBindingJson,
  RELEASE_CANARY_ACTOR_ID,
  PolicyStore,
  resolveActorRoleModelPolicy,
} from '../../platform/src/index.ts';
import { ReadOnlyLocalStore, RuntimeRegistry } from '../../runner/src/index.ts';
import { openReadOnlyDb, queryPsActorsSnapshot } from '../../store/src/index.ts';
import { buildActorWorkspaceBinding, lookupActorWorktreeMeta } from '../src/ctx/worktree-lifecycle.ts';
import { normalizeWaitSpecArg } from '../src/ctx/commands/wait-list.ts';
import { parseDelegateNodeRoutingFlags } from '../src/ctx/commands/work-args.ts';
import { cmdDelegate, parseWorktreeCommandArgs } from '../src/ctx/commands/work.ts';
import { loadCtxEnv, type CtxEnv } from '../src/ctx/env.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { createDynamicRuntimesTracker } from '../src/node-daemon-runtime.ts';
import { createNodeRequirementReader } from '../src/runner-daemon-helpers.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { git, initTempGitRepo, makeTempGitRepo } from './helpers/git.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { captureStdio, runCtx } from './helpers/stdio.ts';
import { createTempDirTracker, makeTmpDir } from './helpers/tmp.ts';
import { startGateway } from '../../gateway/src/index.ts';
import { readCliDispatchBlockReason, type FetchLike } from '../../node/src/index.ts';
import { resolveDelegateTarget } from '../src/ctx/commands/delegate-target.ts';
import { installAuthenticatedCli, installSignedOutCli } from './helpers/authenticated-cli.ts';
import { createOfflineFetch, makeFakeExecutable } from './helpers/stubs.ts';
import { runLeafSetup, runLeafSetupCli } from '../src/doctor-setup.ts';

interface DelegateKernelFixture {
  tmp: string;
  stateDbPath: string;
  tracesDir: string;
  socketPath: string;
  workDir: string;
  worktreesDir: string;
  kernel: KernelRuntime;
  client: KernelClient;
  env: NodeJS.ProcessEnv;
  close: () => Promise<void>;
}

async function startDelegateFixture(opts: {
  tmp: string;
  initGit?: boolean;
  worktreesRel?: string;
  rootId?: string;
  rootExtra?: Record<string, unknown>;
  localSandbox?: boolean;
  issues?: Array<{ id: string; num: number; title: string; status: string; assigneeId?: string | null }>;
}): Promise<DelegateKernelFixture> {
  const stateDbPath = path.join(opts.tmp, 'state.db');
  const tracesDir = path.join(opts.tmp, 'traces');
  const socketPath = path.join(opts.tmp, 'kernel.sock');
  const workDir = path.join(opts.tmp, 'repo');
  const worktreesDir = path.join(opts.tmp, ...(opts.worktreesRel ? opts.worktreesRel.split('/') : ['worktrees']));
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  if (opts.initGit) {
    makeTempGitRepo('', { dir: workDir });
  } else {
    fs.mkdirSync(workDir, { recursive: true });
  }

  const kernelEnv = cleanCtxTestEnv(opts.localSandbox ? { LEAF_SANDBOX_MODE: 'local' } : undefined);
  const kernel = await startKernel(
    {
      stateDbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      ...(opts.localSandbox ? { commandWorktreeRoot: workDir } : {}),
    },
    kernelEnv,
  );

  const client = new KernelClient(socketPath, { env: kernelEnv });
  await client.connect();
  const rootId = opts.rootId ?? 'root';
  await client.request({
    op: 'actor.upsert',
    actor: { id: rootId, kind: 'root', name: 'Master', status: 'idle', workDir, ...opts.rootExtra },
  });
  for (const issue of opts.issues ?? []) {
    await client.request({ op: 'issue.create', issue });
  }

  const env = cleanCtxTestEnv({
    LEAF_STATE_DB: stateDbPath,
    LEAF_TRACES_DIR: tracesDir,
    LEAF_KERNEL_SOCK: socketPath,
    LEAF_ACTOR_ID: rootId,
    LEAF_WORKTREE_BASE_DIR: worktreesDir,
  });

  return {
    tmp: opts.tmp,
    stateDbPath,
    tracesDir,
    socketPath,
    workDir,
    worktreesDir,
    kernel,
    client,
    env,
    async close() {
      await client.close().catch(() => {});
      await kernel.stop().catch(() => {});
    },
  };
}

describe('ctx delegate automatic todo -> doing promotion', () => {
  const { makeDir, cleanup } = createTempDirTracker('leaf-i3528-auto-doing-');
  afterEach(cleanup);

  it('assigns several issues, consults without taking over, and merges through the CLI', async t => {
    const fx = await startDelegateFixture({
      tmp: makeDir(), issues: [1, 2, 3].map(num => ({ id: 'I' + num, num, title: 'Draft', status: 'doing', assigneeId: 'root' })),
    });
    t.after(fx.close);
    const db = fx.kernel.db.raw;
    const run = (...args: string[]) => runCtxMain(args, { env: { ...fx.env, LEAF_CTX_PROXY_SOCK: '' }, cwd: fx.workDir });
    const ok = async (...args: string[]) => {
      const res = await run(...args);
      assert.equal(res.exitCode, 0, res.stderr);
    };
    const lead = (id: string) => db.prepare('SELECT lead_actor_id FROM issues WHERE id=?').get(id)?.lead_actor_id;
    await ok('delegate', 'agy', 'Build', '--issue', 'I1,I2', '--assign', '--id', 'writer');
    assert.deepEqual([lead('I1'), lead('I2')], ['writer', 'writer']);
    await ok('delegate', 'agy', 'Check', '--issue', 'I3', '--lead', '--id', 'reviewer');
    await ok('post', '--to', 'reviewer', '--ref', 'I2', '-m', 'Review');
    assert.ok(db.prepare("SELECT 1 FROM actor_issues WHERE actor_id='reviewer' AND issue_id='I2'").get());
    assert.equal(lead('I2'), 'writer');
    await ok('post', '--to', 'reviewer', '--ref', 'I2', '--assign', '-m', 'Take over');
    assert.deepEqual([lead('I1'), lead('I2')], ['writer', 'reviewer']);
    await ok('issue', 'create', '--title', 'Child', '--parent', 'I2');
    assert.equal(lead('I4'), 'reviewer');
    await ok('issue', 'create', '--title', 'Override', '--parent', 'I2', '--assign', 'writer');
    assert.equal(lead('I5'), 'writer');
    await ok('issue', 'create', '--title', 'No lead', '--parent', 'I2', '--assign', 'none');
    assert.equal(lead('I6'), null);
    await ok('issue', 'set', 'I2', '--assign', 'root');
    assert.equal(lead('I2'), null);
    await ok('issue', 'set', 'I6', '--assign', 'writer');
    assert.equal(lead('I6'), 'writer');
    assert.notEqual((await run('post', '--to', 'writer,reviewer', '--assign', '--ref', 'I2', '-m', 'Bad')).exitCode, 0);
    assert.notEqual((await run('issue', 'merge', 'I4', 'I1', '--into', 'I1')).exitCode, 0);
    assert.equal(lead('I4'), 'reviewer');
    await ok('issue', 'merge', 'I3', 'I4', '--into', 'I1');
    for (const id of ['I3', 'I4']) {
      assert.equal(lead(id), null);
      assert.equal(db.prepare("SELECT json_extract(meta,'$.mergedInto') dst FROM issues WHERE id=? AND status='done'").get(id)?.dst, 'I1');
    }
    await ok('issue', 'merge', 'I3', 'I4', '--into', 'I1');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM inbox WHERE json_extract(payload,'$.issueHandoff.kind')='merge'").get()?.n, 1);
  });

  it('delegates issue sessions, promotes a candidate and returns coordination to root', async t => {
    const fx = await startDelegateFixture({
      tmp: makeDir(), issues: [{ id: 'I1', num: 1, title: 'Draft', status: 'doing', assigneeId: 'root' }],
    });
    t.after(() => fx.close());
    const run = (...args: string[]) => runCtxMain(args, { env: { ...fx.env, LEAF_CTX_PROXY_SOCK: '' }, cwd: fx.workDir });
    const delegate = (id: string, ...flags: string[]) => run('delegate', 'agy', ...flags, 'Draft', '--issue', 'I1', '--id', id);
    assert.equal((await delegate('mixed', '--candidate', '--lead')).exitCode, 1);
    for (const role of ['lead', 'candidate', 'ephemeral']) {
      const result = await delegate('test-' + role, '--' + role);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(fx.kernel.db.raw.prepare('SELECT role FROM actor_issue_sessions WHERE actor_id=?').get('test-' + role)?.role, role);
    }
    for (const [id, epoch] of [['test-candidate', 2], ['none', 3]] as const) {
      const result = await run('issue', 'set', 'I1', '--lead', id);
      assert.equal(result.exitCode, 0, result.stderr);
      const row = fx.kernel.db.raw.prepare('SELECT * FROM issues WHERE id=?').get('I1');
      assert.equal(row?.assignee_id, 'root');
      assert.equal(row?.lead_actor_id, id === 'none' ? null : id);
      assert.equal(row?.lead_epoch, epoch);
    }
  });

  it('checks desktop authorization after resolving auto and qualified models, before creating a worker', async t => {
    const fx = await startDelegateFixture({
      tmp: makeTmpDir('leaf-cli-imports-'), issues: [{ id: 'I100', num: 100, title: 'Check imports', status: 'todo' }],
    });
    t.after(async () => {
      await fx.close();
      fs.rmSync(fx.tmp, { recursive: true, force: true });
    });
    const settingsPath = path.join(fx.tmp, 'settings.json');
    const save = (codingCliIds?: string[]) => fs.writeFileSync(settingsPath, JSON.stringify({
      rootRuntime: 'codex-cli', 'desktop.imports': { codingCliIds },
    }));
    const delegate = (target: string, ...extra: string[]) => runCtxMain(
      ['delegate', target, 'Check task', '--issue', 'I100', ...extra],
      { env: { ...fx.env, LEAF_CTX_PROXY_SOCK: '' }, cwd: fx.workDir },
    );
    save(['cli-antigravity']);
    for (const args of [['codex'], ['codex/gpt-5'], ['auto'], ['auto', '--model', 'claude/sonnet']] as const) {
      const res = await delegate(...args);
      assert.equal(res.exitCode, 1, res.stdout);
      assert.match(res.stderr, /cli_not_authorized.*设置 → 本机编码 CLI → 管理/);
    }
    assert.equal(fx.kernel.db.raw.prepare("SELECT id FROM actors WHERE kind='worker'").get(), undefined);
    assert.equal(fx.kernel.db.raw.prepare("SELECT status FROM issues WHERE id='I100'").get()?.status, 'todo');
    assert.equal((await delegate('agy')).exitCode, 0);
    save([]);
    assert.match((await delegate('agy')).stderr, /cli_not_authorized/);
    assert.equal((await delegate('api:openai/gpt-4o')).exitCode, 0);
    save();
    assert.equal((await delegate('codex')).exitCode, 0);
  });

  it('auto-transitions todo -> doing on ctx delegate --issue, emits sync action, never mutates doing, and rejects missing/closed issues', async () => {
    const fx = await startDelegateFixture({
      tmp: makeDir(),
      issues: [
        { id: 'I100', num: 100, title: 'Todo assigned', status: 'todo', assigneeId: 'root' },
        { id: 'I101', num: 101, title: 'Todo unassigned', status: 'todo', assigneeId: null },
        { id: 'I102', num: 102, title: 'Already doing', status: 'doing', assigneeId: 'root' },
        { id: 'I103', num: 103, title: 'In review', status: 'doing', assigneeId: 'root' },
        { id: 'I104', num: 104, title: 'Already done', status: 'done', assigneeId: 'root' },
        { id: 'I105', num: 105, title: 'Already cancelled', status: 'cancelled', assigneeId: 'root' },
        { id: 'I106', num: 106, title: 'Todo for patch', status: 'todo', assigneeId: 'root' },
      ],
    });
    const env = { ...fx.env, LEAF_CTX_PROXY_SOCK: '' };
    try {
      const beforeI100 = fx.kernel.db.raw
        .prepare(`SELECT status, updated_at FROM issues WHERE id = 'I100'`)
        .get() as { status: string; updated_at: number };
      assert.equal(beforeI100.status, 'todo');
      await new Promise((r) => setTimeout(r, 10));

      const del100 = await runCtxMain(['delegate', 'agy', 'implement backend', '--issue', 'I100', '--id', 'w-del-100', '--json'], { env, cwd: fx.workDir });
      assert.equal(del100.exitCode, 0, del100.stderr);

      const afterI100 = fx.kernel.db.raw
        .prepare(`SELECT status, assignee_id, updated_at FROM issues WHERE id = 'I100'`)
        .get() as { status: string; assignee_id: string | null; updated_at: number };
      assert.equal(afterI100.status, 'doing');
      assert.equal(afterI100.assignee_id, 'root');
      assert.ok(afterI100.updated_at > beforeI100.updated_at);

      const syncI100 = fx.kernel.db.raw
        .prepare(`SELECT op, payload FROM sync_actions WHERE entity_type = 'issue' AND entity_id = 'I100' ORDER BY seq ASC`)
        .all() as Array<{ op: string; payload: string }>;
      assert.equal(syncI100.length, 2);
      assert.equal(syncI100[1]!.op, 'upsert');
      assert.equal(JSON.parse(syncI100[1]!.payload).status, 'doing');

      const del101 = await runCtxMain(['delegate', 'agy', 'pick up unassigned', '--issue', 'I101', '--id', 'w-del-101', '--json'], { env, cwd: fx.workDir });
      assert.equal(del101.exitCode, 0, del101.stderr);
      const afterI101 = fx.kernel.db.raw.prepare(`SELECT status, assignee_id FROM issues WHERE id = 'I101'`).get() as { status: string; assignee_id: string | null };
      assert.equal(afterI101.status, 'doing');
      assert.equal(afterI101.assignee_id, 'root');

      const countSync = (id: string) =>
        (fx.kernel.db.raw.prepare(`SELECT COUNT(*) AS c FROM sync_actions WHERE entity_type = 'issue' AND entity_id = ?`).get(id) as { c: number }).c;

      for (const [id, expectedStatus] of [['I102', 'doing'], ['I103', 'doing']] as const) {
        const before = countSync(id);
        const res = await runCtxMain(['delegate', 'agy', `work on ${id}`, '--issue', id, '--id', `w-del-${id}`, '--json'], { env, cwd: fx.workDir });
        assert.equal(res.exitCode, 0, res.stderr);
        assert.equal((fx.kernel.db.raw.prepare(`SELECT status FROM issues WHERE id = ?`).get(id) as { status: string }).status, expectedStatus);
        assert.equal(countSync(id), before);
      }

      for (const [id, expectedStatus] of [['I104', 'done'], ['I105', 'cancelled']] as const) {
        const before = countSync(id);
        const res = await runCtxMain(['delegate', 'agy', `work on ${id}`, '--issue', id, '--id', `w-del-${id}`, '--json'], { env, cwd: fx.workDir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /closed/i);
        assert.equal((fx.kernel.db.raw.prepare(`SELECT status FROM issues WHERE id = ?`).get(id) as { status: string }).status, expectedStatus);
        assert.equal(countSync(id), before);
        assert.equal(fx.kernel.db.raw.prepare(`SELECT id FROM actors WHERE id = ?`).get(`w-del-${id}`), undefined);
      }

      const delMissing = await runCtxMain(['delegate', 'agy', 'ghost issue task', '--issue', 'I99999', '--id', 'w-del-missing', '--json'], { env, cwd: fx.workDir });
      assert.equal(delMissing.exitCode, 1);
      assert.match(delMissing.stderr, /I99999 not found/i);
      assert.equal(fx.kernel.db.raw.prepare(`SELECT id FROM actors WHERE id = 'w-del-missing'`).get(), undefined);

      for (const nonActiveStatus of ['held', 'exited', 'closed', 'killed']) {
        await fx.client.request({
          op: 'actor.upsert',
          actor: { id: `w-${nonActiveStatus}`, kind: 'worker', name: `${nonActiveStatus}-worker`, parentId: 'root', status: nonActiveStatus, issueId: 'I106' },
        });
      }
      assert.equal((fx.kernel.db.raw.prepare(`SELECT status FROM issues WHERE id = 'I106'`).get() as { status: string }).status, 'todo');

      await fx.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-active-patch', kind: 'worker', name: 'patch-worker', parentId: 'root', status: 'idle' },
      });
      await fx.client.request({ op: 'actor.patch', actorId: 'w-active-patch', patch: { issueId: 'I106' } });
      assert.equal((fx.kernel.db.raw.prepare(`SELECT status FROM issues WHERE id = 'I106'`).get() as { status: string }).status, 'doing');
    } finally {
      await fx.close();
    }
  });
});

describe('ctx delegate/spawn/fork --worktree arg parsing & ctx ps filters/collapse', () => {
  it('parseWorktreeCommandArgs keeps --worktree strictly 0-ary and --worktree-glob strictly 1-ary', () => {
    const p1 = parseWorktreeCommandArgs(['agy', '--worktree', 'Fix bug X'], { booleanFlags: ['isolate', 'read-only'] });
    assert.equal(p1.flags.get('worktree'), true);
    assert.deepEqual(p1.positionals, ['agy', 'Fix bug X']);

    assert.throws(
      () => parseWorktreeCommandArgs(['agy', '--worktree=packages/cli/**'], { booleanFlags: ['isolate', 'read-only'] }),
      /Flag --worktree takes no glob value; use --worktree --worktree-glob <GLOB>/,
    );

    const p3 = parseWorktreeCommandArgs(['agy', '--worktree-glob', 'packages/cli/**', '--goal', 'Explicit goal'], { booleanFlags: ['isolate', 'read-only'] });
    assert.equal(p3.flags.get('worktree-glob'), 'packages/cli/**');
    assert.equal(p3.flags.get('goal'), 'Explicit goal');

    const p4 = parseWorktreeCommandArgs(['agy', '--worktree=true', 'Fix bug'], { booleanFlags: ['isolate', 'read-only'] });
    assert.equal(p4.flags.get('worktree'), true);
    assert.deepEqual(p4.positionals, ['agy', 'Fix bug']);

    const p5 = parseWorktreeCommandArgs(['agy', '--worktree=false', 'Fix bug'], { booleanFlags: ['isolate', 'read-only'] });
    assert.equal(p5.flags.has('worktree'), false);
  });

  it('handles all ctx delegate/spawn/fork --worktree argument orders cleanly end-to-end', async () => {
    const repoDir = makeTempGitRepo('leaf-arg-repo-');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-arg-data-'));
    const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-arg-wt-'));
    const dbPath = path.join(dataDir, 'state.db');
    const tracesDir = path.join(dataDir, 'traces');
    const socketPath = path.join(dataDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    db.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('agent1', 'root', 'agent1', 'idle', ?, ?)`)
      .run(repoDir, Date.now());
    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_ACTOR_ID: 'agent1',
      LEAF_WORKTREE_BASE_DIR: wtRoot,
    });
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
      env,
    });
    await kernel.start();
    const realWtRoot = fs.realpathSync(wtRoot);
    const readGoalPayload = (actorId: string) => {
      const row = db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = ? ORDER BY seq DESC LIMIT 1`).get(actorId) as { payload: string };
      return JSON.parse(row.payload) as { goal: string; worktree?: { writeScope: string[] } };
    };

    try {
      db.raw
        .prepare(`INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I1', 1, 'Worktree arg order test', 'doing', 2, ?, ?)`)
        .run(Date.now(), Date.now());

      const d1 = await runCtxMain(['delegate', 'agy', '--worktree', '--issue', 'I1', 'my goal', '--json'], { env, cwd: repoDir });
      assert.equal(d1.exitCode, 0, d1.stderr);
      const j1 = JSON.parse(d1.stdout) as { id: string; worktree: { worktreePath: string; writeScope: string[] } };
      assert.ok(fs.realpathSync(j1.worktree.worktreePath).startsWith(`${realWtRoot}${path.sep}`));
      assert.deepEqual(j1.worktree.writeScope, ['.']);
      assert.equal(readGoalPayload(j1.id).goal, 'my goal');

      const d2 = await runCtxMain(['delegate', 'agy', 'my goal', '--issue', 'I1', '--worktree', '--json'], { env, cwd: repoDir });
      assert.equal(d2.exitCode, 0, d2.stderr);
      const j2 = JSON.parse(d2.stdout) as { id: string; worktree: { writeScope: string[] } };
      assert.deepEqual(j2.worktree.writeScope, ['.']);
      assert.equal(readGoalPayload(j2.id).goal, 'my goal');

      const d3 = await runCtxMain(['delegate', 'agy', 'my goal', '--issue', 'I1', '--worktree-glob', 'packages/cli/**', '--json'], { env, cwd: repoDir });
      assert.equal(d3.exitCode, 0, d3.stderr);
      const j3 = JSON.parse(d3.stdout) as { id: string; worktree: { writeScope: string[] } };
      assert.deepEqual(j3.worktree.writeScope, ['packages/cli/**']);
      assert.equal(readGoalPayload(j3.id).goal, 'my goal');

      const d4 = await runCtxMain(['delegate', 'agy', '--worktree', '--worktree-glob', 'packages/cli/**', '--issue', 'I1', 'my goal', '--json'], { env, cwd: repoDir });
      assert.equal(d4.exitCode, 0, d4.stderr);
      const j4 = JSON.parse(d4.stdout) as { id: string; worktree: { writeScope: string[] } };
      assert.deepEqual(j4.worktree.writeScope, ['packages/cli/**']);
      assert.equal(readGoalPayload(j4.id).goal, 'my goal');

      const empty = path.join(dataDir, 'LeafAgent');
      fs.mkdirSync(empty);
      const missing = await runCtxMain([
        'delegate', 'agy', '--issue', 'I1', '--worktree', 'missing source repo',
      ], { env: { ...env, GIT_CEILING_DIRECTORIES: dataDir }, cwd: empty });
      assert.equal(missing.exitCode, 1);
      assert.match(missing.stderr, /not inside a git repository.*--work-dir/);
      const targeted = await runCtxMain([
        'delegate', 'agy', '--issue', 'I1', '--work-dir', repoDir, '--worktree', 'continue selected project', '--json',
      ], { env, cwd: empty });
      assert.equal(targeted.exitCode, 0, targeted.stderr);
      assert.equal(JSON.parse(targeted.stdout).worktree.baseRepo, fs.realpathSync(repoDir));
      assert.deepEqual(fs.readdirSync(empty), []);

      const wip = path.join(repoDir, 'README.md');
      fs.writeFileSync(wip, 'local edits');
      const dirty = await runCtxMain([
        'delegate', 'agy', '--issue', 'I1', '--work-dir', repoDir, '--worktree', 'keep local edits', '--json',
      ], { env, cwd: empty });
      assert.equal(dirty.exitCode, 0, dirty.stderr);
      assert.match(dirty.stderr, /Warning: creating a clean worktree from HEAD\..*uncommitted.*--work-dir without --worktree/);
      const dirtyJson = JSON.parse(dirty.stdout) as {
        worktree: { worktreePath: string; sourceDirty?: Array<{ repo: string; files: string[] }> };
      };
      assert.deepEqual(dirtyJson.worktree.sourceDirty?.[0]?.files, ['README.md']);
      assert.equal(fs.readFileSync(path.join(dirtyJson.worktree.worktreePath, 'README.md'), 'utf8'), '# test repo\n');
      assert.equal(fs.readFileSync(wip, 'utf8'), 'local edits');
      fs.writeFileSync(wip, '# test repo\n');
      fs.writeFileSync(path.join(repoDir, 'new.ts'), 'local only');
      const untracked = await runCtxMain([
        'delegate', 'agy', '--issue', 'I1', '--work-dir', repoDir, '--worktree', 'keep new files', '--json',
      ], { env, cwd: empty });
      assert.equal(untracked.exitCode, 0, untracked.stderr);
      assert.match(untracked.stderr, /Warning: creating a clean worktree from HEAD\..*untracked/);
      const untrackedJson = JSON.parse(untracked.stdout) as {
        worktree: { worktreePath: string; sourceDirty?: Array<{ repo: string; files: string[] }> };
      };
      assert.deepEqual(untrackedJson.worktree.sourceDirty?.[0]?.files, ['new.ts']);
      assert.equal(fs.existsSync(path.join(untrackedJson.worktree.worktreePath, 'new.ts')), false);
      assert.equal(fs.readFileSync(path.join(repoDir, 'new.ts'), 'utf8'), 'local only');
      const inPlace = await runCtxMain([
        'delegate', 'agy', '--issue', 'I1', '--work-dir', repoDir, 'continue in place', '--json',
      ], { env, cwd: empty });
      assert.equal(inPlace.exitCode, 0, inPlace.stderr);
      // In-place delegation retains the explicit directory, even under a symlinked temp root.
      assert.equal(db.raw.prepare('SELECT work_dir FROM actors WHERE id = ?').get(JSON.parse(inPlace.stdout).id)?.work_dir, repoDir);

      const dBad = await runCtxMain(['delegate', 'agy', '--worktree=packages/cli/**', 'my goal'], { env, cwd: repoDir });
      assert.equal(dBad.exitCode, 1);
      assert.match(dBad.stderr, /Flag --worktree takes no glob value; use --worktree --worktree-glob <GLOB>/);

      const dBadExtraPos = await runCtxMain(['delegate', 'agy', 'my goal', '--worktree', 'packages/cli/**'], { env, cwd: repoDir });
      assert.equal(dBadExtraPos.exitCode, 1);
      assert.match(dBadExtraPos.stderr, /Unexpected extra positional argument/);
    } finally {
      await kernel.close();
      db.close();
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    }
  });

  it('supports ctx ps --status, --kind, --limit filters and default context-budget collapse with backwards-compatible flags', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3601-ps-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const now = Date.now();
    const hourMs = 3_600_000;
    const db = openKernelDb(dbPath);
    const ins = db.raw.prepare(`
      INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'mock/m1', ?, -1, 0, ?)
    `);

    ins.run('root', 'root', 'root', null, null, 'idle', dir, now - 10 * hourMs);
    ins.run('proj-a', 'worker', 'proj-a', 'root', 'proj-a', 'idle', dir, now - 10 * hourMs);
    ins.run('w-running-old', 'worker', 'w-running-old', 'proj-a', 'proj-a', 'running', dir, now - 5 * hourMs);
    ins.run('w-idle-recent', 'worker', 'w-idle-recent', 'proj-a', 'proj-a', 'idle', dir, now - 30 * 60_000);
    ins.run('w-idle-pending-inbox', 'worker', 'w-idle-pending-inbox', 'proj-a', 'proj-a', 'idle', dir, now - 5 * hourMs);
    db.raw
      .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at) VALUES ('w-idle-pending-inbox', 'proj-a', 'message', '{"body":"wake up"}', ?, NULL, ?)`)
      .run(now - 5_000, now - 5_000);

    ins.run('proj-held', 'worker', 'proj-held', 'root', 'proj-held', 'held', dir, now - 10_000);
    ins.run('w-idle-stale-1', 'worker', 'w-idle-stale-1', 'proj-a', 'proj-a', 'idle', dir, now - 3 * hourMs);
    ins.run('w-idle-stale-2', 'worker', 'w-idle-stale-2', 'proj-a', 'proj-a', 'idle', dir, now - 6 * hourMs);
    ins.run('w-idle-stale-3', 'worker', 'w-idle-stale-3', 'proj-a', 'proj-a', 'idle', dir, now - 8 * hourMs);
    ins.run('w-closed', 'worker', 'w-closed', 'proj-a', 'proj-a', 'closed', dir, now - 10_000);
    ins.run('w-killed', 'worker', 'w-killed', 'proj-a', 'proj-a', 'killed', dir, now - 15_000);
    ins.run(RELEASE_CANARY_ACTOR_ID, 'worker', RELEASE_CANARY_ACTOR_ID, 'root', null, 'idle', dir, now);

    assert.deepEqual(queryPsActorsSnapshot(db.raw, { statuses: ['closed'] }).actors.map((a) => a.id), ['w-closed']);
    assert.equal(queryPsActorsSnapshot(db.raw, { kinds: ['worker'], limit: 1 }).actors.length, 1);
    db.close();

    const env = cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_KERNEL_SOCK: socketPath, LEAF_ACTOR_ID: 'root' });
    try {
      const def = await runCtxMain(['ps'], { env, cwd: dir });
      assert.equal(def.exitCode, 0, def.stderr);
      assert.match(def.stdout, /^root\troot\tidle$/m);
      assert.doesNotMatch(def.stdout, /^proj-a\tworker\tidle\tparent=root$/m);
      assert.match(def.stdout, /^w-running-old\tworker\trunning\tparent=proj-a$/m);
      assert.match(def.stdout, /^w-idle-recent\tworker\tidle\tparent=proj-a$/m);
      assert.match(def.stdout, /^w-idle-pending-inbox\tworker\tidle\tparent=proj-a$/m);
      assert.match(def.stdout, /\bproj-held\b/);
      assert.doesNotMatch(def.stdout, /\bw-idle-stale-1\b/);
      assert.doesNotMatch(def.stdout, /\bw-closed\b/);
      assert.match(def.stdout, /\(\+4 idle workers >2h — pass --all or --status idle to list\)/);

      const stClosed = await runCtxMain(['ps', '--status', 'closed'], { env, cwd: dir });
      assert.equal(stClosed.exitCode, 0, stClosed.stderr);
      assert.match(stClosed.stdout, /^w-closed\tworker\tclosed/m);
      assert.doesNotMatch(stClosed.stdout, /\bw-killed\b/);
      assert.doesNotMatch(stClosed.stdout, /pass --all/);

      const stHeld = await runCtxMain(['ps', '--status', 'held'], { env, cwd: dir });
      assert.equal(stHeld.exitCode, 0, stHeld.stderr);
      assert.match(stHeld.stdout, /\bproj-held\b/);
      assert.doesNotMatch(stHeld.stdout, /pass --all/);

      const kindRes = await runCtxMain(['ps', '--kind', 'root', '--json'], { env, cwd: dir });
      assert.equal(kindRes.exitCode, 0, kindRes.stderr);
      assert.deepEqual((JSON.parse(kindRes.stdout) as { actors: Array<{ id: string }> }).actors.map((a) => a.id).sort(), ['root']);

      const limRes = await runCtxMain(['ps', '--limit', '2', '--json'], { env, cwd: dir });
      assert.equal(limRes.exitCode, 0, limRes.stderr);
      const limActors = (JSON.parse(limRes.stdout) as { actors: Array<{ id: string }> }).actors;
      assert.equal(limActors.length, 2);
      assert.equal(limActors.some((a) => a.id === RELEASE_CANARY_ACTOR_ID), false);

      const jsonDef = await runCtxMain(['ps', '--json'], { env, cwd: dir });
      assert.equal(jsonDef.exitCode, 0, jsonDef.stderr);
      const jsonIds = (JSON.parse(jsonDef.stdout) as { actors: Array<{ id: string }> }).actors.map((a) => a.id);
      assert.ok(jsonIds.includes('proj-held'));
      assert.ok(jsonIds.includes('w-idle-stale-1'));
      assert.equal(jsonIds.includes('w-closed'), false);

      const allText = await runCtxMain(['ps', '--all'], { env, cwd: dir });
      assert.equal(allText.exitCode, 0, allText.stderr);
      assert.match(allText.stdout, /\bproj-held\b/);
      assert.match(allText.stdout, /\bw-idle-stale-1\b/);
      assert.match(allText.stdout, /\bw-closed\b/);
      assert.doesNotMatch(allText.stdout, /pass --all/);

      const parentText = await runCtxMain(['ps', '--parent', 'proj-a'], { env, cwd: dir });
      assert.equal(parentText.exitCode, 0, parentText.stderr);
      assert.match(parentText.stdout, /\bw-idle-stale-1\b/);
      assert.doesNotMatch(parentText.stdout, /pass --all/);

      const deadProjFlag = await runCtxMain(['ps', '--project', 'proj-a'], { env, cwd: dir });
      assert.notEqual(deadProjFlag.exitCode, 0);
      assert.match(deadProjFlag.stderr, /Unknown flag --project/i);

      for (const [badArgs, wantExit] of [
        [['ps', '--status', 'bogus'], 1], [['ps', '--status'], 2],
        [['ps', '--kind', 'daemon'], 1], [['ps', '--kind'], 2],
        [['ps', '--limit', '0'], 2], [['ps', '--limit=-3'], 2], [['ps', '--limit', '1.5'], 2], [['ps', '--limit', 'abc'], 2], [['ps', '--limit'], 2],
      ] as Array<[string[], number]>) {
        const res = await runCtxMain(badArgs, { env, cwd: dir });
        assert.equal(res.exitCode, wantExit, `expected failure for ${badArgs.join(' ')}`);
        assert.match(res.stderr, /Invalid --(?:status|kind|limit) value/);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Codex & Devin delegate CLI routing and pure runtime observation', () => {
  const { makeDir, cleanup } = createTempDirTracker('leaf-cli-delegate-runner-');
  afterEach(cleanup);

  it('creates delegated worker actors for both `ctx delegate codex` and `ctx delegate codex/gpt-6.3-astra`', async () => {
    const fx = await startDelegateFixture({
      tmp: makeDir('leaf-cli-codex-'),
      issues: [{ id: 'I3716', num: 3716, title: 'Codex 0.179.0 delegate CLI test', status: 'doing', assigneeId: 'root' }],
    });
    try {
      const bareRes = await runCtxMain(['delegate', 'codex', 'audit bare codex delegate', '--issue', 'I3716', '--json'], { cwd: fx.workDir, env: fx.env });
      assert.equal(bareRes.exitCode, 0, bareRes.stderr);
      const bareOut = JSON.parse(bareRes.stdout) as { sandboxMode: string; id: string; cli: string; issueId: string };
      assert.equal(bareOut.sandboxMode, 'full_access');
      assert.equal(bareOut.cli, 'codex');
      assert.equal(bareOut.issueId, 'I3716');
      assert.equal((await fx.client.request<ActorRecord | null>({ op: 'actor.get', actorId: bareOut.id }))?.model, 'delegate:codex');

      const modes = new Map([[bareOut.id, 'full_access']]);
      for (const mode of ['read_only', 'workspace_write', 'full_access']) {
        const res = await runCtxMain(['delegate', 'codex', 'audit explicit mode', '--sandbox-mode', mode, '--issue', 'I3716', '--json'], { cwd: fx.workDir, env: fx.env });
        assert.equal(res.exitCode, 0, res.stderr);
        const out = JSON.parse(res.stdout) as { id: string; sandboxMode: string };
        assert.equal(out.sandboxMode, mode);
        modes.set(out.id, mode);
      }

      const astraRes = await runCtxMain(['delegate', 'codex/gpt-6.3-astra', 'audit astra codex delegate', '--issue', 'I3716', '--json'], { cwd: fx.workDir, env: fx.env });
      assert.equal(astraRes.exitCode, 0, astraRes.stderr);
      const astraOut = JSON.parse(astraRes.stdout) as { id: string; cli: string; issueId: string };
      assert.equal(astraOut.cli, 'codex/gpt-6.3-astra');
      assert.equal(astraOut.issueId, 'I3716');
      assert.equal((await fx.client.request<ActorRecord | null>({ op: 'actor.get', actorId: astraOut.id }))?.model, 'delegate:codex/gpt-6.3-astra');

      const deepRes = await runCtxMain(
        ['delegate', 'codex/gpt-6.3-astra', '--subagents', '--effort', 'max', '--timeout', '2h', '2-hour deep research', '--issue', 'I3716', '--json'],
        { cwd: fx.workDir, env: fx.env },
      );
      assert.equal(deepRes.exitCode, 0, deepRes.stderr);
      const deepOut = JSON.parse(deepRes.stdout) as { id: string; cli: string; subagents?: boolean; effort?: string; timeoutMs?: number };
      assert.equal(deepOut.cli, 'codex/gpt-6.3-astra');
      assert.equal(deepOut.subagents, true);
      assert.equal(deepOut.effort, 'max');
      assert.equal(deepOut.timeoutMs, 7_200_000);

      const roDb = openReadOnlyDb(fx.stateDbPath);
      try {
        const delegate = roDb.prepare("SELECT payload FROM inbox WHERE target_actor_id = ? AND kind = 'delegate'");
        for (const [id, mode] of modes) {
          assert.equal(JSON.parse((delegate.get(id) as { payload: string }).payload).sandboxMode, mode);
        }
        const rows = roDb.prepare('SELECT kind, payload FROM inbox WHERE target_actor_id = ? ORDER BY seq ASC').all(deepOut.id) as Array<{ kind: string; payload: string }>;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.kind, 'delegate');
        const payload = JSON.parse(rows[0]!.payload) as Record<string, unknown>;
        assert.equal(payload.goal, '2-hour deep research');
        assert.equal(payload.subagents, true);
        assert.equal(payload.effort, 'max');
        assert.equal(payload.timeoutMs, 7_200_000);
      } finally {
        roDb.close();
      }

      const persistentRes = await runCtxMain(
        ['delegate', 'codex', 'persistent run', '--issue', 'I3716', '--effort', 'persistent', '--subagents=false', '--json'],
        { cwd: fx.workDir, env: fx.env },
      );
      assert.equal(persistentRes.exitCode, 0, persistentRes.stderr);
      const persistentOut = JSON.parse(persistentRes.stdout) as { id: string; effort?: string; subagents?: boolean };
      assert.equal(persistentOut.effort, 'persistent');
      assert.equal(persistentOut.subagents, false);

      const roDb2 = openReadOnlyDb(fx.stateDbPath);
      try {
        const rows = roDb2.prepare('SELECT payload FROM inbox WHERE target_actor_id = ? ORDER BY seq DESC LIMIT 1').all(persistentOut.id) as Array<{ payload: string }>;
        assert.equal(rows.length, 1);
        const payload = JSON.parse(rows[0]!.payload) as Record<string, unknown>;
        assert.equal(payload.subagents, false);
        assert.equal(payload.effort, 'persistent');
      } finally {
        roDb2.close();
      }

      const badEffort = await runCtxMain(['delegate', 'codex', 'bad effort', '--issue', 'I3716', '--effort', 'turbo'], { cwd: fx.workDir, env: fx.env });
      assert.notEqual(badEffort.exitCode, 0);
      assert.match(badEffort.stderr, /Invalid --effort/);

      const badTimeout = await runCtxMain(['delegate', 'codex', 'bad timeout', '--issue', 'I3716', '--timeout', 'notaduration'], { cwd: fx.workDir, env: fx.env });
      assert.notEqual(badTimeout.exitCode, 0);
      assert.match(badTimeout.stderr, /Invalid --timeout/);

      const retiredGoals = await runCtxMain(['delegate', 'codex', 'retired goals', '--issue', 'I3716', '--goals'], { cwd: fx.workDir, env: fx.env });
      assert.notEqual(retiredGoals.exitCode, 0);
      assert.match(retiredGoals.stderr, /Unknown flag --goals.*--effort persistent/);
    } finally {
      await fx.close();
    }
  });

  it('validates and creates a worker actor for ctx delegate devin/gpt-6.3-astra-max', async () => {
    const fx = await startDelegateFixture({
      tmp: makeDir('leaf-d32-cli-devin-'),
      issues: [{ id: 'I3716', num: 3716, title: 'Devin D3-2 CLI test', status: 'doing', assigneeId: 'root' }],
    });
    try {
      const res = await runCtxMain(['delegate', 'devin/gpt-6.3-astra-max', 'audit devin integration', '--issue', 'I3716', '--json'], { cwd: fx.workDir, env: fx.env });
      assert.equal(res.exitCode, 0, res.stderr);
      const parsed = JSON.parse(res.stdout) as { id: string; cli: string; workDir: string; issueId: string };
      assert.equal(parsed.cli, 'devin/gpt-6.3-astra-max');
      assert.equal(parsed.workDir, fx.workDir);
      assert.equal(parsed.issueId, 'I3716');

      const actor = await fx.client.request<ActorRecord | null>({ op: 'actor.get', actorId: parsed.id });
      assert.ok(actor);
      assert.equal(actor.kind, 'worker');
      assert.equal(actor.model, 'delegate:devin/gpt-6.3-astra-max');
      assert.equal(actor.workDir, fx.workDir);
      assert.equal(actor.issueId, 'I3716');
    } finally {
      await fx.close();
    }
  });

  it('createDynamicRuntimesTracker.compute() calls pure observeSnapshots() and never getSnapshots()', () => {
    const registry = new RuntimeRegistry({
      profiles: [{ id: 'devin-1', agentType: 'devin', enabled: true, seedHomeDir: '', maxConcurrency: 2, weight: 1 }],
    });
    let observeCalls = 0;
    let getCalls = 0;
    const origObserve = registry.observeSnapshots.bind(registry);
    registry.observeSnapshots = ((agentType?: string, nowMs?: number) => {
      observeCalls += 1;
      return origObserve(agentType, nowMs);
    }) as typeof registry.observeSnapshots;
    registry.getSnapshots = (() => {
      getCalls += 1;
      throw new Error('compute() must not call mutating getSnapshots()');
    }) as typeof registry.getSnapshots;

    const tracker = createDynamicRuntimesTracker({ runtimeRegistry: registry, runtimes: undefined, explicitAgents: false });
    tracker.claimTurnSlot('devin');
    const caps = tracker.compute();

    assert.equal(getCalls, 0);
    assert.ok(observeCalls >= 1);
    const devinCap = caps.find((c) => c.agentType === 'devin');
    assert.ok(devinCap);
    assert.equal(devinCap.maxConcurrency, 2);
    assert.equal(devinCap.availableConcurrency, 1);
    assert.equal(devinCap.health, 'healthy');
  });
});

describe('ctx delegate hard issue gate, --work-dir borrow guard, --base-ref, and roleModels', () => {
  const { makeDir, cleanup } = createTempDirTracker('leaf-cli-delegate-gates-');
  afterEach(cleanup);

  it('reconciles lost actor.upsert replies without deleting a committed or uncertain worktree', async () => {
    const fx = await startDelegateFixture({
      tmp: makeDir('leaf-i4958-'), initGit: true,
      issues: [{ id: 'I4958', num: 4958, title: 'Lost replies', status: 'doing' }],
    });
    const socketPath = path.join(fx.tmp, 'proxy.sock');
    const seen: string[] = [];
    const stub = net.createServer((socket) => {
      createInterface({ input: socket }).once('line', async (line) => {
        const { id, ...req } = JSON.parse(line);
        seen.push(req.op);
        const reply = (body: object) => socket.end(JSON.stringify({ id, ...body }) + '\n');
        if (req.op === 'actor.upsert') {
          if (req.actor.id === 'w-rejected') {
            return reply({ ok: false, error: { code: 'INVALID_ARGUMENT', message: 'explicit refusal' } });
          }
          if (req.actor.id === 'w-committed') {
            await fx.client.request(req);
            return socket.destroy(); // drop the reply only after the real transaction commits
          }
          return reply({ ok: false, error: { code: 'UPSTREAM_UNAVAILABLE', message: 'lost reply' } });
        }
        assert.equal(req.op, 'actor.get');
        assert.equal(req.callerActorId, 'root');
        if (req.actorId === 'w-unreadable') return socket.destroy();
        if (req.actorId === 'w-mismatch') {
          const root = path.join(fx.worktreesDir, req.actorId);
          return reply({ ok: true, data: { id: req.actorId, workspace: { kind: 'worktree', root, branch: 'other' } } });
        }
        reply({ ok: true, data: await fx.client.request(req) });
      });
    });
    await new Promise<void>((resolve) => stub.listen(socketPath, resolve));
    try {
      for (const id of ['w-committed', 'w-missing', 'w-mismatch', 'w-unreadable', 'w-rejected', 'w-offline']) {
        seen.length = 0;
        const env = { ...fx.env, LEAF_CTX_PROXY_SOCK: id === 'w-offline' ? path.join(fx.tmp, 'absent.sock') : socketPath };
        const res = await runCtx(['delegate', 'agy', 'Test', '--issue', 'I4958', '--id', id, '--worktree'], env, fx.workDir);
        assert.equal(res.code, 1, res.stderr);
        const preserve = id !== 'w-rejected' && id !== 'w-offline';
        assert.deepEqual(seen, preserve ? ['actor.upsert', 'actor.get'] : id === 'w-offline' ? [] : ['actor.upsert']);
        const branch = `leaf/${id}/head`;
        assert.equal(fs.existsSync(path.join(fx.worktreesDir, id, '.git')), preserve);
        assert.equal(await git(fx.workDir, ['branch', '--list', '--format=%(refname:short)', branch]), preserve ? branch : '');
        if (preserve) {
          assert.ok(res.stderr.includes(id), res.stderr);
          assert.match(res.stderr, id === 'w-committed' ? /binding confirmed/ : /outcome unknown/);
        }
      }
      const posted = fx.kernel.db.raw.prepare("SELECT count(*) AS n FROM inbox WHERE target_actor_id = 'w-committed' AND kind = 'delegate'").get();
      assert.equal(posted?.n, 1);
    } finally {
      await new Promise<void>((resolve) => stub.close(() => resolve()));
      await fx.close();
    }
  });

  it('enforces required --issue Ixxxx in CLI usage, fail-fast checks, Kernel fallback, and preserves legacy null-issue worker ops', async () => {
    const fx = await startDelegateFixture({
      tmp: makeDir('leaf-i3729-cli-'),
      initGit: true,
      issues: [
        { id: 'I200', num: 200, title: 'Todo issue', status: 'todo', assigneeId: 'root' },
        { id: 'I201', num: 201, title: 'Doing issue', status: 'doing', assigneeId: 'root' },
        { id: 'I202', num: 202, title: 'Review issue', status: 'doing', assigneeId: 'root' },
        { id: 'I203', num: 203, title: 'Done issue', status: 'done', assigneeId: 'root' },
        { id: 'I204', num: 204, title: 'Cancelled issue', status: 'cancelled', assigneeId: 'root' },
      ],
    });
    try {
      await fx.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-legacy-cli', kind: 'worker', name: 'LegacyCliWorker', parentId: 'root', status: 'idle', workDir: fx.workDir },
      });

      const rootHelp = await runCtxMain(['--help'], { env: fx.env, cwd: fx.workDir });
      assert.equal(rootHelp.exitCode, 0);
      assert.match(rootHelp.stdout, /delegate <cli\|api\|auto>.*--issue Ixxxx/);
      assert.doesNotMatch(rootHelp.stdout, /delegate[^\n]*\[--issue/);

      const delHelp = await runCtxMain(['delegate', '--help'], { env: fx.env, cwd: fx.workDir });
      assert.equal(delHelp.exitCode, 0);
      assert.match(delHelp.stdout, /Usage: ctx delegate <cli\|api\|auto>/);
      assert.match(delHelp.stdout, /--issue Ixxxx/);
      assert.doesNotMatch(delHelp.stdout, /\[--issue\b/);

      const rejectedCases: Array<{ label: string; argv: string[]; errMatch: RegExp }> = [
        { label: 'missing --issue', argv: ['delegate', 'agy', 'Fix [[I200]] right now', '--name', 'fix_i200', '--id', 'w-rej-missing', '--worktree'], errMatch: /Missing required --issue Ixxxx/ },
        { label: 'dangling --issue', argv: ['delegate', 'agy', 'Fix bug', '--id', 'w-rej-dangling', '--issue'], errMatch: /Missing value for --issue/ },
        { label: 'empty --issue', argv: ['delegate', 'agy', 'Fix bug', '--id', 'w-rej-empty', '--issue', ''], errMatch: /Invalid --issue value/ },
        { label: 'malformed 200', argv: ['delegate', 'agy', 'Fix bug', '--id', 'w-rej-num', '--issue', '200'], errMatch: /Invalid --issue value/ },
        { label: 'malformed I007', argv: ['delegate', 'agy', 'Fix bug', '--id', 'w-rej-zero', '--issue', 'I007'], errMatch: /Invalid --issue value/ },
        { label: 'missing I99999', argv: ['delegate', 'agy', 'Fix bug', '--id', 'w-rej-ghost', '--issue', 'I99999', '--worktree'], errMatch: /Issue I99999 not found.*--issue Ixxxx/ },
        { label: 'done I203', argv: ['delegate', 'agy', 'Fix bug', '--id', 'w-rej-done', '--issue', 'I203', '--worktree'], errMatch: /Issue I203 is closed \(status=done\).*--issue Ixxxx/ },
        { label: 'cancelled I204', argv: ['delegate', 'agy', 'Fix bug', '--id', 'w-rej-cancel', '--issue', 'I204', '--worktree'], errMatch: /Issue I204 is closed \(status=cancelled\).*--issue Ixxxx/ },
      ];
      for (const tc of rejectedCases) {
        const res = await runCtxMain(tc.argv, { env: fx.env, cwd: fx.workDir });
        assert.equal(res.exitCode, 1, `${tc.label}: expected exitCode 1`);
        assert.match(res.stderr, tc.errMatch, `${tc.label}: ${res.stderr}`);
      }
      assert.deepEqual(fs.readdirSync(fx.worktreesDir), []);
      assert.deepEqual(fx.kernel.db.raw.prepare(`SELECT id FROM actors WHERE id LIKE 'w-rej-%'`).all(), []);

      const noLocalDbEnv = cleanCtxTestEnv({
        LEAF_STATE_DB: path.join(fx.tmp, 'nonexistent-state.db'),
        LEAF_TRACES_DIR: fx.tracesDir,
        LEAF_KERNEL_SOCK: fx.socketPath,
        LEAF_ACTOR_ID: 'root',
        LEAF_WORKTREE_BASE_DIR: fx.worktreesDir,
      });
      const remoteClosed = await runCtxMain(['delegate', 'agy', 'Remote closed check', '--issue', 'I203', '--id', 'w-remote-closed', '--worktree'], { env: noLocalDbEnv, cwd: fx.workDir });
      assert.equal(remoteClosed.exitCode, 1);
      assert.match(remoteClosed.stderr, /issue I203 is closed/i);
      assert.equal(await fx.client.request<ActorRecord | null>({ op: 'actor.get', actorId: 'w-remote-closed' }), null);
      assert.deepEqual(fs.readdirSync(fx.worktreesDir), []);

      for (const [id, rawIssue, expectedIssue, expectedStatus] of [
        ['w-cli-todo', 'i200', 'I200', 'doing'],
        ['w-cli-doing', 'I201', 'I201', 'doing'],
        ['w-cli-explicit', 'I202', 'I202', 'doing'],
      ] as const) {
        const res = await runCtxMain(['delegate', 'agy', `Implement ${expectedIssue}`, '--issue', rawIssue, '--id', id, '--json'], { env: fx.env, cwd: fx.workDir });
        assert.equal(res.exitCode, 0, `${id}: ${res.stderr}`);
        const parsed = JSON.parse(res.stdout) as { id: string; issueId: string; inboxSeq: number };
        assert.equal(parsed.issueId, expectedIssue);
        assert.equal((await fx.client.request<ActorRecord>({ op: 'actor.get', actorId: id })).issueId, expectedIssue);
        assert.equal((fx.kernel.db.raw.prepare('SELECT ref_id FROM inbox WHERE seq = ?').get(parsed.inboxSeq) as { ref_id: string | null }).ref_id, expectedIssue);
        assert.equal((fx.kernel.db.raw.prepare('SELECT status FROM issues WHERE id = ?').get(expectedIssue) as { status: string }).status, expectedStatus);
      }

      assert.equal((await runCtxMain(['ps', '--json'], { env: fx.env, cwd: fx.workDir })).exitCode, 0);
      assert.equal((await runCtxMain(['actor', 'hold', 'w-legacy-cli', '--json'], { env: fx.env, cwd: fx.workDir })).exitCode, 0);
      assert.equal((await runCtxMain(['actor', 'resume', 'w-legacy-cli', '--json'], { env: fx.env, cwd: fx.workDir })).exitCode, 0);
      assert.equal((await runCtxMain(['actor', 'kill', 'w-legacy-cli', '--json'], { env: fx.env, cwd: fx.workDir })).exitCode, 0);

      const unrelatedDataDir = path.join(fx.workDir, 'data');
      fs.mkdirSync(unrelatedDataDir, { recursive: true });
      const unrelatedDb = new DatabaseSync(path.join(unrelatedDataDir, 'state.db'));
      unrelatedDb.exec(`CREATE TABLE issues (id TEXT PRIMARY KEY, status TEXT NOT NULL); INSERT INTO issues (id, status) VALUES ('I201', 'done');`);
      unrelatedDb.close();
      try {
        const sockOnlyRes = await runCtxMain(
          ['delegate', 'agy', 'Must ignore unrelated cwd/data/state.db', '--issue', 'I201', '--id', 'w-p1-trigger-a', '--json'],
          { env: cleanCtxTestEnv({ LEAF_KERNEL_SOCK: fx.socketPath, LEAF_ACTOR_ID: 'root', LEAF_WORKTREE_BASE_DIR: fx.worktreesDir }), cwd: fx.workDir },
        );
        assert.equal(sockOnlyRes.exitCode, 0, sockOnlyRes.stderr);
        assert.equal(JSON.parse(sockOnlyRes.stdout).issueId, 'I201');

        const proxyOnlyRes = await runCtxMain(
          ['delegate', 'agy', 'Must ignore unrelated cwd/data/state.db under proxy', '--issue', 'I201', '--id', 'w-p1-trigger-a-proxy', '--json'],
          { env: cleanCtxTestEnv({ LEAF_CTX_PROXY_SOCK: fx.socketPath, LEAF_ACTOR_ID: 'root', LEAF_WORKTREE_BASE_DIR: fx.worktreesDir }), cwd: fx.workDir },
        );
        assert.equal(proxyOnlyRes.exitCode, 0, proxyOnlyRes.stderr);
        assert.equal(JSON.parse(proxyOnlyRes.stdout).issueId, 'I201');
      } finally {
        fs.rmSync(unrelatedDataDir, { recursive: true, force: true });
      }

      const corruptDbPath = path.join(fx.tmp, 'corrupt-state.db');
      fs.writeFileSync(corruptDbPath, 'not-a-valid-sqlite-database', 'utf8');
      const emptyDbPath = path.join(fx.tmp, 'empty-schema-state.db');
      const emptyDb = new DatabaseSync(emptyDbPath);
      emptyDb.exec('CREATE TABLE unrelated (k TEXT);');
      emptyDb.close();

      for (const [label, badDbPath, actorId] of [['corrupt DB', corruptDbPath, 'w-p1-corrupt-ok'], ['schema-less DB', emptyDbPath, 'w-p1-empty-ok']] as const) {
        const badDbEnv = cleanCtxTestEnv({ LEAF_STATE_DB: badDbPath, LEAF_KERNEL_SOCK: fx.socketPath, LEAF_ACTOR_ID: 'root', LEAF_WORKTREE_BASE_DIR: fx.worktreesDir });
        const okThroughKernel = await runCtxMain(['delegate', 'agy', `Fallthrough ${label}`, '--issue', 'I201', '--id', actorId, '--json'], { env: badDbEnv, cwd: fx.workDir });
        assert.equal(okThroughKernel.exitCode, 0, okThroughKernel.stderr);

        const closedThroughKernel = await runCtxMain(['delegate', 'agy', `Fallthrough closed ${label}`, '--issue', 'I203', '--id', `${actorId}-closed`], { env: badDbEnv, cwd: fx.workDir });
        assert.equal(closedThroughKernel.exitCode, 1);
        assert.match(closedThroughKernel.stderr, /issue I203 is closed/i);
        assert.equal(await fx.client.request<ActorRecord | null>({ op: 'actor.get', actorId: `${actorId}-closed` }), null);
      }

      const interceptSockPath = path.join(fx.tmp, 'intercept-kernel.sock');
      const seenKillReasons: Array<{ actorId: string; reason: string }> = [];
      const interceptServer = net.createServer((downstream) => {
        let buf = '';
        downstream.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let idx: number;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const req = JSON.parse(line) as Record<string, unknown> & { id: string; op: string };
            if (req.op === 'actor.upsert' && req.delegation) {
              downstream.write(`${JSON.stringify({ id: req.id, ok: false, error: { code: 'INVALID_ARGUMENT', message: 'simulated concurrent issue close during inbox.post' } })}\n`);
              continue;
            }
            if (req.op === 'actor.kill') seenKillReasons.push({ actorId: String(req.actorId), reason: String(req.reason) });
            const { id: reqId, ...payload } = req;
            fx.client
              .request(payload as Parameters<typeof fx.client.request>[0])
              .then((data) => downstream.write(`${JSON.stringify({ id: reqId, ok: true, data })}\n`))
              .catch((err: Error & { code?: string }) => downstream.write(`${JSON.stringify({ id: reqId, ok: false, error: { code: err.code ?? 'INTERNAL', message: err.message } })}\n`));
          }
        });
      });
      await new Promise<void>((resolve) => interceptServer.listen(interceptSockPath, resolve));
      try {
        const interceptEnv = cleanCtxTestEnv({ LEAF_KERNEL_SOCK: interceptSockPath, LEAF_ACTOR_ID: 'root', LEAF_WORKTREE_BASE_DIR: fx.worktreesDir });

        const newFail = await runCtxMain(['delegate', 'agy', 'Concurrent close race', '--issue', 'I201', '--id', 'w-p2-race-new', '--worktree'], { env: interceptEnv, cwd: fx.workDir });
        assert.equal(newFail.exitCode, 1);
        assert.match(newFail.stderr, /simulated concurrent issue close/);
        assert.deepEqual(fs.readdirSync(fx.worktreesDir), []);
        assert.equal(await fx.client.request<ActorRecord | null>({ op: 'actor.get', actorId: 'w-p2-race-new' }), null);
        assert.deepEqual(seenKillReasons, []);

        await fx.client.request({
          op: 'actor.upsert',
          actor: { id: 'w-p2-preexisting', kind: 'worker', name: 'PreExisting', parentId: 'root', status: 'idle', issueId: 'I201', workDir: fx.workDir },
        });
        const reuseFail = await runCtxMain(['delegate', 'agy', 'Reuse race', '--issue', 'I201', '--id', 'w-p2-preexisting'], { env: interceptEnv, cwd: fx.workDir });
        assert.equal(reuseFail.exitCode, 1);
        assert.equal((await fx.client.request<ActorRecord | null>({ op: 'actor.get', actorId: 'w-p2-preexisting' }))?.status, 'idle');
      } finally {
        await new Promise<void>((resolve) => interceptServer.close(() => resolve()));
      }
    } finally {
      await fx.close();
    }
  });

  it('rejects non-existent paths, non-directory files, and other actors managed worktrees synchronously before touching Kernel', async () => {
    const fx = await startDelegateFixture({
      tmp: makeDir('leaf-i3755-workdir-'),
      initGit: true,
      worktreesRel: 'xwt/leaf-vnext',
      issues: [{ id: 'I3755', num: 3755, title: 'Work-dir guard test', status: 'doing', assigneeId: 'root' }],
    });
    const manualWtDir = path.join(fx.tmp, 'manual-wt');
    const regularFile = path.join(fx.tmp, 'not-a-dir.txt');
    const missingDir = path.join(fx.tmp, 'does-not-exist', 'leaf-vnext');
    fs.writeFileSync(regularFile, 'hello\n', 'utf8');
    execFileSync('git', ['-C', fx.workDir, 'worktree', 'add', '-b', 'feat/manual-ext', manualWtDir, 'HEAD'], { stdio: 'ignore' });

    try {
      for (const argv of [
        ['delegate', 'agy', 'Audit repo', '--issue', 'I3755', '--id', 'w-missing-del', '--work-dir', missingDir],
      ]) {
        const res = await runCtxMain(argv, { env: fx.env, cwd: fx.workDir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /Invalid --work-dir.*does not exist/);
      }

      const fileDelegate = await runCtxMain(['delegate', 'agy', 'Audit file', '--issue', 'I3755', '--id', 'w-file-del', '--work-dir', regularFile], { env: fx.env, cwd: fx.workDir });
      assert.equal(fileDelegate.exitCode, 1);
      assert.match(fileDelegate.stderr, /Invalid --work-dir.*not a directory/);

      const ownerRes = await runCtxMain(['delegate', 'agy', 'Own worktree', '--issue', 'I3755', '--id', 'w-owner', '--worktree', '--json'], { env: fx.env, cwd: fx.workDir });
      assert.equal(ownerRes.exitCode, 0, ownerRes.stderr);
      const ownerWtPath = (JSON.parse(ownerRes.stdout) as { worktree: { worktreePath: string } }).worktree.worktreePath;
      const ownerSubdir = path.join(ownerWtPath, 'nested-sub');
      fs.mkdirSync(ownerSubdir, { recursive: true });
      const symlinkAlias = path.join(fx.tmp, 'alias-to-owner-wt');
      fs.symlinkSync(ownerWtPath, symlinkAlias);

      for (const [id, dir] of [['w-borrow-direct', ownerWtPath], ['w-borrow-sub', ownerSubdir], ['w-borrow-sym', symlinkAlias]] as const) {
        const res = await runCtxMain(['delegate', 'agy', 'Borrow', '--issue', 'I3755', '--id', id, '--work-dir', dir], { env: fx.env, cwd: fx.workDir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /Refusing to bind --work-dir.*managed worktree of actor "w-owner"/);
      }

      const orphanDir = path.join(fx.worktreesDir, 'del-sim-deadbeef');
      fs.mkdirSync(orphanDir, { recursive: true });
      const borrowOrphan = await runCtxMain(['delegate', 'agy', 'Borrow orphan', '--issue', 'I3755', '--id', 'w-borrow-orphan', '--work-dir', orphanDir], { env: fx.env, cwd: fx.workDir });
      assert.equal(borrowOrphan.exitCode, 1);
      assert.match(borrowOrphan.stderr, /Refusing to bind --work-dir.*inside managed worktree directory/);

      const dotLeafWtDir = path.join(fx.tmp, '.leaf-worktrees', 'del-sim-other');
      fs.mkdirSync(dotLeafWtDir, { recursive: true });
      const envNoBaseDir = { ...fx.env };
      delete envNoBaseDir.LEAF_WORKTREE_BASE_DIR;
      const borrowDotLeaf = await runCtxMain(['delegate', 'agy', 'Borrow .leaf-worktrees', '--issue', 'I3755', '--id', 'w-borrow-dotleaf', '--work-dir', dotLeafWtDir], { env: envNoBaseDir, cwd: fx.workDir });
      assert.equal(borrowDotLeaf.exitCode, 1);
      assert.match(borrowDotLeaf.stderr, /Refusing to bind --work-dir.*inside managed worktree directory/);

      assert.deepEqual(
        fx.kernel.db.raw.prepare(`SELECT id FROM actors WHERE id LIKE 'w-missing-%' OR id LIKE 'w-file-%' OR id LIKE 'w-borrow-%'`).all(),
        [],
      );

      assert.equal((await runCtxMain(['delegate', 'agy', 'Audit valid repo', '--issue', 'I3755', '--id', 'w-valid-repo', '--work-dir', fx.workDir, '--json'], { env: fx.env, cwd: fx.workDir })).exitCode, 0);
      assert.equal((await runCtxMain(['delegate', 'agy', 'Audit manual wt', '--issue', 'I3755', '--id', 'w-valid-manual', '--work-dir', manualWtDir, '--json'], { env: fx.env, cwd: fx.workDir })).exitCode, 0);
    } finally {
      await fx.close();
    }
  });

  it('buildActorWorkspaceBinding records baseOid on worktree bindings and omits it on dir bindings', () => {
    const oid = 'a31f9c2d4e5f60718293a4b5c6d7e8f901234567';
    const wtBinding = buildActorWorkspaceBinding(
      '/tmp/wt/w-1',
      { actorId: 'w-1', branch: 'leaf/w-1', worktreePath: '/tmp/wt/w-1', baseRepo: '/tmp/repo', writeScope: ['src/**'], baseOid: oid, worktreeId: 'w-1', createdAt: 1700000000000 },
      { actorId: 'w-1' },
    );
    assert.equal(wtBinding.kind, 'worktree');
    assert.equal(wtBinding.baseOid, oid);

    const dirBinding = buildActorWorkspaceBinding('/tmp/repo', null, { actorId: 'w-dir' });
    assert.equal(dirBinding.kind, 'dir');
    assert.equal('baseOid' in dirBinding, false);
  });

  it('pins two delegated worktrees to identical baseOid across intervening commits, preserves default HEAD, and rejects invalid/out-of-repo refs', async () => {
    const tmp = makeDir('leaf-cli-base-ref-');
    const repoDir = path.join(tmp, 'repo');
    const otherRepoDir = path.join(tmp, 'other-repo');
    await initTempGitRepo(repoDir, { files: { 'src/app.ts': 'export const app = 1;\n' } });
    await initTempGitRepo(otherRepoDir, { files: { 'src/app.ts': 'export const other = 1;\n' } });
    const commit1 = await git(repoDir, ['rev-parse', 'HEAD']);
    const otherRepoCommit = await git(otherRepoDir, ['rev-parse', 'HEAD']);
    const blobOid = await git(repoDir, ['rev-parse', 'HEAD:src/app.ts']);

    const fx = await startDelegateFixture({
      tmp,
      localSandbox: true,
      issues: [{ id: 'I2', num: 2, title: 'Shared worktree base commit', status: 'doing', assigneeId: 'root' }],
    });
    try {
      const d1 = await runCtx(['delegate', 'agy', 'Implement caller', '--issue', 'I2', '--id', 'w-base-1', '--worktree', '--base-ref', commit1, '--json'], fx.env, repoDir);
      assert.equal(d1.code, 0, d1.stderr);
      const out1 = JSON.parse(d1.stdout) as { workDir: string; worktree: { baseOid: string } };
      assert.equal(out1.worktree.baseOid, commit1);

      await fsp.writeFile(path.join(repoDir, 'src', 'app.ts'), 'export const app = 2;\n');
      await git(repoDir, ['add', '.']);
      await git(repoDir, ['commit', '-q', '-m', 'intervening commit']);
      const commit2 = await git(repoDir, ['rev-parse', 'HEAD']);
      assert.notEqual(commit2, commit1);
      await fsp.writeFile(path.join(repoDir, 'src', 'app.ts'), 'export const app = 999;\n');

      const d2 = await runCtx(['delegate', 'agy', 'Implement tests', '--issue', 'I2', '--id', 'w-base-2', '--worktree', '--base-ref', commit1.toUpperCase(), '--json'], fx.env, repoDir);
      assert.equal(d2.code, 0, d2.stderr);
      assert.match(d2.stderr, /--base-ref pins.*uncommitted/);
      const out2 = JSON.parse(d2.stdout) as { workDir: string; worktree: { baseOid: string } };
      assert.equal(out2.worktree.baseOid, commit1);

      assert.equal(await git(out1.workDir, ['rev-parse', 'HEAD']), commit1);
      assert.equal(await git(out2.workDir, ['rev-parse', 'HEAD']), commit1);
      assert.equal(await fsp.readFile(path.join(out1.workDir, 'src', 'app.ts'), 'utf8'), 'export const app = 1;\n');
      assert.equal(await fsp.readFile(path.join(out2.workDir, 'src', 'app.ts'), 'utf8'), 'export const app = 1;\n');

      const ctxEnv = loadCtxEnv(cleanCtxTestEnv(fx.env), repoDir);
      for (const actorId of ['w-base-1', 'w-base-2']) {
        const row = fx.kernel.db.raw.prepare(`SELECT workspace_json FROM actors WHERE id = ?`).get(actorId) as { workspace_json: string | null };
        assert.ok(row.workspace_json);
        const parsedWs = parseActorWorkspaceBindingJson(row.workspace_json);
        assert.ok(parsedWs && parsedWs.kind === 'worktree');
        assert.equal(parsedWs.baseOid, commit1);
        assert.equal((await lookupActorWorktreeMeta(actorId, ctxEnv))?.baseOid, commit1);
      }

      const implicitDirty = await runCtx(['delegate', 'agy', 'Dirty worker', '--issue', 'I2', '--id', 'w-dirty-head', '--worktree', '--json'], fx.env, repoDir);
      assert.equal(implicitDirty.code, 0, implicitDirty.stderr);
      assert.match(implicitDirty.stderr, /Warning: creating a clean worktree from HEAD\..*uncommitted/);
      const outDirty = JSON.parse(implicitDirty.stdout) as {
        workDir: string;
        worktree: { baseOid: string; sourceDirty?: Array<{ repo: string; files: string[] }> };
      };
      assert.equal(outDirty.worktree.baseOid, commit2);
      assert.equal(await git(outDirty.workDir, ['rev-parse', 'HEAD']), commit2);
      assert.equal(await fsp.readFile(path.join(outDirty.workDir, 'src', 'app.ts'), 'utf8'), 'export const app = 2;\n');
      assert.deepEqual(outDirty.worktree.sourceDirty?.[0]?.files, ['src/app.ts']);
      assert.equal(await fsp.readFile(path.join(repoDir, 'src', 'app.ts'), 'utf8'), 'export const app = 999;\n');
      await fsp.writeFile(path.join(repoDir, 'src', 'app.ts'), 'export const app = 2;\n');
      const dDefault = await runCtx(['delegate', 'agy', 'Default HEAD worker', '--issue', 'I2', '--id', 'w-default-head', '--worktree', '--json'], fx.env, repoDir);
      assert.equal(dDefault.code, 0, dDefault.stderr);
      const outDefault = JSON.parse(dDefault.stdout) as { workDir: string; worktree: { baseOid: string } };
      assert.equal(outDefault.worktree.baseOid, commit2);
      assert.equal(await git(outDefault.workDir, ['rev-parse', 'HEAD']), commit2);
      assert.equal((await lookupActorWorktreeMeta('w-default-head', ctxEnv))?.baseOid, commit2);

      const noWt = await runCtx(['delegate', 'agy', 'No worktree', '--issue', 'I2', '--id', 'w-no-wt', '--base-ref', commit1], fx.env, repoDir);
      assert.equal(noWt.code, 1);
      assert.match(noWt.stderr, /--base-ref require --worktree/i);

      for (const [args, pattern, wantExit] of [
        [['delegate', 'agy', 'Missing val', '--issue', 'I2', '--worktree', '--base-ref'], /Missing value for --base-ref/i, 2],
        [['delegate', 'agy', 'Dup val', '--issue', 'I2', '--worktree', '--base-ref', commit1, '--base-ref', commit2], /Duplicate --base-ref/i, 2],
        [['delegate', 'agy', 'Symbolic ref', '--issue', 'I2', '--worktree', '--base-ref', 'main'], /Invalid --base-ref/i, 1],
        [['delegate', 'agy', 'Short sha', '--issue', 'I2', '--worktree', '--base-ref', commit1.slice(0, 7)], /Invalid --base-ref/i, 1],
        [['delegate', 'agy', 'Leading dash', '--issue', 'I2', '--worktree', '--base-ref=--evil'], /leading '-'/i, 1],
        [['delegate', 'agy', 'Blob oid', '--issue', 'I2', '--worktree', '--base-ref', blobOid], /Invalid --base-ref/i, 1],
        [['delegate', 'agy', 'Out of repo', '--issue', 'I2', '--id', 'w-out-repo', '--worktree', '--base-ref', otherRepoCommit], /Invalid --base-ref/i, 1],
      ] as Array<[string[], RegExp, number]>) {
        const res = await runCtx(args, fx.env, repoDir);
        assert.equal(res.code, wantExit, `expected failure for ${args.join(' ')}`);
        assert.match(res.stderr, pattern);
      }

      assert.equal(fx.kernel.db.raw.prepare(`SELECT id FROM actors WHERE id = 'w-out-repo'`).get(), undefined);
      assert.equal(fs.existsSync(path.join(fx.worktreesDir, 'w-out-repo')), false);
    } finally {
      await fx.close();
    }
  });

  it('applies roleModels.{worker,reviewer}.{model,effort,sandboxMode}, enforces explicit override precedence, and never relaxes read_only', async () => {
    const tmp = makeDir('leaf-i4112-cli-');
    const policyPath = path.join(tmp, 'policy.json');
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        schemaVersion: 1,
        roleModels: {
          worker: { model: 'codex/gpt-5.3-codex', effort: 'high', sandboxMode: 'workspace_write' },
          reviewer: { model: 'claude/claude-opus-4-6', effort: 'xhigh', sandboxMode: 'read_only' },
          coder: { model: 'openai/gpt-5.4', effort: 'high' },
        },
      }, null, 2),
    );

    const fx = await startDelegateFixture({
      tmp,
      rootId: 'agent1',
      rootExtra: { parentId: null, projectId: null, model: 'agy-cli/gemini-3-pro', budgetCents: -1 },
    });
    const runDelegateJson = async (argv: string[], ctxEnv: CtxEnv): Promise<Record<string, unknown>> => {
      const res = await captureStdio(() => cmdDelegate([...argv, '--json'], ctxEnv));
      assert.equal(res.code, 0);
      return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    };

    try {
      const { id: issueId } = await fx.client.request<{ id: string }>({
        op: 'issue.create',
        actorId: 'agent1',
        issue: { title: 'Test I4112 roleModels delegate', status: 'doing', body: 'test' },
      });
      const ctxEnv: CtxEnv = {
        stateDbPath: fx.stateDbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        actorId: 'agent1',
        cwd: tmp,
        rawEnv: { LEAF_POLICY_FILE: policyPath, LEAF_STATE_DB: fx.stateDbPath },
      };

      const workerRes = await runDelegateJson(['codex', 'Implement feature', '--issue', issueId], ctxEnv);
      assert.equal(workerRes.cli, 'codex/gpt-5.3-codex');
      assert.equal(workerRes.effort, 'high');
      assert.equal(workerRes.sandboxMode, 'workspace_write');
      assert.equal((fx.kernel.db.raw.prepare('SELECT model FROM actors WHERE id = ?').get(String(workerRes.id)) as { model: string }).model, 'delegate:codex/gpt-5.3-codex');
      const workerPayload = JSON.parse((fx.kernel.db.raw.prepare('SELECT payload FROM inbox WHERE seq = ?').get(Number(workerRes.inboxSeq)) as { payload: string }).payload) as Record<string, unknown>;
      assert.equal(workerPayload.cli, 'codex/gpt-5.3-codex');
      assert.equal(workerPayload.effort, 'high');
      assert.equal(workerPayload.sandboxMode, 'workspace_write');

      const autoRevRes = await runDelegateJson(['auto', 'Audit diff', '--role', 'reviewer', '--issue', issueId], ctxEnv);
      assert.equal(autoRevRes.cli, 'claude/claude-opus-4-6');
      assert.equal(autoRevRes.effort, 'xhigh');
      assert.equal(autoRevRes.role, 'reviewer');
      assert.equal(autoRevRes.sandboxMode, 'read_only');
      assert.match(String(autoRevRes.id), /^del-claude-/);
      assert.equal((fx.kernel.db.raw.prepare('SELECT model FROM actors WHERE id = ?').get(String(autoRevRes.id)) as { model: string }).model, 'delegate:claude/claude-opus-4-6');

      const explicitRes = await runDelegateJson(['codex/o3-mini', 'Quick fix', '--effort', 'low', '--sandbox-mode', 'full_access', '--issue', issueId], ctxEnv);
      assert.equal(explicitRes.cli, 'codex/o3-mini');
      assert.equal(explicitRes.effort, 'low');
      assert.equal(explicitRes.sandboxMode, 'full_access');

      const clampedRes = await runDelegateJson(['claude', 'Read-only review', '--role', 'reviewer', '--sandbox-mode', 'full_access', '--issue', issueId], ctxEnv);
      assert.equal(clampedRes.cli, 'claude/claude-opus-4-6');
      assert.equal(clampedRes.sandboxMode, 'read_only');
      const clampedPayload = JSON.parse((fx.kernel.db.raw.prepare('SELECT payload FROM inbox WHERE seq = ?').get(Number(clampedRes.inboxSeq)) as { payload: string }).payload) as Record<string, unknown>;
      assert.equal(clampedPayload.sandboxMode, 'read_only');
      assert.equal(clampedPayload.role, 'reviewer');

      const noLeakRes = await runDelegateJson(['claude', 'No vendor leak', '--role', 'coder', '--issue', issueId], ctxEnv);
      assert.equal(noLeakRes.cli, 'claude');
      assert.equal(noLeakRes.effort, 'high');
      assert.equal((fx.kernel.db.raw.prepare('SELECT model FROM actors WHERE id = ?').get(String(noLeakRes.id)) as { model: string }).model, 'delegate:claude');

      await assert.rejects(() => runDelegateJson(['codex', 'Bad role', '--role', 'hacker', '--issue', issueId], ctxEnv), /Invalid --role value/);
    } finally {
      await fx.close();
    }
  });
});

function makeFakePiAiDir(baseDir: string): string {
  const dir = path.join(baseDir, 'fake-pi-ai');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const ok = true;\n');
  return dir;
}

async function runDelegateJson(argv: string[], ctxEnv: CtxEnv): Promise<Record<string, unknown>> {
  let out = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await cmdDelegate([...argv, '--json'], ctxEnv);
    assert.equal(code, 0);
  } finally {
    process.stdout.write = origWrite;
  }
  return JSON.parse(out.trim()) as Record<string, unknown>;
}

it('failed setup leaves policy untouched and auto repairs legacy unavailable workers', async (t) => {
  const home = makeTmpDir('leaf-i4364-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dataDir = path.join(home, 'data');
  const policyFilePath = path.join(dataDir, 'policy.json');
  const env = { HOME: home, PATH: path.join(home, 'bin'), LEAF_DATA_DIR: dataDir };
  installAuthenticatedCli(env.PATH, 'codex');

  async function setup(runtime: string, expectedExit: number) {
    let out = '';
    const code = await runLeafSetupCli(
      ['--runtime', runtime, '--home', home, '--data-dir', dataDir, '--skip-local-models', '--json'],
      {
        env, nodeVersion: '24.15.0', fetchFn: createOfflineFetch(),
        stdout: (chunk) => { out += chunk; },
        stderr: (chunk) => { out += chunk; },
      },
    );
    assert.equal(code, expectedExit, out);
    assert.equal(JSON.parse(out).doctor.ready, expectedExit === 0);
  }

  function assertCodexWorker() {
    const runtimePolicy = new PolicyStore({ policyFilePath, env }).getSnapshot().policy;
    assert.equal(runtimePolicy.defaultModel, 'codex-cli/default');
    assert.equal(runtimePolicy.roleModels?.worker?.model, 'codex');
    const target = resolveDelegateTarget({
      requestedCli: 'auto',
      runtimePolicy,
      rolePolicy: resolveActorRoleModelPolicy(runtimePolicy, { id: '', kind: 'worker' }),
      ctxEnv: {
        stateDbPath: path.join(dataDir, 'state.db'), tracesDir: path.join(dataDir, 'traces'),
        socketPath: path.join(dataDir, 'kernel.sock'), actorId: 'root', cwd: home, rawEnv: env,
      },
    });
    assert.equal(target.effectiveCli, 'codex');
    assert.equal(target.actorModel, 'delegate:codex');
  }

  await setup('claude', 1);
  assert.equal(fs.existsSync(policyFilePath), false);
  await setup('auto', 0);
  assertCodexWorker();

  const saved = fs.readFileSync(policyFilePath, 'utf8');
  await setup('claude', 1);
  assert.equal(fs.readFileSync(policyFilePath, 'utf8'), saved);

  const legacy = { schemaVersion: 1, defaultModel: 'claude-cli/default', roleModels: { worker: { model: 'claude' } } };
  fs.writeFileSync(policyFilePath, JSON.stringify(legacy));
  await setup('auto', 0);
  assertCodexWorker();

  makeFakeExecutable(env.PATH, 'claude');
  legacy.roleModels.worker.model = 'claude/claude-opus-4-6';
  fs.writeFileSync(policyFilePath, JSON.stringify(legacy));
  await setup('codex', 0);
  assert.equal(new PolicyStore({ policyFilePath, env }).getSnapshot().policy.roleModels?.worker?.model,
    legacy.roleModels.worker.model, 'an inconclusive probe must preserve a custom worker');

  installSignedOutCli(env.PATH, 'claude');
  await setup('codex', 0);
  assertCodexWorker();
});

describe('fresh-install ctx delegate auto & pure API/local-model delegation', () => {
  it('leaf setup persists default roleModels.worker.model (without overwriting custom value) so fresh ctx delegate auto succeeds for CLI and Ollama/API users', async () => {
    const tmp = makeTmpDir('leaf-i4343-setup-');
    const homeDir = path.join(tmp, 'home');
    const emptyBin = path.join(tmp, 'empty-bin');
    const fakePiAi = makeFakePiAiDir(tmp);
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(emptyBin, { recursive: true });

    try {
      // 1. Fresh single-CLI leaf setup writes roleModels.worker.model = 'codex'
      const cliDataDir = path.join(tmp, 'cli-data');
      const cliBinDir = path.join(tmp, 'cli-bin');
      installAuthenticatedCli(cliBinDir, 'codex');
      const cliSetup = await runLeafSetup({
        runtime: 'codex',
        dataDir: cliDataDir,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: cliBinDir },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(cliSetup.configured, true);
      const cliPolicy = JSON.parse(fs.readFileSync(path.join(cliDataDir, 'policy.json'), 'utf8')) as {
        defaultModel?: string;
        roleModels?: { worker?: { model?: string } };
      };
      assert.equal(cliPolicy.defaultModel, 'codex-cli/default');
      assert.equal(cliPolicy.roleModels?.worker?.model, 'codex');

      installAuthenticatedCli(cliBinDir, 'claude');
      // Both CLIs remain authenticated. A healthy previous setup default must
      // follow the new selection too, independently of unavailable-CLI repair.
      for (const runtime of ['claude', 'codex']) {
        const result = await runLeafSetup({
          runtime, dataDir: cliDataDir, homeDir, skipLocalModels: true,
          env: { HOME: homeDir, PATH: cliBinDir }, nodeVersion: '24.15.0', fetchFn: createOfflineFetch(),
        });
        assert.equal(result.ok, true);
        const policy = JSON.parse(fs.readFileSync(path.join(cliDataDir, 'policy.json'), 'utf8'));
        assert.equal(policy.roleModels.worker.model, runtime);
      }
      // Re-running setup MUST NOT overwrite an explicitly configured roleModels.worker.model
      fs.writeFileSync(
        path.join(cliDataDir, 'policy.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            defaultModel: 'codex-cli/default',
            roleModels: { worker: { model: 'claude/claude-opus-4-6' } },
          },
          null,
          2,
        ),
      );
      await runLeafSetup({
        runtime: 'codex',
        dataDir: cliDataDir,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: cliBinDir },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      const preservedPolicy = JSON.parse(fs.readFileSync(path.join(cliDataDir, 'policy.json'), 'utf8')) as {
        roleModels?: { worker?: { model?: string } };
      };
      assert.equal(preservedPolicy.roleModels?.worker?.model, 'claude/claude-opus-4-6');

      // 2. Fresh Ollama / local-model setup (ZERO native CLIs on PATH) writes roleModels.worker.model = 'api:custom/qwen3:8b'
      const ollamaDataDir = path.join(tmp, 'ollama-data');
      const ollamaSetup = await runLeafSetup({
        runtime: 'api',
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen3:8b',
        dataDir: ollamaDataDir,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(ollamaSetup.ok, true);
      const ollamaPolicy = JSON.parse(fs.readFileSync(path.join(ollamaDataDir, 'policy.json'), 'utf8')) as {
        defaultModel?: string;
        roleModels?: { worker?: { model?: string } };
      };
      assert.equal(ollamaPolicy.defaultModel, 'api:custom/qwen3:8b');
      assert.equal(ollamaPolicy.roleModels?.worker?.model, 'api:custom/qwen3:8b');

      // 3. Verify real `ctx delegate auto` against live Kernel for BOTH Ollama/API and single-CLI setups
      const dbPath = path.join(ollamaDataDir, 'state.db');
      const tracesDir = path.join(ollamaDataDir, 'traces');
      const sockPath = path.join(tmp, 'k-ollama.sock');
      fs.mkdirSync(tracesDir, { recursive: true });
      const ollamaKernelEnv = cleanCtxTestEnv({ LEAF_DATA_DIR: ollamaDataDir, LEAF_STATE_DB: dbPath, PATH: emptyBin });
      const kernel = await startKernel(
        {
          stateDbPath: dbPath,
          socketPath: sockPath,
          tracesDir,
          groupCommitMs: 1,
          idleSweepIntervalMs: 0,
        },
        ollamaKernelEnv,
      );
      const kClient = new KernelClient(sockPath, { env: ollamaKernelEnv });
      try {
        await kClient.connect();
        await kClient.request({
          op: 'actor.upsert',
          actor: {
            id: 'agent1',
            kind: 'root',
            name: 'Master',
            parentId: null,
            projectId: null,
            status: 'idle',
            model: 'api:custom/qwen3:8b',
            workDir: tmp,
            budgetCents: -1,
          },
        });
        const issue = await kClient.request<{ id: string }>({
          op: 'issue.create',
          actorId: 'agent1',
          issue: { title: 'I4343 Ollama delegate test', status: 'doing', body: 'test' },
        });
        const ollamaCtxEnv: CtxEnv = {
          stateDbPath: dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent1',
          cwd: tmp,
          rawEnv: { LEAF_DATA_DIR: ollamaDataDir, LEAF_STATE_DB: dbPath, PATH: emptyBin },
        };

        // 3a. `ctx delegate auto` resolves to canonical API model (NOT `delegate:*`)
        const autoApiRes = await runDelegateJson(['auto', 'Refactor utils', '--issue', issue.id], ollamaCtxEnv);
        assert.match(String(autoApiRes.id), /^del-api-/);
        assert.equal(autoApiRes.cli, 'api:custom/qwen3:8b');
        const autoApiActor = kernel.db.raw
          .prepare('SELECT model FROM actors WHERE id = ?')
          .get(String(autoApiRes.id)) as { model: string };
        assert.equal(autoApiActor.model, 'api:custom/qwen3:8b');

        // 3b. Explicit `ctx delegate api`, `ollama/<model>`, `openai/<model>`, `api:anthropic/<model>`
        const bareApiRes = await runDelegateJson(['api', 'Bare api worker', '--issue', issue.id], ollamaCtxEnv);
        const bareApiActor = kernel.db.raw
          .prepare('SELECT model FROM actors WHERE id = ?')
          .get(String(bareApiRes.id)) as { model: string };
        assert.equal(bareApiActor.model, 'api:custom/qwen3:8b');

        const ollamaExplicit = await runDelegateJson(
          ['ollama/llama3.2', 'Local ollama explicit', '--issue', issue.id],
          ollamaCtxEnv,
        );
        const ollamaActor = kernel.db.raw
          .prepare('SELECT model FROM actors WHERE id = ?')
          .get(String(ollamaExplicit.id)) as { model: string };
        assert.equal(ollamaActor.model, 'api:custom/llama3.2');

        const openaiExplicit = await runDelegateJson(
          ['openai/gpt-4o', 'OpenAI explicit', '--issue', issue.id],
          ollamaCtxEnv,
        );
        const openaiActor = kernel.db.raw
          .prepare('SELECT model FROM actors WHERE id = ?')
          .get(String(openaiExplicit.id)) as { model: string };
        assert.equal(openaiActor.model, 'api:openai/gpt-4o');

        const anthropicExplicit = await runDelegateJson(
          ['api:anthropic/claude-sonnet-4-5', 'Anthropic explicit', '--issue', issue.id],
          ollamaCtxEnv,
        );
        const anthropicActor = kernel.db.raw
          .prepare('SELECT model FROM actors WHERE id = ?')
          .get(String(anthropicExplicit.id)) as { model: string };
        assert.equal(anthropicActor.model, 'api:anthropic/claude-sonnet-4-5');
      } finally {
        await kClient.close().catch(() => {});
        await kernel.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('ctx delegate auto falls back gracefully when roleModels.worker.model is unset (defaultModel -> settings -> root actor -> API env -> PATH CLI)', async () => {
    const tmp = makeTmpDir('leaf-i4343-fallback-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'k-fallback.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const fallbackKernelEnv = cleanCtxTestEnv({ LEAF_DATA_DIR: tmp, LEAF_STATE_DB: dbPath });
    const kernel = await startKernel(
      {
        stateDbPath: dbPath,
        socketPath: sockPath,
        tracesDir,
        groupCommitMs: 1,
        idleSweepIntervalMs: 0,
      },
      fallbackKernelEnv,
    );
    const kClient = new KernelClient(sockPath, { env: fallbackKernelEnv });

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          parentId: null,
          projectId: null,
          status: 'idle',
          model: null,
          workDir: tmp,
          budgetCents: -1,
        },
      });
      const issue = await kClient.request<{ id: string }>({
        op: 'issue.create',
        actorId: 'agent1',
        issue: { title: 'I4343 fallback test', status: 'doing', body: 'test' },
      });

      const makeCtx = (dataDir: string, extraEnv: Record<string, string> = {}): CtxEnv => ({
        stateDbPath: dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent1',
        cwd: tmp,
        rawEnv: { LEAF_DATA_DIR: dataDir, LEAF_STATE_DB: dbPath, ...extraEnv },
      });

      // Fallback 1: policy.json has defaultModel = 'codex-cli/default' (no roleModels) -> strips '/default' to 'delegate:codex'
      const d1 = path.join(tmp, 'd1');
      fs.mkdirSync(d1, { recursive: true });
      fs.writeFileSync(path.join(d1, 'policy.json'), JSON.stringify({ schemaVersion: 1, defaultModel: 'codex-cli/default' }));
      const r1 = await runDelegateJson(['auto', 'Fallback 1', '--issue', issue.id], makeCtx(d1));
      assert.equal(r1.cli, 'codex');
      assert.ok(String(r1.id).startsWith(`del-${r1.cli}-`));
      const a1 = kernel.db.raw.prepare('SELECT model FROM actors WHERE id = ?').get(String(r1.id)) as { model: string };
      assert.equal(a1.model, 'delegate:codex');
      const explicit = await runDelegateJson(['auto', 'Override', '--model', 'gpt-5', '--issue', issue.id], makeCtx(d1));
      assert.equal(explicit.cli, 'codex/gpt-5');

      // Fallback 2: No policy.json; settings.json configured for pure local Ollama API -> 'api:custom/qwen3:8b'
      const d2 = path.join(tmp, 'd2');
      fs.mkdirSync(d2, { recursive: true });
      fs.writeFileSync(
        path.join(d2, 'settings.json'),
        JSON.stringify({
          rootRuntime: 'api',
          providerKind: 'custom',
          activeProviderKind: 'custom',
          providerBaseUrl: 'http://127.0.0.1:11434/v1',
          'model.root': 'qwen3:8b',
        }),
      );
      const r2 = await runDelegateJson(['auto', 'Fallback 2', '--issue', issue.id], makeCtx(d2));
      assert.equal(r2.cli, 'api:custom/qwen3:8b');
      assert.match(String(r2.id), /^del-api-/);
      const a2 = kernel.db.raw.prepare('SELECT model FROM actors WHERE id = ?').get(String(r2.id)) as { model: string };
      assert.equal(a2.model, 'api:custom/qwen3:8b');

      // Fallback 3: No policy.json / settings.json; root actor model in SQLite -> 'delegate:agy/gemini-3-pro'
      const d3 = path.join(tmp, 'd3');
      fs.mkdirSync(d3, { recursive: true });
      await kClient.request({ op: 'actor.patch', actorId: 'agent1', patch: { model: 'agy-cli/gemini-3-pro' } });
      const r3 = await runDelegateJson(['auto', 'Fallback 3', '--issue', issue.id], makeCtx(d3));
      assert.equal(r3.cli, 'agy/gemini-3-pro');
      const a3 = kernel.db.raw.prepare('SELECT model FROM actors WHERE id = ?').get(String(r3.id)) as { model: string };
      assert.equal(a3.model, 'delegate:agy/gemini-3-pro');

      // Reset root model to null for Fallbacks 4-6
      await kClient.request({ op: 'actor.patch', actorId: 'agent1', patch: { model: null } });

      // Fallback 4: Only OPENAI_API_KEY in env -> official OpenAI default
      const openaiDefault = `api:openai/${OFFICIAL_PROVIDER_DEFAULT_MODELS.openai}`;
      const d4 = path.join(tmp, 'd4');
      fs.mkdirSync(d4, { recursive: true });
      const r4 = await runDelegateJson(
        ['auto', 'Fallback 4', '--issue', issue.id],
        makeCtx(d4, { OPENAI_API_KEY: 'sk-test-fallback-key' }),
      );
      assert.equal(r4.cli, openaiDefault);
      const a4 = kernel.db.raw.prepare('SELECT model FROM actors WHERE id = ?').get(String(r4.id)) as { model: string };
      assert.equal(a4.model, openaiDefault);

      // Fallback 5: Only an installed coding CLI on PATH -> 'delegate:claude'
      const d5 = path.join(tmp, 'd5');
      const bin5 = path.join(tmp, 'bin5');
      fs.mkdirSync(d5, { recursive: true });
      makeFakeExecutable(bin5, 'claude');
      const r5 = await runDelegateJson(
        ['auto', 'Fallback 5', '--issue', issue.id],
        makeCtx(d5, { PATH: bin5 }),
      );
      assert.equal(r5.cli, 'claude');
      const a5 = kernel.db.raw.prepare('SELECT model FROM actors WHERE id = ?').get(String(r5.id)) as { model: string };
      assert.equal(a5.model, 'delegate:claude');

      // Fallback 6: Truly unconfigured (no policy/settings/DB/API/PATH) -> actionable error
      const d6 = path.join(tmp, 'd6');
      fs.mkdirSync(d6, { recursive: true });
      await assert.rejects(
        () => runDelegateJson(['auto', 'Fallback 6', '--issue', issue.id], makeCtx(d6)),
        /Cannot resolve runtime for "ctx delegate auto".*roleModels\.worker\.model/,
      );
    } finally {
      await kClient.close().catch(() => {});
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it('routes new delegates immediately after onboarding and advanced settings changes', async (t) => {
  const dir = makeTmpDir('leaf-route-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  const socketPath = path.join(dir, 'kernel.sock');
  const tracesDir = path.join(dir, 'traces');
  const env = { HOME: dir, LEAF_DATA_DIR: dir, PATH: '' };
  const kernel = await startKernel({ stateDbPath, socketPath, tracesDir, groupCommitMs: 1 }, env);
  t.after(() => kernel.stop());
  const client = new KernelClient(socketPath, { env });
  await client.connect();
  t.after(() => client.close());
  await client.request({
    op: 'actor.upsert',
    actor: { id: 'agent1', kind: 'root', name: 'Leaf', status: 'idle', workDir: dir },
  });
  const issue = await client.request<{ id: string }>({
    op: 'issue.create', actorId: 'agent1', issue: { title: 'Routing', status: 'doing' },
  });
  const gateway = await startGateway({
    host: '127.0.0.1', port: 0, stateDbPath, socketPath, tracesDir, env,
    uploadsDir: path.join(dir, 'uploads'), settingsPath: path.join(dir, 'settings.json'),
    providerKeysPath: path.join(dir, 'provider-keys.json'), policyFilePath: path.join(dir, 'policy.json'),
  });
  t.after(() => gateway.close());
  const save = async (patch: Record<string, unknown>) => {
    const res = await fetch(gateway.address().url + '/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: patch }),
    });
    assert.equal(res.status, 200, await res.text());
  };
  const check = async (expected: string, ...args: string[]) => {
    const result = await runDelegateJson(['auto', 'Check routing', '--issue', issue.id, ...args], {
      stateDbPath, tracesDir, socketPath, actorId: 'agent1', cwd: dir, rawEnv: env,
    });
    const actor = kernel.db.raw.prepare('SELECT model FROM actors WHERE id = ?').get(String(result.id));
    assert.equal(actor?.model, expected);
  };
  await save({ rootRuntime: 'claude-cli', onboardingCompleted: true });
  await check('delegate:claude');
  const stage = await fetch(gateway.address().url + '/api/settings/provider-keys', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'openai', apiKey: 'sk-test-123456789', model: 'gpt-4o', stage: true, setAsRuntime: false }),
  });
  assert.equal(stage.status, 200);
  const { stagingId } = await stage.json() as { stagingId: string };
  await save({ rootRuntime: 'api', providerKind: 'openai', activeProviderKind: 'openai', 'model.root': 'gpt-4o',
    providerKeyStagingId: stagingId, onboardingCompleted: true, 'desktop.imports': { codingCliIds: [] } });
  await check('api:openai/gpt-4o');
  assert.match(readCliDispatchBlockReason(path.join(dir, 'settings.json'), 'codex') ?? '', /^cli_not_authorized/);
  await save({ worker: 'gpt-4o-mini' });
  await check('api:openai/gpt-4o-mini');
  await save({ worker: '' });
  // Custom API onboarding revokes local CLIs. Select both again as the desktop wizard does.
  const codex = 'cli-codex';
  const claude = 'cli-claude-code';
  await save({ rootRuntime: 'codex-cli', 'model.root': 'gpt-5', onboardingCompleted: true, 'desktop.imports': { codingCliIds: [codex, claude], primaryCodingCliId: codex } });
  await check('delegate:codex/gpt-5');
  await save({ rootRuntime: 'claude-cli', 'model.root': null, onboardingCompleted: true, 'desktop.imports': { codingCliIds: [claude, codex], primaryCodingCliId: claude } });
  await check('delegate:claude');
  await save({ rootRuntime: 'claude-cli', 'model.root': 'sonnet', projectRuntime: 'codex-cli',
    'model.worker': 'gpt-5', worker: 'gpt-5-mini' });
  await check('delegate:codex/gpt-5-mini');
  await check('delegate:codex/gpt-5-nano', '--model', 'gpt-5-nano');
  // saving model.worker folds into unified worker instead of being silently shadowed
  await save({ 'model.worker': 'gpt-5' });
  await check('delegate:codex/gpt-5');
  await save({ worker: '' });
  await check('delegate:codex');
  await save({ projectRuntime: 'claude-cli' });
  await check('delegate:claude/sonnet');

  // switching projectRuntime with stale worker in settings never produces cross-engine illegal models
  await save({ projectRuntime: 'codex-cli', 'model.worker': 'gpt-5.3-codex', worker: 'gpt-5.3-codex' });
  await check('delegate:codex/gpt-5.3-codex');
  await save({ projectRuntime: 'claude-cli' });
  await check('delegate:claude/sonnet');
  await save({ projectRuntime: 'api', providerKind: 'openai', activeProviderKind: 'openai', worker: 'sonnet' });
  await check('api:openai/gpt-4o');

  // Even if settings.json on disk is manually polluted with cross-engine worker, ctx delegate auto degrades safely
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ projectRuntime: 'api', providerKind: 'openai', activeProviderKind: 'openai', worker: 'sonnet' }),
  );
  await check('api:openai/gpt-4o');
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ projectRuntime: 'claude-cli', worker: 'gpt-5.3-codex' }),
  );
  await check('delegate:claude');
});

describe('CLI explicit --issue on spawn / fork / delegate', () => {
  const { makeDir, cleanup: cleanupTmpDirs } = createTempDirTracker('leaf-batch2-cli-');
  afterEach(cleanupTmpDirs);

  it('supports --issue, rejects invalid/--cmd --issue, ignores goal and parent IDs on fork', async () => {
    const tmp = makeDir();
    const stateDbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'repo');
    fs.mkdirSync(workDir, { recursive: true });

    const env: NodeJS.ProcessEnv = cleanCtxTestEnv({
      LEAF_CTX_PROXY_SOCK: '',
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_ACTOR_ID: 'root',
    });

    const kernel = await startKernel(
      {
        stateDbPath,
        tracesDir,
        socketPath,
        groupCommitMs: 2,
        idleSweepIntervalMs: 0,
      },
      env,
    );

    try {
      const kClient = new KernelClient(socketPath, { env });
      await kClient.connect();
      try {
        await kClient.request({
          op: 'actor.upsert',
          actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir },
        });
        await kClient.request({
          op: 'issue.create',
          issue: { id: 'I3514', num: 3514, title: 'Backend issue', status: 'doing', assigneeId: 'root' },
        });
        await kClient.request({
          op: 'issue.create',
          issue: { id: 'I3521', num: 3521, title: 'Verify issue', status: 'todo', assigneeId: 'root' },
        });

        const helpRes = await runCtxMain(['delegate', '--help'], { env, cwd: workDir });
        assert.equal(helpRes.exitCode, 0);
        assert.match(helpRes.stdout, /--issue\b/);
        for (const removed of ['spawn', 'fork']) {
          const remRes = await runCtxMain([removed, '--help'], { env, cwd: workDir });
          assert.equal(remRes.exitCode, 2);
          assert.match(remRes.stderr, new RegExp(`Unknown ctx command: ${removed}`));
        }

        const delExplicit = await runCtxMain(
          ['delegate', 'agy', 'implement backend', '--issue', 'i3514', '--id', 'w-del-1', '--json'],
          { env, cwd: workDir },
        );
        assert.equal(delExplicit.exitCode, 0, delExplicit.stderr);
        assert.equal(JSON.parse(delExplicit.stdout).issueId, 'I3514');
        assert.equal((await kClient.request<ActorRecord>({ op: 'actor.get', actorId: 'w-del-1' })).issueId, 'I3514');

        for (const badArgs of [
          ['delegate', 'agy', 'goal', '--issue', '3514'],
          ['delegate', 'agy', 'goal', '--issue', 'bad-id'],
          ['delegate', 'agy', 'goal', '--issue', 'I12345678'],
          ['delegate', 'agy', 'goal', '--issue', 'I0'],
          ['delegate', 'agy', 'goal', '--issue', 'I007'],
        ]) {
          const badRes = await runCtxMain(badArgs, { env, cwd: workDir });
          assert.equal(badRes.exitCode, 1);
          assert.match(badRes.stderr, /Invalid --issue value/);
        }

        const autoGoalDel = await runCtxMain(
          ['delegate', 'agy', 'Fix [[I3521]] and verify #I8888', '--id', 'w-auto-goal', '--json'],
          { env, cwd: workDir },
        );
        assert.equal(autoGoalDel.exitCode, 1);
        assert.match(autoGoalDel.stderr, /Missing required --issue Ixxxx/);
        assert.equal(await kClient.request<ActorRecord | null>({ op: 'actor.get', actorId: 'w-auto-goal' }), null);
      } finally {
        await kClient.close();
      }
    } finally {
      await kernel.stop();
    }
  });
});

describe('ctx delegate --node and --cap routing flags + local Runner interception', () => {
  it('parses and validates --node and repeatable/comma-separated --cap flags cleanly', () => {
    const parsed = parseWorktreeCommandArgs(
      ['codex', 'run build', '--issue', 'I3519', '--node', 'mac-b', '--cap', 'gpu-metal,git:repos', '--cap', 'gpu-metal', '--cap', 'mac:arm64'],
      { booleanFlags: ['isolate', 'subagents'] },
    );
    const routing = parseDelegateNodeRoutingFlags(parsed);
    assert.equal(routing.preferredNodeId, 'mac-b');
    assert.deepEqual(routing.requiredCapabilities, ['gpu-metal', 'git:repos', 'mac:arm64']);

    assert.throws(
      () => parseDelegateNodeRoutingFlags(parseWorktreeCommandArgs(['codex', 'g', '--node', 'bad node'])),
      /Invalid --node value/,
    );
    assert.throws(
      () => parseDelegateNodeRoutingFlags(parseWorktreeCommandArgs(['codex', 'g', '--node', ''])),
      /Missing value for --node|Invalid --node value/,
    );
    assert.throws(
      () => parseDelegateNodeRoutingFlags(parseWorktreeCommandArgs(['codex', 'g', '--cap'])),
      /Missing value for --cap/,
    );
    assert.throws(
      () => parseDelegateNodeRoutingFlags(parseWorktreeCommandArgs(['codex', 'g', '--cap', 'gpu-metal,,git:repos'])),
      /Invalid --cap value/,
    );
  });

  it('exposes --node and --cap in ctx delegate --help, persists preferredNodeId/requiredCapabilities in delegation payload, and blocks local inline Runner from stealing pinned turns', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r63-cli-data-'));
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r63-cli-work-'));
    const dbPath = path.join(dataDir, 'state.db');
    const tracesDir = path.join(dataDir, 'traces');
    const socketPath = path.join(dataDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const now = Date.now();
    db.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?, ?)`)
      .run(workDir, now);
    db.raw
      .prepare(`INSERT INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I3519', 3519, 'Node routing', 'doing', 1, ?, ?)`)
      .run(now, now);

    const env = cleanCtxTestEnv({
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_ACTOR_ID: 'agent1',
    });

    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
      env,
    });
    await kernel.start();

    let roStore: ReadOnlyLocalStore | null = null;
    try {
      roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
      const helpRes = await runCtxMain(['delegate', '--help'], { env, cwd: workDir });
      assert.equal(helpRes.exitCode, 0, helpRes.stderr);
      assert.match(helpRes.stdout, /--node/);
      assert.match(helpRes.stdout, /--cap/);
      assert.doesNotMatch(helpRes.stdout, /--goals/);

      const bothRes = await runCtxMain(
        ['delegate', 'codex', 'run on mac', '--issue', 'I3519', '--node', 'mac-b', '--cap', 'gpu-metal,git:repos', '--cap', 'mac:arm64', '--json'],
        { env, cwd: workDir },
      );
      assert.equal(bothRes.exitCode, 0, bothRes.stderr);
      const bothJson = JSON.parse(bothRes.stdout) as {
        id: string;
        preferredNodeId?: string;
        requiredCapabilities?: string[];
      };
      assert.equal(bothJson.preferredNodeId, 'mac-b');
      assert.deepEqual(bothJson.requiredCapabilities, ['gpu-metal', 'git:repos', 'mac:arm64']);

      const bothRow = db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = ? ORDER BY seq DESC LIMIT 1`)
        .get(bothJson.id) as { payload: string };
      const bothPayload = JSON.parse(bothRow.payload) as Record<string, unknown>;
      assert.equal(bothPayload.preferredNodeId, 'mac-b');
      assert.deepEqual(bothPayload.requiredCapabilities, ['gpu-metal', 'git:repos', 'mac:arm64']);

      const nodeOnlyRes = await runCtxMain(
        ['delegate', 'codex', 'pin to mac-b', '--issue', 'I3519', '--node', 'mac-b', '--json'],
        { env, cwd: workDir },
      );
      assert.equal(nodeOnlyRes.exitCode, 0, nodeOnlyRes.stderr);
      const nodeOnlyJson = JSON.parse(nodeOnlyRes.stdout) as { id: string; preferredNodeId?: string };
      assert.equal(nodeOnlyJson.preferredNodeId, 'mac-b');

      const localRes = await runCtxMain(
        ['delegate', 'codex', 'run locally', '--issue', 'I3519', '--json'],
        { env, cwd: workDir },
      );
      assert.equal(localRes.exitCode, 0, localRes.stderr);
      const localJson = JSON.parse(localRes.stdout) as { id: string };

      const requiresNode = createNodeRequirementReader(roStore);
      const checkNow = Date.now() + 1_000;
      assert.equal(requiresNode(bothJson.id, checkNow), true);
      assert.equal(requiresNode(nodeOnlyJson.id, checkNow), true);
      assert.equal(requiresNode(localJson.id, checkNow), false);
    } finally {
      try { roStore?.close(); } catch { /* ignore */ }
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('rejects shared temp roots and filesystem roots for remote node delegation while allowing dedicated temp subdirectories', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-remote-root-data-'));
    const dedicatedWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-remote-root-work-'));
    const dbPath = path.join(dataDir, 'state.db');
    const tracesDir = path.join(dataDir, 'traces');
    const socketPath = path.join(dataDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const now = Date.now();
    db.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?, ?)`)
      .run(dedicatedWorkDir, now);
    db.raw
      .prepare(`INSERT INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I100', 100, 'Remote root guard', 'doing', 1, ?, ?)`)
      .run(now, now);

    const env = cleanCtxTestEnv({
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_ACTOR_ID: 'agent1',
    });

    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
      env,
    });
    await kernel.start();

    const symlinkToTmp = path.join(dataDir, 'link-to-tmp');
    if (process.platform !== 'win32') {
      fs.symlinkSync('/tmp', symlinkToTmp);
    }

    const client = new KernelClient(socketPath, { env });
    try {
      const rejectedCases: ReadonlyArray<readonly [string, string[], string, NodeJS.ProcessEnv?]> = [
        ['--node + /tmp', ['delegate', 'codex', 'run task', '--issue', 'I100', '--node', 'mac-b', '--work-dir', '/tmp'], dedicatedWorkDir],
        ['--node + /var/tmp', ['delegate', 'codex', 'run task', '--issue', 'I100', '--node', 'mac-b', '--work-dir', '/var/tmp'], dedicatedWorkDir],
        ['--node + /var', ['delegate', 'codex', 'run task', '--issue', 'I100', '--node', 'mac-b', '--work-dir', '/var'], dedicatedWorkDir],
        ['--node + /private/tmp', ['delegate', 'codex', 'run task', '--issue', 'I100', '--node', 'mac-b', '--work-dir', '/private/tmp'], dedicatedWorkDir],
        ['--node + os.tmpdir()', ['delegate', 'codex', 'run task', '--issue', 'I100', '--node', 'mac-b', '--work-dir', os.tmpdir()], dedicatedWorkDir],
        ['--node + /', ['delegate', 'codex', 'run task', '--issue', 'I100', '--node', 'mac-b', '--work-dir', '/'], dedicatedWorkDir],
        ['--node + C:\\', ['delegate', 'codex', 'run task', '--issue', 'I100', '--node', 'mac-b', '--work-dir', 'C:\\'], dedicatedWorkDir],
        ['--cap + /tmp', ['delegate', 'codex', 'run task', '--issue', 'I100', '--cap', 'gpu-metal', '--work-dir', '/tmp'], dedicatedWorkDir],
        ['--node with implicit cwd=/tmp', ['delegate', 'codex', 'run task', '--issue', 'I100', '--node', 'mac-b'], '/tmp'],
        // Plain delegation (without --node / --cap) must also reject bare shared temp/system roots.
        ['local + /tmp', ['delegate', 'codex', 'run task', '--issue', 'I100', '--work-dir', '/tmp'], dedicatedWorkDir],
        ['local + /var/tmp', ['delegate', 'codex', 'run task', '--issue', 'I100', '--work-dir', '/var/tmp'], dedicatedWorkDir],
        ['local + /var', ['delegate', 'codex', 'run task', '--issue', 'I100', '--work-dir', '/var'], dedicatedWorkDir],
        ['local + /private/tmp', ['delegate', 'codex', 'run task', '--issue', 'I100', '--work-dir', '/private/tmp'], dedicatedWorkDir],
        ['local + os.tmpdir()', ['delegate', 'codex', 'run task', '--issue', 'I100', '--work-dir', os.tmpdir()], dedicatedWorkDir],
        ['local + /', ['delegate', 'codex', 'run task', '--issue', 'I100', '--work-dir', '/'], dedicatedWorkDir],
        ['local + Windows %TEMP%', ['delegate', 'codex', 'run task', '--issue', 'I100', '--work-dir', 'C:\\Users\\dev\\AppData\\Local\\Temp'], dedicatedWorkDir, { ...env, TEMP: 'C:\\Users\\dev\\AppData\\Local\\Temp' }],
        ['local with implicit cwd=/tmp', ['delegate', 'codex', 'run task', '--issue', 'I100'], '/tmp'],
        ...(process.platform !== 'win32'
          ? [
              ['--node + symlink to /tmp', ['delegate', 'codex', 'run task', '--issue', 'I100', '--node', 'mac-b', '--work-dir', symlinkToTmp], dedicatedWorkDir] as const,
              ['local + symlink to /tmp', ['delegate', 'codex', 'run task', '--issue', 'I100', '--work-dir', symlinkToTmp], dedicatedWorkDir] as const,
            ]
          : []),
      ];

      for (const [label, args, cwd, customEnv] of rejectedCases) {
        const res = await runCtxMain(args, { env: customEnv ?? env, cwd });
        assert.notEqual(res.exitCode, 0, `${label} must be rejected`);
        assert.match(res.stderr, /dedicated subdirectory/i, `${label} stderr must guide caller to a dedicated subdirectory: ${res.stderr}`);
      }

      // Direct Kernel IPC actor.upsert with delegation (both remote and local) must enforce the same guard.
      await client.connect();
      for (const [id, workDir, payload, expectedRe] of [
        ['del-direct-tmp', '/tmp', { cli: 'codex', goal: 'direct check', preferredNodeId: 'mac-b' }, /shared system temp root.*dedicated subdirectory/i],
        ['del-direct-local-tmp', '/tmp', { cli: 'codex', goal: 'direct local check' }, /shared system temp root.*dedicated subdirectory/i],
        ['del-direct-var', '/var', { cli: 'codex', goal: 'direct var check' }, /shared system directory.*dedicated subdirectory/i],
      ] as const) {
        await assert.rejects(
          () =>
            client.request({
              op: 'actor.upsert',
              actor: {
                id,
                kind: 'worker',
                name: id,
                parentId: 'agent1',
                status: 'idle',
                workDir,
                workspace: { kind: 'dir', root: workDir },
                issueId: 'I100',
                requireOpenIssue: true,
              },
              delegation: {
                targetActorId: id,
                senderId: 'agent1',
                kind: 'delegate',
                refId: 'I100',
                payload,
              },
            }),
          expectedRe,
        );
      }

      // No worker should have been created by any rejected attempt.
      const countRow = db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM actors WHERE kind = 'worker'`)
        .get() as { cnt: number };
      assert.equal(countRow.cnt, 0);

      // A dedicated subdirectory underneath /tmp (or os.tmpdir()) must continue to succeed for both remote and local delegations.
      const okRes = await runCtxMain(
        ['delegate', 'codex', 'run in dedicated subdir', '--issue', 'I100', '--node', 'mac-b', '--work-dir', dedicatedWorkDir, '--json'],
        { env, cwd: dedicatedWorkDir },
      );
      assert.equal(okRes.exitCode, 0, okRes.stderr);
      const okJson = JSON.parse(okRes.stdout) as { id: string; workDir: string; preferredNodeId?: string };
      assert.equal(okJson.workDir, dedicatedWorkDir);
      assert.equal(okJson.preferredNodeId, 'mac-b');

      const okLocalRes = await runCtxMain(
        ['delegate', 'codex', 'run local in dedicated subdir', '--issue', 'I100', '--work-dir', dedicatedWorkDir, '--json'],
        { env, cwd: dedicatedWorkDir },
      );
      assert.equal(okLocalRes.exitCode, 0, okLocalRes.stderr);
      const okLocalJson = JSON.parse(okLocalRes.stdout) as { id: string; workDir: string };
      assert.equal(okLocalJson.workDir, dedicatedWorkDir);
    } finally {
      try { await client.close(); } catch { /* ignore */ }
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(dedicatedWorkDir, { recursive: true, force: true });
    }
  });
});

describe('ctx delegate clean stdout contract & ctx wait strict target validation', () => {
  const { makeDir: makeR81Dir, cleanup: cleanupR81Dirs } = createTempDirTracker('leaf-r81-cli-');
  afterEach(cleanupR81Dirs);

  it('emits clean single-line actor ID on ctx delegate stdout (notes/slots on stderr) so W=$(ctx delegate ...) chains directly into ctx wait "$W" --register-only', async () => {
    const dir = makeR81Dir();
    const repoDir = path.join(dir, 'repo');
    await initTempGitRepo(repoDir);
    const wtBaseDir = path.join(dir, 'worktrees');

    const fx = await startCtxKernel({
      dir,
      actors: [{ id: 'agent1', kind: 'root', name: 'Master', status: 'running', workDir: dir }],
    });

    try {
      fx.db.raw
        .prepare(`INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)`)
        .run(
          RUNNER_CAPACITY_META_KEY,
          JSON.stringify({ totalMaxConcurrency: 30, runnerCount: 3, runners: [] }),
          Date.now(),
        );
      const env = fx.envFor('agent1', {
        LEAF_WORKTREE_BASE_DIR: wtBaseDir,
        LEAF_WORKTREE_ROOT: wtBaseDir,
      });

      const created = await runCtxMain(['issue', 'create', '--title', 'R81 test issue', '--status', 'todo'], {
        env,
        cwd: repoDir,
      });
      assert.equal(created.exitCode, 0, created.stderr);

      const d1 = await runCtxMain(
        ['delegate', 'agy', 'First task', '--issue', 'I1', '--id', 'del-sim-r81a', '--worktree'],
        { env, cwd: repoDir },
      );
      assert.equal(d1.exitCode, 0, d1.stderr);
      assert.equal(d1.stdout, 'del-sim-r81a\n');
      assert.equal(d1.stderr, '');

      const d2 = await runCtxMain(
        ['delegate', 'agy', 'Second task', '--issue', 'I1', '--id', 'del-sim-r81b', '--worktree'],
        { env, cwd: repoDir },
      );
      assert.equal(d2.exitCode, 0, d2.stderr);
      assert.equal(d2.stdout, 'del-sim-r81b\n');
      assert.equal(d2.stderr, '');

      const capturedId = d2.stdout.replace(/\n$/, '');
      const waitRes = await runCtxMain(
        ['wait', capturedId, '--register-only', '--next', 'merge second task', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(waitRes.exitCode, 0, waitRes.stderr);
      const parsedWait = JSON.parse(waitRes.stdout) as { id: string; status: string };
      assert.equal(parsedWait.status, 'waiting');
    } finally {
      await fx.close();
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('rejects malformed, stdout-polluted, comma-joined, sentinel, and non-existent targets in ctx wait (--register-only and blocking) with non-zero exit and zero fake wakeups', async () => {
    const dir = makeR81Dir();
    const fx = await startCtxKernel({
      dir,
      actors: [
        { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir },
        { id: 'del-sim-real1', kind: 'worker', name: 'console-v3-opus', parentId: 'agent1', status: 'running', workDir: dir },
        { id: 'cmd-real1', kind: 'worker', name: 'watch-build', parentId: 'agent1', status: 'running', workDir: dir },
      ],
    });

    try {
      const env = fx.envFor('agent1');

      for (const bad of [
        '',
        '   ',
        'del-sim-real1\n[slots: 10/30 | ready_todo: 0]',
        'del-sim-real1\nnote: worktree scope=. (7 active worktrees)\n[slots: 7/30 | ready_todo: 0]',
        'del-sim-real1 extra',
        'del-sim-real1,cmd-real1',
        'undefined',
        'null',
        'agent:undefined',
        'issue:undefined',
      ]) {
        assert.throws(() => normalizeWaitSpecArg(bad), `normalizeWaitSpecArg must reject ${JSON.stringify(bad)}`);
      }

      const invalidRegisterCases = [
        '   ',
        'del-sim-real1\n[slots: 10/30 | ready_todo: 0]',
        'del-sim-real1\nnote: worktree scope=. (7 active worktrees)\n[slots: 7/30 | ready_todo: 0]',
        'del-sim-real1 extra',
        'del-sim-real1,cmd-real1',
        'undefined',
        'null',
        'console-v3-opus',
        'del-sim-missing',
        'cmd-missing',
        'bg-99887766',
      ];
      for (const target of invalidRegisterCases) {
        const res = await runCtxMain(['wait', target, '--register-only'], { env, cwd: dir });
        assert.notEqual(res.exitCode, 0, `ctx wait ${JSON.stringify(target)} --register-only must fail non-zero`);
        assert.ok(res.stderr.trim().length > 0, `expected clear error on stderr for ${JSON.stringify(target)}`);
      }

      const blockingMissing = await runCtxMain(['wait', 'del-sim-missing', '--timeout', '5000'], { env, cwd: dir });
      assert.notEqual(blockingMissing.exitCode, 0, 'blocking ctx wait on missing actor must fail non-zero');
      assert.match(blockingMissing.stderr, /does not exist/i);

      const blockingBg = await runCtxMain(['wait', 'bg-99887766', '--timeout', '5000'], { env, cwd: dir });
      assert.notEqual(blockingBg.exitCode, 0);
      assert.match(blockingBg.stderr, /ctx wait extend bg-99887766/i);

      const waitRows = (fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM actor_waits`).get() as { c: number }).c;
      assert.equal(waitRows, 0);
      const fakeInbox = (
        fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE kind = 'wait.satisfied'`).get() as { c: number }
      ).c;
      assert.equal(fakeInbox, 0);

      const okWorker = await runCtxMain(['wait', 'del-sim-real1', '--register-only', '--json'], { env, cwd: dir });
      assert.equal(okWorker.exitCode, 0, okWorker.stderr);
      assert.equal((JSON.parse(okWorker.stdout) as { status: string }).status, 'waiting');

      const okCmd = await runCtxMain(['wait', 'cmd-real1', '--register-only', '--json'], { env, cwd: dir });
      assert.equal(okCmd.exitCode, 0, okCmd.stderr);
      assert.equal((JSON.parse(okCmd.stdout) as { status: string }).status, 'waiting');
    } finally {
      await fx.close();
    }
  });
});

describe('ctx delegate --return-read, --issue I1,I2,I3 multi-issue binding & ctx wait --all', () => {
  const { makeDir: makeI4609Dir, cleanup: cleanupI4609Dirs } = createTempDirTracker('leaf-i4609-cli-');
  afterEach(cleanupI4609Dirs);

  it('supports --return-read (default soon), multi-issue --issue I1,I2,I3 promotion + ctx ps display, and ctx wait --all', async () => {
    const dir = makeI4609Dir();
    const fx = await startCtxKernel({
      dir,
      actors: [{ id: 'agent1', kind: 'root', name: 'Master', status: 'running', workDir: dir }],
    });
    try {
      const env = fx.envFor('agent1');
      for (const title of ['Issue one', 'Issue two', 'Issue three', 'Closed issue']) {
        const res = await runCtxMain(['issue', 'create', '--title', title, '--status', 'todo'], { env, cwd: dir });
        assert.equal(res.exitCode, 0, res.stderr);
      }
      const closeRes = await runCtxMain(['issue', 'close', 'I4', '--reason', 'done'], { env, cwd: dir });
      assert.equal(closeRes.exitCode, 0, closeRes.stderr);

      // 1. Invalid --return-read and closed secondary issue fail closed
      const badReturnRead = await runCtxMain(
        ['delegate', 'agy', 'bad rr', '--issue', 'I1', '--return-read', 'interrupt'],
        { env, cwd: dir },
      );
      assert.notEqual(badReturnRead.exitCode, 0);
      assert.match(badReturnRead.stderr, /Invalid --return-read/);

      const closedSecondary = await runCtxMain(
        ['delegate', 'agy', 'closed secondary', '--issue', 'I1,I4'],
        { env, cwd: dir },
      );
      assert.notEqual(closedSecondary.exitCode, 0);
      assert.match(closedSecondary.stderr, /Issue I4 is closed/);

      // 2. Multi-issue delegate with default --return-read soon
      const dMulti = await runCtxMain(
        ['delegate', 'agy', 'Batch three issues', '--issue', 'I1,I2,I3,I2', '--id', 'w-multi', '--json'],
        { env, cwd: dir },
      );
      assert.equal(dMulti.exitCode, 0, dMulti.stderr);
      const multiOut = JSON.parse(dMulti.stdout) as { id: string; issueId: string; issueIds: string[]; returnRead: string; inboxSeq: number };
      assert.equal(multiOut.id, 'w-multi');
      assert.equal(multiOut.issueId, 'I1');
      assert.deepEqual(multiOut.issueIds, ['I1', 'I2', 'I3']);
      assert.equal(multiOut.returnRead, 'soon');

      // All three issues promoted todo -> doing and bound in actor_issues
      for (const id of ['I1', 'I2', 'I3']) {
        const row = fx.db.raw.prepare(`SELECT status FROM issues WHERE id = ?`).get(id) as { status: string };
        assert.equal(row.status, 'doing', `${id} must be promoted to doing`);
      }
      const boundRows = fx.db.raw
        .prepare(`SELECT issue_id FROM actor_issues WHERE actor_id = 'w-multi' ORDER BY created_at ASC, issue_id ASC`)
        .all() as Array<{ issue_id: string }>;
      assert.deepEqual(boundRows.map((r) => r.issue_id), ['I1', 'I2', 'I3']);

      const delegateRow = fx.db.raw
        .prepare(`SELECT payload FROM inbox WHERE seq = ?`)
        .get(multiOut.inboxSeq) as { payload: string };
      const delegatePayload = JSON.parse(delegateRow.payload) as { returnRead?: string; issueIds?: string[] };
      assert.equal(delegatePayload.returnRead, 'soon');
      assert.deepEqual(delegatePayload.issueIds, ['I1', 'I2', 'I3']);

      // 3. Single-issue delegate with explicit --return-read now
      const dSingle = await runCtxMain(
        ['delegate', 'agy', 'Urgent single', '--issue', 'I1', '--return-read', 'now', '--id', 'w-urgent', '--json'],
        { env, cwd: dir },
      );
      assert.equal(dSingle.exitCode, 0, dSingle.stderr);
      const singleOut = JSON.parse(dSingle.stdout) as { id: string; issueId: string; issueIds?: string[]; returnRead: string };
      assert.equal(singleOut.issueId, 'I1');
      assert.equal(singleOut.issueIds, undefined, 'single-issue delegate keeps backward-compatible JSON shape');
      assert.equal(singleOut.returnRead, 'now');

      // 4. ctx ps renders issue=I1,I2,I3 for multi-issue worker and issue=I1 for single-issue worker
      const psText = await runCtxMain(['ps'], { env, cwd: dir });
      assert.equal(psText.exitCode, 0, psText.stderr);
      assert.match(psText.stdout, /w-multi[^\n]*issue=I1,I2,I3/);
      assert.match(psText.stdout, /w-urgent[^\n]*issue=I1(?:\s|$)/);

      // 5. ctx wait --all batch-registers waits for active child workers and skips already-waited ones
      const firstWait = await runCtxMain(['wait', 'w-multi', '--register-only'], { env, cwd: dir });
      assert.equal(firstWait.exitCode, 0, firstWait.stderr);

      const waitAll1 = await runCtxMain(['wait', '--all', '--next', 'review batch', '--json'], { env, cwd: dir });
      assert.equal(waitAll1.exitCode, 0, waitAll1.stderr);
      const waitAllOut1 = JSON.parse(waitAll1.stdout) as {
        registered: Array<{ id: string; targetId: string; status: string }>;
        skipped: string[];
        totalActiveWorkers: number;
      };
      assert.equal(waitAllOut1.totalActiveWorkers, 2);
      assert.deepEqual(waitAllOut1.skipped, ['w-multi']);
      assert.deepEqual(waitAllOut1.registered.map((r) => r.targetId), ['w-urgent']);

      // Re-running ctx wait --all registers 0 new waits and skips both
      const waitAll2 = await runCtxMain(['wait', '--all', '--json'], { env, cwd: dir });
      assert.equal(waitAll2.exitCode, 0, waitAll2.stderr);
      const waitAllOut2 = JSON.parse(waitAll2.stdout) as { registered: unknown[]; skipped: string[] };
      assert.equal(waitAllOut2.registered.length, 0);
      assert.deepEqual([...waitAllOut2.skipped].sort(), ['w-multi', 'w-urgent']);

      // Rejects positional arg or --timeout with --all
      const badWaitPos = await runCtxMain(['wait', '--all', 'w-multi'], { env, cwd: dir });
      assert.notEqual(badWaitPos.exitCode, 0);
      assert.match(badWaitPos.stderr, /Cannot combine --all with positional/);

      const badWaitTimeout = await runCtxMain(['wait', '--all', '--timeout', '1000'], { env, cwd: dir });
      assert.notEqual(badWaitTimeout.exitCode, 0);
      assert.match(badWaitTimeout.stderr, /Cannot combine --all with --timeout/);

      // 6. P1 #1 regression: ctx wait --all MUST ignore completed idle (no pending inbox), held, closed, and exited workers
      await fx.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-completed-idle', kind: 'worker', name: 'IdleDone', parentId: 'agent1', status: 'idle', workDir: dir },
      });
      await fx.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-held', kind: 'worker', name: 'Held', parentId: 'agent1', status: 'held', workDir: dir },
      });
      await fx.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-exited', kind: 'worker', name: 'Exited', parentId: 'agent1', status: 'exited', workDir: dir },
      });
      const waitAllNonActive = await runCtxMain(['wait', '--all', '--json'], { env, cwd: dir });
      assert.equal(waitAllNonActive.exitCode, 0, waitAllNonActive.stderr);
      const nonActiveOut = JSON.parse(waitAllNonActive.stdout) as {
        registered: Array<{ targetId: string }>;
        skipped: string[];
        totalActiveWorkers: number;
      };
      assert.equal(nonActiveOut.totalActiveWorkers, 2, 'only running/queued workers count as active');
      assert.equal(nonActiveOut.registered.length, 0, 'completed idle/held/exited workers must NOT be registered by wait --all');
      assert.deepEqual([...nonActiveOut.skipped].sort(), ['w-multi', 'w-urgent']);

      // 7. P1 #2 regression: reusing same --id with single-issue delegate preserves prior actor_issues bindings
      const reuse1 = await runCtxMain(
        ['delegate', 'agy', 'First task on reused worker', '--issue', 'I1', '--id', 'w-reuse', '--json'],
        { env, cwd: dir },
      );
      assert.equal(reuse1.exitCode, 0, reuse1.stderr);
      const reuse2 = await runCtxMain(
        ['delegate', 'agy', 'Second task on reused worker', '--issue', 'I2', '--id', 'w-reuse', '--json'],
        { env, cwd: dir },
      );
      assert.equal(reuse2.exitCode, 0, reuse2.stderr);
      const reuseBound = fx.db.raw
        .prepare(`SELECT issue_id FROM actor_issues WHERE actor_id = 'w-reuse' ORDER BY issue_id ASC`)
        .all() as Array<{ issue_id: string }>;
      assert.deepEqual(
        reuseBound.map((r) => r.issue_id),
        ['I1', 'I2'],
        'single-issue reuse of same --id must preserve prior actor_issues bindings',
      );
    } finally {
      await fx.close();
    }
  });
});
