import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { startKernel } from '../../kernel/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-deps-'));
  const socketPath = path.join(dir, 'kernel.sock');
  const stateDbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const kernel = await startKernel(
    {
      stateDbPath, socketPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0,
      commandWorktreeRoot: dir,
    },
    cleanCtxTestEnv(),
  );
  t.after(async () => {
    await kernel.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const db = kernel.db.raw;
  db.prepare("INSERT INTO kernel_meta(key, val, updated_at) VALUES ('autopilotUntil', ?, ?)").run(String(Number.MAX_SAFE_INTEGER), Date.now());
  db.prepare("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root','root','root','idle',?)").run(Date.now());
  const env = cleanCtxTestEnv({
    LEAF_KERNEL_SOCK: socketPath, LEAF_STATE_DB: stateDbPath, LEAF_TRACES_DIR: tracesDir,
    LEAF_ACTOR_ID: 'root', LEAF_SANDBOX_ROOT: dir,
  });
  async function issue(...args: string[]) {
    const result = await runCtxMain(['issue', ...args], { cwd: dir, env });
    if (result.exitCode === 1) throw new Error(result.stderr);
    assert.equal(result.exitCode, 0, result.stderr);
  }
  const snapshot = () => [
    db.prepare('SELECT * FROM issues ORDER BY id').all(),
    db.prepare('SELECT * FROM issue_deps ORDER BY issue_id, blocked_by_id').all(),
  ];
  return { issue, snapshot, db, sweep: () => kernel.server.timers.sweepIdleProjects(Date.now()) };
}

it('rejects missing blockers on create and set without retaining earlier edges', async (t) => {
  const { issue, snapshot } = await setup(t);
  await issue('create', 'first');
  await issue('create', 'second');
  const before = snapshot();
  await assert.rejects(issue('create', 'third', '--blocked-by', 'I1,I999'), /I999/);
  await assert.rejects(issue('set', 'I2', '--add-blocker', 'I1,I999'), /I999/);
  assert.deepEqual(snapshot(), before);
});

it('rolls back an auto-numbered create that blocks itself', async (t) => {
  const { issue, snapshot } = await setup(t);
  const before = snapshot();
  await assert.rejects(issue('create', 'self', '--blocked-by', 'I1'), /cycle detected/);
  assert.deepEqual(snapshot(), before);
});

it('preserves fields, permanent defer and dependencies on self and indirect cycles', async (t) => {
  const { issue, snapshot, db, sweep } = await setup(t);
  await issue('create', 'first', '--defer-until', 'forever');
  await issue('create', 'second', '--blocked-by', 'I1');
  await issue('create', 'third');
  const before = snapshot();
  for (const id of ['I1', 'I2']) {
    await assert.rejects(issue('set', 'I1', '--priority', '1', '--defer-until', 'none',
      '--add-blocker', 'I3,' + id), /cycle detected/);
    assert.deepEqual(snapshot(), before);
  }
  await sweep();
  const reminder = db.prepare("SELECT payload FROM inbox WHERE kind='idle_sweep'").get();
  assert.deepEqual(JSON.parse(String(reminder?.payload)).readyIssueIds, ['I3']);
  await issue('set', 'I1', '--defer-until', 'none', '--add-blocker', 'I3');
  assert.equal(db.prepare("SELECT defer_until FROM issues WHERE id='I1'").get()?.defer_until, null);
  assert.ok(db.prepare("SELECT 1 FROM issue_deps WHERE issue_id='I1' AND blocked_by_id='I3'").get());
});

it('permanent defer supersedes a legacy parked revisit until explicitly cleared', async (t) => {
  const { issue, db, sweep } = await setup(t);
  await issue('create', 'parked');
  await issue('set', 'I1', '--defer-until', 'forever', '--meta', '{"stage":"parked","revisitAt":1000000000000}');
  assert.equal(db.prepare("SELECT json_extract(meta, '$.revisitAt') AS at FROM issues WHERE id='I1'").get()?.at, null);
  assert.deepEqual((await sweep()).revisitedIssues, []);
  assert.equal(db.prepare("SELECT 1 FROM inbox WHERE kind IN ('issue.revisit','idle_sweep')").get(), undefined);
  const read = () => db.prepare("SELECT defer_until FROM issues WHERE id='I1'").get()?.defer_until;
  assert.equal(read(), -1);
  await issue('set', 'I1', '--defer-until', 'none');
  assert.equal(read(), null);
});

it('only unresolved dependencies block dispatch', async (t) => {
  const { issue, db, sweep } = await setup(t);
  await issue('create', 'open');
  await issue('create', 'closed', '--status', 'done');
  await issue('create', 'blocked', '--blocked-by', 'I1');
  await issue('create', 'ready', '--blocked-by', 'I2');
  await sweep();
  const reminder = db.prepare("SELECT payload FROM inbox WHERE kind='idle_sweep'").get();
  assert.deepEqual(JSON.parse(String(reminder?.payload)).readyIssueIds.sort(), ['I1', 'I4']);
  const before = db.prepare("SELECT * FROM issues WHERE id='I3'").get();
  await issue('set', 'I3', '--remove-blocker', 'I1', '--add-blocker', 'I2');
  assert.deepEqual(db.prepare("SELECT * FROM issues WHERE id='I3'").get(), before);
  assert.ok(db.prepare("SELECT 1 FROM issue_deps WHERE issue_id='I3' AND blocked_by_id='I2'").get());
});
