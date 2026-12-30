import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  WAIT_POLL_BACKOFF_MS,
  cmdWait,
  computeWaitPollDelayMs,
} from '../src/ctx/commands/wait-list.ts';
import {
  buildPipelineScoreboard,
  computePeakConcurrencyFromIntervals,
  formatPipelineScoreboardText,
  parseGitStatusPorcelainZ,
  probeWorktreeDirtyFiles,
  type PipelineScoreboard,
} from '../src/ctx/commands/work-ps-pipeline.ts';
import { loadCtxEnv } from '../src/ctx/env.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

describe('ctx ps pipeline, held-worker visibility, resume guard, and ctx wait poll backoff contracts', () => {
  const tmp = createTempDirTracker('leaf-ctx-ps-waits-');
  afterEach(() => tmp.cleanup());

  function makeTempGitRepo(prefix: string): string {
    const dir = tmp.makeDir(prefix);
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), '# test repo\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'shared.ts'), 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    return dir;
  }

  function addWorktree(repoDir: string, wtDir: string, branch: string): void {
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', branch, wtDir, 'HEAD'], { stdio: 'ignore' });
  }

  // ── ctx wait bounded poll backoff ──

  it('computeWaitPollDelayMs follows 25 -> 50 -> 100 -> 250ms cap and clamps to remaining deadline', () => {
    assert.deepEqual([...WAIT_POLL_BACKOFF_MS], [25, 50, 100, 250]);

    assert.equal(computeWaitPollDelayMs(0, 10_000), 25);
    assert.equal(computeWaitPollDelayMs(1, 10_000), 50);
    assert.equal(computeWaitPollDelayMs(2, 10_000), 100);
    assert.equal(computeWaitPollDelayMs(3, 10_000), 250);
    assert.equal(computeWaitPollDelayMs(4, 10_000), 250);
    assert.equal(computeWaitPollDelayMs(20, 10_000), 250);

    assert.equal(computeWaitPollDelayMs(0, 12), 12);
    assert.equal(computeWaitPollDelayMs(3, 80), 80);
    assert.equal(computeWaitPollDelayMs(3, 0), 1);
    assert.equal(computeWaitPollDelayMs(3, -50), 1);

    assert.equal(computeWaitPollDelayMs(0, 10_000, 10), 10);
    assert.equal(computeWaitPollDelayMs(1, 10_000, 10), 20);
    assert.equal(computeWaitPollDelayMs(2, 10_000, 10), 40);
    assert.equal(computeWaitPollDelayMs(3, 10_000, 10), 80);
    assert.equal(computeWaitPollDelayMs(4, 10_000, 10), 160);
    assert.equal(computeWaitPollDelayMs(5, 10_000, 10), 250);
    assert.equal(computeWaitPollDelayMs(0, 10_000, 400), 400);
    assert.equal(computeWaitPollDelayMs(3, 10_000, 400), 400);
  });

  it('synchronous cmdWait stays fast on early completion and backs off on longer waits instead of 25ms busy-polling', async () => {
    const dir = tmp.makeDir('leaf-i666-wait-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
      )
      .run(now);
    kdb.raw
      .prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES ('I666', 666, 'Wait backoff test', '', 'doing', 1, 'root', NULL, ?, ?, '{}')`,
      )
      .run(now, now);

    const ctxEnv = loadCtxEnv(
      cleanCtxTestEnv({
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: path.join(dir, 'missing.sock'),
        LEAF_ACTOR_ID: 'root',
      }),
    );

    const origSetTimeout = globalThis.setTimeout;
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const recordedSleeps: number[] = [];

    try {
      process.stdout.write = (() => true) as typeof process.stdout.write;

      const closer = origSetTimeout(() => {
        kdb.raw.prepare(`UPDATE issues SET status = 'done', updated_at = ? WHERE id = 'I666'`).run(Date.now());
      }, 10);

      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
        fn: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (typeof ms === 'number') recordedSleeps.push(ms);
        return origSetTimeout(fn, ms, ...args);
      }) as typeof setTimeout;

      const tFast0 = Date.now();
      const fastCode = await cmdWait(['issue:I666', '--timeout', '2000', '--json'], ctxEnv);
      const fastElapsed = Date.now() - tFast0;
      clearTimeout(closer);

      assert.equal(fastCode, 0);
      assert.ok(fastElapsed < 250, `expected fast completion, took ${fastElapsed}ms`);
      assert.ok(recordedSleeps.length >= 1);
      assert.equal(recordedSleeps[0], 25);

      kdb.raw.prepare(`UPDATE issues SET status = 'doing', updated_at = ? WHERE id = 'I666'`).run(Date.now());
      recordedSleeps.length = 0;

      await assert.rejects(
        () => cmdWait(['issue:I666', '--timeout', '700', '--json'], ctxEnv),
        /Timed out waiting for issue:I666 after 700ms/,
      );

      assert.ok(recordedSleeps.length >= 4 && recordedSleeps.length <= 8, `got ${recordedSleeps.length}: [${recordedSleeps.join(', ')}]`);
      assert.equal(recordedSleeps[0], 25);
      assert.equal(recordedSleeps[1], 50);
      assert.equal(recordedSleeps[2], 100);
      assert.equal(recordedSleeps[3], 250);
      for (const s of recordedSleeps) {
        assert.ok(s >= 1 && s <= 250);
      }
    } finally {
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
      process.stdout.write = origStdoutWrite;
      kdb.close();
    }
  });

  it('ctx wait closes a stalled proxy at the deadline and rejects late success without polling again', async (t) => {
    const dir = tmp.makeDir('leaf-i4958-');
    const socketPath = path.join(dir, 'proxy.sock');
    const env = cleanCtxTestEnv({
      LEAF_DATA_DIR: dir, LEAF_STATE_DB: path.join(dir, 'missing.db'),
      LEAF_TRACES_DIR: path.join(dir, 'traces'), LEAF_CTX_PROXY_SOCK: socketPath,
    });
    const now = Date.now;
    let offset = 0;
    t.mock.method(Date, 'now', () => now() + offset);
    let mode: 'stall' | 'late' | 'pending' | 'ready' = 'stall';
    let requests = 0;
    const closed = Promise.withResolvers<void>();
    const stub = net.createServer((socket) => {
      createInterface({ input: socket }).once('line', (line) => {
        const { id, op } = JSON.parse(line);
        assert.equal(op, 'issue.get');
        requests++;
        const reply = (status: string) => socket.end(JSON.stringify({ id, ok: true, data: { id: 'I4958', status } }) + '\n');
        if (mode === 'stall') {
          const fallback = setTimeout(() => reply('done'), 2_000);
          socket.once('close', () => { closed.resolve(); clearTimeout(fallback); });
          return;
        }
        // Simulate a reply delivered past the deadline before the timeout callback can run.
        if (mode === 'late') offset += 5_000;
        if (mode === 'pending') setTimeout(() => { offset += 5_000; }, 10);
        reply(mode === 'pending' ? 'doing' : 'done');
      });
    });
    await new Promise<void>((resolve) => stub.listen(socketPath, resolve));
    try {
      const wait = (ms: number) => runCtxMain(
        ['wait', 'issue:I4958', '--timeout', String(ms), '--poll-ms', '100', '--json'], { env, cwd: dir },
      );
      const start = now();
      const stalled = await wait(150);
      assert.equal(stalled.exitCode, 1);
      assert.match(stalled.stderr, /Timed out waiting for issue:I4958 after 150ms/);
      await closed.promise;
      assert.ok(now() - start < 1_500, 'must close the socket before the delayed reply');
      for (mode of ['late', 'pending'] as const) {
        requests = 0;
        const result = await wait(1_000);
        assert.equal(result.exitCode, 1);
        assert.match(result.stderr, /Timed out waiting for issue:I4958 after 1000ms/);
        assert.equal(requests, 1);
      }
      mode = 'ready';
      const ready = await wait(1_000);
      assert.equal(ready.exitCode, 0, ready.stderr);
      assert.equal(JSON.parse(ready.stdout).satisfied, true);
    } finally {
      await new Promise<void>((resolve) => stub.close(() => resolve()));
    }
  });

  // ── ctx ps --pipeline scoreboard ──

  it('parseGitStatusPorcelainZ parses modified, untracked, spaces, unicode, and renames cleanly', () => {
    const raw = [' M src/shared.ts', '?? src/new file.ts', 'A  docs/中文报告.md', 'R  src/renamed-new.ts', 'src/renamed-old.ts', ''].join('\0');
    assert.deepEqual(parseGitStatusPorcelainZ(raw), [
      'docs/中文报告.md',
      'src/new file.ts',
      'src/renamed-new.ts',
      'src/renamed-old.ts',
      'src/shared.ts',
    ]);
  });

  it('computePeakConcurrencyFromIntervals merges same-actor overlaps and avoids boundary handoff double-counting', () => {
    const t0 = 1_000_000;
    assert.equal(
      computePeakConcurrencyFromIntervals(
        [
          { actorId: 'w1', start: t0, end: t0 + 100 },
          { actorId: 'w1', start: t0 + 20, end: t0 + 80 },
          { actorId: 'w2', start: t0 + 100, end: t0 + 200 },
          { actorId: 'w3', start: t0 + 120, end: t0 + 180 },
          { actorId: 'w4', start: t0 - 500, end: t0 - 100 },
        ],
        t0,
        t0 + 300,
      ),
      2,
    );
  });

  it('shows cumulative elapsed and scoped retry reasons in ps, pipeline and show only while retrying', async () => {
    const cwd = tmp.makeDir('leaf-retry-status-');
    const dbPath = path.join(cwd, 'state.db');
    const now = Date.now();
    const db = openKernelDb(dbPath);
    try {
      db.raw.exec(`
        INSERT INTO actors(id,kind,name,parent_id,status,updated_at) VALUES
          ('agent1','root','Master',NULL,'idle',1), ('w','worker','test','agent1','running',1);
        INSERT INTO turn_attempts(attempt_id,actor_id,turn_id,lease_epoch,attempt_num,status,started_at,settled_at,updated_at) VALUES
          ('a','w','t1',1,1,'failed',${now-720000},${now-200000},1),
          ('b','w','t2',2,1,'failed',${now-180000},${now-100000},2),
          ('c','w','t3',3,2,'running',${now-60000},NULL,3);
        INSERT INTO turn_attempt_inbox(attempt_id,actor_id,inbox_seq,attempt_num,status,failure_reason,updated_at) VALUES
          ('a','w',1,1,'failed','turn_timeout:no_output [shell] SECRET',1),
          ('b','w',2,1,'failed','unrelated',2),
          ('c','w',1,2,'running',NULL,3), ('c','w',3,1,'running',NULL,3);
      `);
      const env = cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_ACTOR_ID: 'agent1' });
      for (const args of [['ps'], ['ps','--full'], ['ps','--pipeline'], ['show','w']]) {
        const result = await runCtxMain(args, { env, cwd });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.match(result.stdout, /retry=2\/3 last_err=turn_timeout:no_output elapsed=12m/);
        assert.doesNotMatch(result.stdout, /SECRET|unrelated/);
      }
      const res = await runCtxMain(['ps','--pipeline','--json'], { env, cwd });
      const { concurrency } = JSON.parse(res.stdout) as PipelineScoreboard;
      assert.equal(concurrency.running5mCount, 1);
      assert.equal(concurrency.longRunning10m[0]?.actorId, 'w');
      assert.equal(concurrency.activeWorkers[0]?.startedAt, now - 720000);
      assert.equal(concurrency.activeWorkers[0]?.retry?.lastError, 'turn_timeout:no_output');
      db.raw.exec("UPDATE turn_attempts SET status='completed' WHERE attempt_id='c'");
      const done = await runCtxMain(['show','w','--json'], { env, cwd });
      assert.equal(JSON.parse(done.stdout).retry, undefined);
    } finally {
      db.close();
    }
  });

  it('outputs concurrency watermark, unblocked ready todo list, and dirty worktree file conflicts in JSON and text modes', async () => {
    const tmpRoot = tmp.makeDir('leaf-i3760-ps-pipeline-');
    const repoDir = makeTempGitRepo('leaf-i3760-repo-');
    const wt1 = path.join(tmpRoot, 'wt-w1');
    const wt2 = path.join(tmpRoot, 'wt-w2');
    const wtClean = path.join(tmpRoot, 'wt-w4');
    const dataDir = path.join(tmpRoot, 'data');
    const dbPath = path.join(dataDir, 'state.db');
    fs.mkdirSync(dataDir, { recursive: true });

    addWorktree(repoDir, wt1, 'leaf/w1');
    addWorktree(repoDir, wt2, 'leaf/w2');
    addWorktree(repoDir, wtClean, 'leaf/w4');

    fs.writeFileSync(path.join(wt1, 'src', 'shared.ts'), 'export const v = 2;\n', 'utf8');
    fs.writeFileSync(path.join(wt1, 'src', 'only-w1.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(wt2, 'src', 'shared.ts'), 'export const v = 3;\n', 'utf8');

    const now = Date.now();
    const db = openKernelDb(dbPath);
    try {
      const insertActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, issue_id, work_dir, workspace_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertActor.run('agent1', 'root', 'Master', null, 'idle', null, repoDir, JSON.stringify({ kind: 'dir', root: repoDir }), now);
      insertActor.run('w1', 'worker', 'worker-1', 'agent1', 'running', 'I100', wt1, JSON.stringify({ kind: 'worktree', id: 'w1', root: wt1, repo: repoDir, branch: 'leaf/w1', writeScope: ['src/**'] }), now - 12 * 60_000);
      insertActor.run('w2', 'worker', 'worker-2', 'agent1', 'running', 'I101', wt2, JSON.stringify({ kind: 'worktree', id: 'w2', root: wt2, repo: repoDir, branch: 'leaf/w2', writeScope: ['.'] }), now - 2 * 60_000);
      insertActor.run('sub1', 'worker', 'nested-sub', 'w1', 'running', null, repoDir, JSON.stringify({ kind: 'dir', root: repoDir }), now - 60_000);
      insertActor.run('w3-exited', 'worker', 'worker-3', 'agent1', 'exited', null, repoDir, JSON.stringify({ kind: 'dir', root: repoDir }), now - 60_000);
      insertActor.run('w4-idle', 'worker', 'worker-4', 'agent1', 'idle', null, wtClean, JSON.stringify({ kind: 'worktree', id: 'w4-idle', root: wtClean, repo: repoDir, branch: 'leaf/w4', writeScope: ['docs/**'] }), now - 3 * 60_000);

      const insertAttempt = db.raw.prepare(
        `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, status, started_at, settled_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
      );
      insertAttempt.run('att-1', 'w1', 'turn-1', 'running', now - 12 * 60_000, null, now - 12 * 60_000);
      insertAttempt.run('att-2', 'w2', 'turn-2', 'running', now - 2 * 60_000, null, now - 5_000);
      insertAttempt.run('att-3', 'w3-exited', 'turn-3', 'completed', now - 4 * 60_000, now - 60_000, now - 60_000);
      insertAttempt.run('att-sub', 'sub1', 'turn-sub', 'running', now - 60_000, null, now - 60_000);

      const insertIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, status, priority, assignee_id, defer_until, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertIssue.run('I201', 201, 'High priority ready todo', 'todo', 1, null, null, now - 10_000, now);
      insertIssue.run('I202', 202, 'Root assigned ready todo', 'todo', 2, 'agent1', null, now - 5_000, now);
      insertIssue.run('I100', 100, 'In-flight bound to running w1', 'todo', 0, 'agent1', null, now - 20_000, now);
      insertIssue.run('I203', 203, 'Already doing', 'doing', 1, 'agent1', null, now - 10_000, now);
      insertIssue.run('I204', 204, 'Deferred into future', 'todo', 1, null, now + 30 * 60_000, now - 10_000, now);
      insertIssue.run('I206', 206, 'Blocked by open dep', 'todo', 1, null, null, now - 10_000, now);
      db.raw.prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I206', 'I203', ?)`).run(now);
      insertIssue.run('I208', 208, 'Busy secondary', 'todo', 1, null, null, now - 10_000, now);
      db.raw.prepare(`INSERT INTO actor_issues VALUES ('w1','I208',?)`).run(now);
    } finally {
      db.close();
    }

    const env = cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_ACTOR_ID: 'agent1' });

    for (const flags of [[], ['--full']]) {
      const ps = await runCtxMain(['ps', ...flags], { env, cwd: repoDir });
      assert.equal(ps.exitCode, 0, ps.stderr);
      assert.match(ps.stdout, /^w1\t.*\trun=12m\tquiet=12m\b/m);
      assert.match(ps.stdout, /^w2\t.*\trun=2m\b/m);
      assert.doesNotMatch(ps.stdout, /^w2\t.*quiet=/m);
    }
    const jsonRes = await runCtxMain(['ps', '--pipeline', '--json'], { env, cwd: repoDir });
    assert.equal(jsonRes.exitCode, 0, jsonRes.stderr);
    const board = JSON.parse(jsonRes.stdout) as PipelineScoreboard;

    assert.equal(board.concurrency.directRunningWorkers, 2);
    assert.equal(board.concurrency.totalRunningWorkers, 3);
    assert.equal(board.concurrency.peakActive30m, 3);
    assert.equal(board.concurrency.running5mCount, 1);
    assert.equal(board.concurrency.longRunning10m.length, 1);
    assert.equal(board.concurrency.longRunning10m[0]!.actorId, 'w1');
    assert.deepEqual(board.readyIssues.map((r) => r.id), ['I201', 'I202']);
    assert.equal(board.degradedWorktreeProbes, 0);
    assert.equal(board.worktrees.length, 3);
    assert.equal(board.dirtyFileConflicts.length, 1);
    assert.equal(board.dirtyFileConflicts[0]!.path, 'src/shared.ts');
    assert.deepEqual(board.dirtyFileConflicts[0]!.actors.map((a) => a.actorId), ['w1', 'w2']);

    const textRes = await runCtxMain(['ps', '--pipeline'], { env, cwd: repoDir });
    assert.equal(textRes.exitCode, 0, textRes.stderr);
    assert.match(textRes.stdout, /direct_running=2/);
    assert.match(textRes.stdout, /peak_30m=3/);
    assert.match(textRes.stdout, /I201\tP1\tHigh priority ready todo/);
    assert.match(textRes.stdout, /\[CONFLICT\] src\/shared\.ts <- w1\(running,I100\), w2\(running,I101\)/);

    const limitedRes = await runCtxMain(['ps', '--pipeline', '--limit', '1', '--json'], { env, cwd: repoDir });
    assert.equal(limitedRes.exitCode, 0, limitedRes.stderr);
    assert.deepEqual((JSON.parse(limitedRes.stdout) as PipelineScoreboard).readyIssues.map((r) => r.id), ['I201']);

    const badCombo = await runCtxMain(['ps', '--pipeline', '--timers'], { env, cwd: repoDir });
    assert.notEqual(badCombo.exitCode, 0);
    assert.match(badCombo.stderr, /Cannot combine --pipeline/);
  });

  it('degrades safely on missing/corrupt/timed-out worktrees and never reports cross-repo path false conflicts', async () => {
    const tmpRoot = tmp.makeDir('leaf-i3760-degrade-');
    const repoA = makeTempGitRepo('leaf-i3760-repo-a-');
    const repoB = makeTempGitRepo('leaf-i3760-repo-b-');
    const wtA = path.join(tmpRoot, 'wt-a');
    const wtB = path.join(tmpRoot, 'wt-b');
    const missingWt = path.join(tmpRoot, 'wt-missing');
    const brokenWt = path.join(tmpRoot, 'wt-broken');
    const dataDir = path.join(tmpRoot, 'data');
    const dbPath = path.join(dataDir, 'state.db');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(brokenWt, { recursive: true });

    addWorktree(repoA, wtA, 'leaf/wa');
    addWorktree(repoB, wtB, 'leaf/wb');
    fs.writeFileSync(path.join(wtA, 'README.md'), '# modified A\n', 'utf8');
    fs.writeFileSync(path.join(wtB, 'README.md'), '# modified B\n', 'utf8');
    fs.writeFileSync(path.join(brokenWt, '.git'), 'gitdir: /nonexistent/invalid/gitdir\n', 'utf8');

    const directBrokenProbe = await probeWorktreeDirtyFiles(brokenWt, { timeoutMs: 500 });
    assert.equal(directBrokenProbe.probeStatus, 'degraded');
    assert.deepEqual(directBrokenProbe.dirtyFiles, []);

    const now = Date.now();
    const db = openKernelDb(dbPath);
    try {
      const insertActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, workspace_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertActor.run('agent1', 'root', 'Master', null, 'idle', repoA, JSON.stringify({ kind: 'dir', root: repoA }), now);
      insertActor.run('wa', 'worker', 'wa', 'agent1', 'running', wtA, JSON.stringify({ kind: 'worktree', id: 'wa', root: wtA, repo: repoA, branch: 'leaf/wa', writeScope: ['.'] }), now);
      insertActor.run('wb', 'worker', 'wb', 'agent1', 'running', wtB, JSON.stringify({ kind: 'worktree', id: 'wb', root: wtB, repo: repoB, branch: 'leaf/wb', writeScope: ['.'] }), now);
      insertActor.run('w-missing', 'worker', 'w-missing', 'agent1', 'running', missingWt, JSON.stringify({ kind: 'worktree', id: 'w-missing', root: missingWt, repo: repoA, branch: 'leaf/w-missing', writeScope: ['.'] }), now);
      insertActor.run('w-broken', 'worker', 'w-broken', 'agent1', 'running', brokenWt, JSON.stringify({ kind: 'worktree', id: 'w-broken', root: brokenWt, repo: repoA, branch: 'leaf/w-broken', writeScope: ['.'] }), now);
    } finally {
      db.close();
    }

    const ctxEnv = loadCtxEnv(cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_ACTOR_ID: 'agent1' }), repoA);

    const board = await buildPipelineScoreboard(ctxEnv, { gitTimeoutMs: 500 });
    assert.equal(board.dirtyFileConflicts.length, 0);
    assert.equal(board.degradedWorktreeProbes, 1);
    const byId = new Map(board.worktrees.map((w) => [w.actorId, w]));
    assert.equal(byId.get('wa')?.probeStatus, 'ok');
    assert.deepEqual(byId.get('wa')?.dirtyFiles, ['README.md']);
    assert.equal(byId.get('wb')?.probeStatus, 'ok');
    assert.deepEqual(byId.get('wb')?.dirtyFiles, ['README.md']);
    assert.equal(byId.get('w-missing')?.probeStatus, 'missing');
    assert.equal(byId.get('w-broken')?.probeStatus, 'degraded');

    const formatted = formatPipelineScoreboardText(board);
    assert.match(formatted, /1 degraded/);
    assert.match(formatted, /w-broken\trunning\tbranch=leaf\/w-broken\tdirty=unknown\(/);

    const timeoutBoard = await buildPipelineScoreboard(ctxEnv, {
      probeWorktreeDirtyFiles: async () => { throw new Error('simulated timeout'); },
    });
    assert.equal(timeoutBoard.degradedWorktreeProbes, 4);
    assert.equal(timeoutBoard.dirtyFileConflicts.length, 0);
  });

  // ── Held worker visibility & resume missing work_dir guard ──

  it('surfaces recent, faulted, pending-inbox, and missing-work_dir held workers directly in default ctx ps with duration and reason', async () => {
    const dir = tmp.makeDir('leaf-i3796-ps-');
    const validDir = path.join(dir, 'valid-wt');
    const missingDir = path.join(dir, 'deleted-wt');
    fs.mkdirSync(validDir, { recursive: true });

    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const now = Date.now();
    const hourMs = 3_600_000;
    const db = openKernelDb(dbPath);
    const ins = db.raw.prepare(`
      INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, status_line, model, work_dir, budget_cents, spent_cents, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'mock/m1', ?, -1, 0, ?)
    `);
    ins.run('agent1', 'root', 'Master', null, null, 'idle', null, null, dir, now - 10_000);
    ins.run('w-held-zombie', 'worker', 'w-held-zombie', 'agent1', null, 'held', null, null, missingDir, now - 178 * hourMs);
    db.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
         VALUES ('w-held-zombie', 'agent1', 'message', '{"body":"ping1"}', ?, NULL, ?),
                ('w-held-zombie', 'agent1', 'message', '{"body":"ping2"}', ?, NULL, ?)`,
      )
      .run(now - 177 * hourMs, now - 177 * hourMs, now - 176 * hourMs, now - 176 * hourMs);
    ins.run('w-held-cb', 'worker', 'w-held-cb', 'agent1', null, 'held', 'circuit_breaker', '[circuit_open] provider outage', validDir, now - 45 * 60_000);
    ins.run('w-held-user-recent', 'worker', 'w-held-user-recent', 'agent1', null, 'held', 'user', null, validDir, now - 2 * hourMs);
    ins.run('w-held-user-old', 'worker', 'w-held-user-old', 'agent1', null, 'held', 'user', null, validDir, now - 48 * hourMs);
    db.close();

    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: path.join(dir, 'kernel.sock'),
      LEAF_ACTOR_ID: 'agent1',
    });

    const def = await runCtxMain(['ps'], { env, cwd: dir });
    assert.equal(def.exitCode, 0, def.stderr);
    assert.match(def.stdout, /^w-held-zombie\tworker\theld\tparent=agent1\theld=7d10h\treason=unknown\tinbox=2\twork_dir=missing$/m);
    assert.match(def.stdout, /^w-held-cb\tworker\theld\tparent=agent1\theld=45m\treason=circuit_breaker\tnote=\[circuit_open\] provider outage$/m);
    assert.match(def.stdout, /^w-held-user-recent\tworker\theld\tparent=agent1\theld=2h\treason=user$/m);
    assert.doesNotMatch(def.stdout, /\bw-held-user-old\b/);
    assert.match(def.stdout, /\(\+1 held — pass --all or --status held to list\)/);

    const grepCb = await runCtxMain(['ps', '--grep', 'circuit_breaker'], { env, cwd: dir });
    assert.equal(grepCb.exitCode, 0, grepCb.stderr);
    assert.match(grepCb.stdout, /\bw-held-cb\b/);
    assert.doesNotMatch(grepCb.stdout, /\bw-held-zombie\b/);

    const jsonRes = await runCtxMain(['ps', '--json'], { env, cwd: dir });
    assert.equal(jsonRes.exitCode, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout) as { actors: Array<Record<string, unknown>> };
    const zombie = parsed.actors.find((a) => a.id === 'w-held-zombie')!;
    assert.equal(zombie.hold_reason, null);
    assert.equal(zombie.pending_inbox_count, 2);
    assert.equal(zombie.work_dir_missing, true);
    assert.ok(typeof zombie.held_for_ms === 'number' && zombie.held_for_ms >= 177 * hourMs);

    const cb = parsed.actors.find((a) => a.id === 'w-held-cb')!;
    assert.equal(cb.hold_reason, 'circuit_breaker');
    assert.equal(cb.work_dir_missing, false);
  });

  it('rejects ctx actor resume via CLI with actionable error when actor work_dir has been deleted', async () => {
    const dir = tmp.makeDir('leaf-i3796-cli-resume-');
    const missingDir = path.join(dir, 'deleted-wt');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, hold_reason, work_dir, updated_at)
         VALUES ('agent1', 'root', 'Master', NULL, 'idle', NULL, ?, ?),
                ('w-dead-dir', 'worker', 'w-dead-dir', 'agent1', 'held', 'circuit_breaker', ?, ?)`,
      )
      .run(dir, now, missingDir, now - 10_000);

    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_ACTOR_ID: 'agent1',
    });
    const kernel = new KernelServer(db, { socketPath, idleSweepIntervalMs: 0, env });

    try {
      await kernel.start();
      const res = await runCtxMain(['actor', 'resume', 'w-dead-dir'], { env, cwd: dir });
      assert.equal(res.exitCode, 1);
      assert.match(res.stderr, /work_dir.*does not exist/i);
      assert.match(res.stderr, /ctx actor kill w-dead-dir/);
      assert.equal((db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-dead-dir'`).get() as { status: string }).status, 'held');
    } finally {
      await kernel.close();
      db.close();
    }
  });

  it('paginates ctx ps --all at 100 actors by default and supports --page N / --limit in text and JSON modes', async () => {
    const dir = tmp.makeDir('leaf-ps-all-page-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const now = Date.now();
    try {
      db.inTransaction(() => {
        const ins = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        ins.run('agent1', 'root', 'Master', null, 'idle', dir, now);
        for (let i = 1; i <= 130; i += 1) {
          ins.run(`w-${String(i).padStart(3, '0')}`, 'worker', `worker-${i}`, 'agent1', 'exited', dir, now - i * 1000);
        }
      });
    } finally {
      db.close();
    }

    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: path.join(dir, 'missing.sock'),
      LEAF_ACTOR_ID: 'agent1',
    });

    const page1Text = await runCtxMain(['ps', '--all'], { env, cwd: dir });
    assert.equal(page1Text.exitCode, 0, page1Text.stderr);
    assert.match(page1Text.stdout, /showing 1-100 of 131 actors — pass --page 2/);

    const page1Json = await runCtxMain(['ps', '--all', '--json'], { env, cwd: dir });
    assert.equal(page1Json.exitCode, 0, page1Json.stderr);
    const p1 = JSON.parse(page1Json.stdout) as {
      actors: Array<{ id: string }>;
      total: number;
      hasMore: boolean;
      page: number;
      limit: number;
    };
    assert.equal(p1.actors.length, 100);
    assert.equal(p1.total, 131);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.page, 1);
    assert.equal(p1.limit, 100);

    const page2Json = await runCtxMain(['ps', '--all', '--page', '2', '--json'], { env, cwd: dir });
    assert.equal(page2Json.exitCode, 0, page2Json.stderr);
    const p2 = JSON.parse(page2Json.stdout) as typeof p1;
    assert.equal(p2.actors.length, 31);
    assert.equal(p2.total, 131);
    assert.equal(p2.hasMore, false);
    assert.equal(p2.page, 2);
    assert.equal(p2.limit, 100);

    const customLimit = await runCtxMain(['ps', '--all', '--limit', '20', '--page', '2', '--json'], { env, cwd: dir });
    assert.equal(customLimit.exitCode, 0, customLimit.stderr);
    const pc = JSON.parse(customLimit.stdout) as typeof p1;
    assert.equal(pc.actors.length, 20);
    assert.equal(pc.hasMore, true);
    assert.equal(pc.page, 2);
    assert.equal(pc.limit, 20);
  });
});
