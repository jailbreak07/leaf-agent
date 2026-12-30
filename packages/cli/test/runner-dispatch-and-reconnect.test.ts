import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createRecordingKernel } from '../../runner/test/helpers/contracts.ts';
import { fileURLToPath } from 'node:url';
import { KernelClient, KernelServer, openKernelDb, startKernel } from '../../kernel/src/index.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { runTurnLoop } from '../../runner/src/runner-loop.ts';
import {
  BoundaryClient,
  ReadOnlyLocalStore,
  estimateCostCents,
  estimateCostDetail,
  estimateExactCostCents,
  type AgyCliProcessExecutor,
  type TurnSummary,
} from '../../runner/src/index.ts';
import { buildPiStreamResponse } from '../../runner/src/pi-core/provider-adapter.ts';
import {
  budgetBlock,
  budgetDay,
  nextBudgetResetAt,
  workspaceBudgetBlockDetail,
} from '../../store/src/index.ts';
import { computeIdlePollBackoffMs, startRunnerLoop } from '../src/runner-daemon.ts';
import {
  reconcileWorkspaceBudgetWaits,
  settleRunnerTurnSummary,
  type RunnerTurnState,
  type WorkspaceBudgetWaitEntry,
} from '../src/runner-turn-outcome.ts';
import { waitFor } from './helpers/async.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RUNNER_ENTRY = path.join(REPO_ROOT, 'packages/cli/src/runner-daemon.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));


function spawnRunner(opts: {
  runnerId: string;
  poolSize?: number;
  dbPath: string;
  tracesDir: string;
  socketPath: string;
}): ChildProcess {
  return spawn(process.execPath, [RUNNER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: path.dirname(opts.dbPath),
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      LEAF_STATE_DB: opts.dbPath,
      LEAF_TRACES_DIR: opts.tracesDir,
      LEAF_KERNEL_SOCK: opts.socketPath,
      LEAF_RUNNER_ID: opts.runnerId,
      LEAF_RUNNER_POOL_SIZE: String(opts.poolSize ?? 1),
      LEAF_RUNNER_AUTO_DISPATCH: '1',
      LEAF_RUNNER_POLL_MS: '50',
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_MODE: 'local',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function stopRunner(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise<void>((resolve) => child.once('exit', () => resolve())),
    sleep(3000).then(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }),
  ]);
}

it('keeps consecutive root turns on one daemon and fails over when it stops', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-affinity-'));
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const socketPath = path.join(dir, 'kernel.sock');
  const cleanEnv = cleanCtxTestEnv({ HOME: dir });
  const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, idleSweepIntervalMs: 0 }, cleanEnv);
  const client = new KernelClient(socketPath, { env: cleanEnv });
  const runners = new Map<string, ChildProcess>();
  const ready = new Set<string>();
  const turns: string[] = [];
  try {
    await client.connect();
    await client.request({
      op: 'actor.upsert',
      actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test', budgetCents: 1000 },
    });
    for (const runnerId of ['runner-1', 'runner-3', 'runner-2']) {
      const child = spawnRunner({ runnerId, poolSize: 3, dbPath, tracesDir, socketPath });
      runners.set(runnerId, child);
      child.stderr?.resume();
      let buffer = '';
      child.stdout?.setEncoding('utf8').on('data', (data) => {
        const lines = (buffer + data).split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          if (line.includes('"runner.ready"')) ready.add(runnerId);
          if (line.includes('"runner.turn"') && line.includes('"actorId":"agent1"')) turns.push(runnerId);
        }
      });
    }
    await waitFor(() => ready.size === 3, 10000, 'three runners ready');
    for (let i = 0; i < 4; i++) {
      if (i === 3) await stopRunner(runners.get('runner-2')!);
      // Use a worker wake (`senderId: 'worker-1'`) rather than Owner chat so's
      // 1-shot Owner zero-delivery `delivery_hint` does not inject an extra turn per mock reply.
      const { inboxSeq } = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'worker-1', kind: 'message', payload: { text: String(i) } },
      });
      await waitFor(() => turns.length > i, 4000, 'root turn settled');
      assert.ok(kernel.db.raw.prepare('SELECT 1 FROM inbox WHERE seq = ? AND drained_at IS NOT NULL').get(inboxSeq));
    }
    assert.deepEqual(turns, ['runner-2', 'runner-2', 'runner-2', 'runner-3']);
  } finally {
    await Promise.all([...runners.values()].map(stopRunner));
    await client.close();
    await kernel.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P0 runner dispatch stability: anti-HOL starvation, kernel-restart reconnect, and restart-safe sessionId', () => {
  it('claims actor-B <2s while actor-A holds head-of-line busy lock, auto-reconnects across kernel restart, and never collides boundary_batches across runner restarts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-p0-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');

    const cleanEnv = cleanCtxTestEnv({ HOME: dir });
    let kernel = await startKernel(
      {
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        idleSweepIntervalMs: 0,
        groupCommitMs: 2,
      },
      cleanEnv,
    );
    let client = new KernelClient(socketPath, { env: cleanEnv });
    await client.connect();

    const runnerLogs: string[] = [];
    const attachLogs = (label: string, r: ChildProcess) => {
      r.stdout?.on('data', (d: Buffer) => runnerLogs.push(`${label}:out:${d.toString('utf8').trim()}`));
      r.stderr?.on('data', (d: Buffer) => runnerLogs.push(`${label}:err:${d.toString('utf8').trim()}`));
    };

    const runner1 = spawnRunner({ runnerId: 'test-runner-1', dbPath, tracesDir, socketPath });
    const runner2 = spawnRunner({ runnerId: 'test-runner-2', dbPath, tracesDir, socketPath });
    attachLogs('r1', runner1);
    attachLogs('r2', runner2);
    let restartedRunner: ChildProcess | null = null;

    try {
      await waitFor(
        () => runnerLogs.filter((l) => l.includes('"runner.ready"')).length >= 2,
        8000,
        '2 runners ready',
      );

      for (const actor of [
        { id: 'actor-busy', kind: 'worker' as const, name: 'BusyActor' },
        { id: 'actor-fast', kind: 'root' as const, name: 'MasterActor' },
        { id: 'actor-reconnect', kind: 'worker' as const, name: 'ReconnectActor' },
        { id: 'actor-restart-idem', kind: 'worker' as const, name: 'RestartIdemActor' },
      ]) {
        await client.request({
          op: 'actor.upsert',
          actor: { ...actor, status: 'idle', model: 'mock/test', budgetCents: 1000 },
        });
      }

      // 1. Anti-HOL starvation: actor-busy holds kernel lock with lowest undrained seq AND SQLite status='idle'
      const acq = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'actor-busy',
        turnId: 'turn-hold-busy',
      });
      assert.equal(acq.ok, true);
      kernel.db.raw.prepare(`UPDATE actors SET status = 'idle' WHERE id = 'actor-busy'`).run();
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'actor-busy', senderId: 'user', kind: 'message', payload: { text: 'head busy' } },
      });
      await sleep(120);

      const fastPost = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'actor-fast', senderId: 'user', kind: 'message', payload: { text: 'must not starve' } },
      });
      const holMs = await waitFor(() => {
        const row = kernel.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(fastPost.inboxSeq) as { drained_at: number | null } | undefined;
        return row?.drained_at !== null && row?.drained_at !== undefined;
      }, 2000, 'actor-fast drained < 2s while actor-busy holds head lock');
      assert.ok(holMs < 2000, `Expected actor-fast dispatch < 2000ms, got ${holMs}ms`);

      await client.request({
        op: 'turn.release',
        actorId: 'actor-busy',
        turnId: 'turn-hold-busy',
        leaseEpoch: acq.leaseEpoch,
      });
      // Drain actor-busy so subsequent checks are clean
      await waitFor(() => {
        const row = kernel.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'actor-busy' AND drained_at IS NULL`).get() as { c: number };
        return row.c === 0;
      }, 3000, 'actor-busy drained after release');

      // 2. Kernel restart auto-reconnect: stop & restart leaf-kernel while runners remain alive
      await client.close();
      await kernel.stop();
      await sleep(150);
      kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, idleSweepIntervalMs: 0, groupCommitMs: 2 }, cleanEnv);
      client = new KernelClient(socketPath, { env: cleanEnv });
      await client.connect();

      const postRestart = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'actor-reconnect', senderId: 'user', kind: 'message', payload: { text: 'after kernel restart' } },
      });
      await waitFor(() => {
        const row = kernel.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(postRestart.inboxSeq) as { drained_at: number | null } | undefined;
        return row?.drained_at !== null && row?.drained_at !== undefined;
      }, 5000, 'actor-reconnect drained after kernel restart');

      // 3. Fault B regression: restarting a runner with the SAME LEAF_RUNNER_ID must NOT collide with old boundary_batches!
      await Promise.all([stopRunner(runner1), stopRunner(runner2)]);
      // Pre-seed legacy colliding keys (batch:test-runner-1:s1:1 / s2:1) as in production crash/restart!
      kernel.db.raw
        .prepare(`INSERT OR REPLACE INTO boundary_batches (idempotency_key, actor_id, response_json, committed_at) VALUES (?, ?, ?, ?)`)
        .run('batch:test-runner-1:s1:1', 'actor-restart-idem', JSON.stringify({ seq: 1, committedAt: 1, spentCents: 0, drained: 0 }), 1);
      const msg1 = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'actor-restart-idem', senderId: 'user', kind: 'message', payload: { text: 'post-runner-restart-1' } },
      });
      restartedRunner = spawnRunner({ runnerId: 'test-runner-1', dbPath, tracesDir, socketPath });
      attachLogs('r1-restarted', restartedRunner);
      await waitFor(() => {
        const row = kernel.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(msg1.inboxSeq) as { drained_at: number | null } | undefined;
        return row?.drained_at !== null && row?.drained_at !== undefined;
      }, 5000, 'restarted runner with same LEAF_RUNNER_ID must commit and drain inbox without boundary_batches collision');

      const assistantCount = Number(
        (kernel.db.raw.prepare(`SELECT COUNT(*) AS c FROM messages_meta WHERE actor_id = 'actor-restart-idem' AND role = 'assistant'`).get() as { c: number }).c,
      );
      assert.ok(assistantCount >= 1, 'restarted runner must persist fresh messages_meta (not false idempotency hit)');
    } catch (err) {
      process.stderr.write(`Runner logs on failure:\n${runnerLogs.slice(-30).join('\n')}\n`);
      throw err;
    } finally {
      await Promise.all([
        stopRunner(runner1),
        stopRunner(runner2),
        ...(restartedRunner ? [stopRunner(restartedRunner)] : []),
      ]);
      await client.close().catch(() => {});
      await kernel.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('resumes pending API work after raising or clearing the workspace cap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-budget-'));
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const socketPath = path.join(dir, 'kernel.sock');
  const settings = path.join(dir, 'settings.json');
  const cleanEnv = cleanCtxTestEnv({ HOME: dir });
  const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, idleSweepIntervalMs: 0 }, cleanEnv);
  const client = new KernelClient(socketPath, { env: cleanEnv });
  await client.connect();
  const runner = spawnRunner({ runnerId: 'budget', dbPath, tracesDir, socketPath });
  let logs = '';
  runner.stdout?.on('data', chunk => { logs += chunk; });
  runner.stderr?.on('data', chunk => { logs += chunk; });
  try {
    await client.request({ op: 'actor.upsert',
      actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test', budgetCents: 1000 } });
    kernel.db.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at)
      VALUES ('charge', 'root', 'assistant', 'assistant', 10, ?)`).run(Date.now());
    for (const limit of [100, null]) {
      logs = '';
      fs.writeFileSync(settings, JSON.stringify({ dailyBudgetCents: 10 }));
      const { inboxSeq } = await client.request<{ inboxSeq: number }>({ op: 'inbox.post',
        message: { targetActorId: 'root', senderId: 'user', kind: 'message', payload: { text: 'resume' } } });
      const drained = () => kernel.db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(inboxSeq)?.drained_at != null;
      await waitFor(() => logs.includes('每日 API 预算上限'), 5000, 'budget pause');
      assert.equal(drained(), false);
      fs.writeFileSync(settings, JSON.stringify({ dailyBudgetCents: limit }));
      await waitFor(drained, 5000, 'budget recovery');
    }
  } catch (err) {
    throw new Error(logs, { cause: err });
  } finally {
    await stopRunner(runner);
    await client.close();
    await kernel.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Workspace budget exhaustion avoids 1 Hz turn-lock spin and recovers cleanly', () => {
  const makeTempDir = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  it('blocks over-budget turns BEFORE acquireTurn with zero turn_attempts or running/idle sync churn', async (t) => {
    const tmp = makeTempDir('r58-1-preacquire-');
    const dbPath = path.join(tmp, 'state.db');
    const socketPath = path.join(tmp, 'k.sock');
    const settingsPath = path.join(tmp, 'settings.json');
    const tracesDir = path.join(tmp, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ dailyBudgetCents: 10, monthlyBudgetCents: 100 }), 'utf8');

    const cleanEnv = cleanCtxTestEnv({ HOME: tmp });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0, env: cleanEnv, authToken: null });
    await server.start();
    const client = new BoundaryClient(socketPath, { env: cleanEnv, authToken: null });
    await client.connect();
    t.after(async () => {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await client.upsertActor({
      id: 'root',
      kind: 'root',
      name: 'Master',
      model: 'api:openai/gpt-5',
      budgetCents: 10_000,
      workDir: tmp,
    });
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
         VALUES ('seed-budget-cap', 'root', 10000000, 10, 0, ?, '{"billingMode":"billed","model":"gpt-5"}')`,
      )
      .run(now);
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: 'hello over budget' },
      },
    });

    const syncBefore = Number(
      (db.raw.prepare('SELECT COUNT(*) AS cnt FROM sync_actions').get() as { cnt: number }).cnt,
    );
    const attemptsBefore = Number(
      (db.raw.prepare('SELECT COUNT(*) AS cnt FROM turn_attempts').get() as { cnt: number }).cnt,
    );
    let providerCalls = 0;

    const summary = await runFixtureTurn({
      dbPath,
      tracesDir,
      socketPath,
      settingsPath,
      actorId: 'root',
      sessionId: 'r58-1-s1',
      runtimeMode: 'api',
      env: { HOME: tmp, LEAF_HOME: tmp },
      provider: {
        kind: 'openai',
        async generate() {
          providerCalls += 1;
          throw new Error('should never invoke provider when over budget');
        },
      },
    });

    assert.equal(summary.status, 'blocked');
    assert.equal(summary.workspaceBudgetBlocked, true);
    assert.match(summary.reason ?? '', /每日/);
    assert.equal(providerCalls, 0);
    assert.equal(summary.ipcSent['turn.acquire'] ?? 0, 0, 'must not acquire turn lock when already over budget');
    assert.equal(summary.ipcSent['turn.release'] ?? 0, 0, 'must not release unacquired turn lock');

    const syncAfter = Number(
      (db.raw.prepare('SELECT COUNT(*) AS cnt FROM sync_actions').get() as { cnt: number }).cnt,
    );
    const attemptsAfter = Number(
      (db.raw.prepare('SELECT COUNT(*) AS cnt FROM turn_attempts').get() as { cnt: number }).cnt,
    );
    assert.equal(attemptsAfter, attemptsBefore, 'must write zero turn_attempts rows');
    assert.equal(syncAfter, syncBefore, 'must write zero sync_actions (no running/idle Console flicker)');
  });

  it('preserves free local provider billing through daemon dispatch and the API step gate', async t => {
    const dir = makeTempDir('leaf-local-budget-');
    const dbPath = path.join(dir, 'state.db');
    const socketPath = path.join(dir, 'k.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
      monthlyBudgetCents: 10, providerBaseUrl: 'http://localhost:11434/v1',
    }));
    const cleanEnv = cleanCtxTestEnv({ HOME: dir });
    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, idleSweepIntervalMs: 0 }, cleanEnv);
    const client = new BoundaryClient(socketPath, { env: cleanEnv, authToken: null });
    await client.connect();
    await client.upsertActor({ id: 'root', kind: 'root', name: 'Root', model: 'llama3.2', workDir: dir, budgetCents: 1000 });
    kernel.db.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at)
      VALUES ('paid','root','assistant','assistant',10,?)`).run(Date.now());
    let calls = 0;
    const runner = await startRunnerLoop({
      runTurn: runFixtureTurn,
      dbPath, tracesDir, socketPath, runnerId: 'free-local', mode: 'local', autoDispatch: true,
      env: { HOME: dir, LEAF_DATA_DIR: dir }, emitLogs: false,
      provider: {
        kind: 'custom', localFree: true,
        async generate() {
          calls++;
          return { text: 'local reply', toolCalls: [], stopReason: 'stop',
            usage: { inputTokens: 20, outputTokens: 5, costCents: 0, billingMode: 'local_free' } };
        },
      },
    });
    t.after(async () => {
      await runner.stop('test_done');
      await client.close();
      await kernel.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { inboxSeq } = await client.request<{ inboxSeq: number }>({ op: 'inbox.post',
      message: { targetActorId: 'root', senderId: 'user', kind: 'message', payload: { text: 'hello' } } });
    await waitFor(() => kernel.db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(inboxSeq)?.drained_at != null,
      5000, 'free local turn completion');
    assert.equal(calls, 1);
  });

  it('parks actor until UTC+8 reset, posts one deduped Chinese alert (with issue refId), and auto-recovers on quota update or day rollover', async (t) => {
    const tmp = makeTempDir('r58-1-settle-');
    const dbPath = path.join(tmp, 'state.db');
    const socketPath = path.join(tmp, 'k.sock');
    const settingsPath = path.join(tmp, 'settings.json');
    const tracesDir = path.join(tmp, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ dailyBudgetCents: 10, monthlyBudgetCents: 500 }), 'utf8');

    const cleanEnv = cleanCtxTestEnv({ HOME: tmp });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0, env: cleanEnv, authToken: null });
    await server.start();
    const client = new BoundaryClient(socketPath, { env: cleanEnv, authToken: null });
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    t.after(async () => {
      store.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await client.upsertActor({
      id: 'worker-budget-1',
      kind: 'worker',
      name: 'BudgetWorker',
      parentId: 'root',
      issueId: 'I4349',
      model: 'api:openai/gpt-5',
      budgetCents: 10_000,
      workDir: tmp,
    });
    const fixedNow = Date.UTC(2026, 11, 20, 12, 0, 0);
    const expectedDailyReset = nextBudgetResetAt('daily', fixedNow);
    db.raw
      .prepare(
        `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
         VALUES ('seed-daily-cap', 'worker-budget-1', 10000000, 10, 0, ?, '{"billingMode":"billed","model":"gpt-5"}')`,
      )
      .run(fixedNow - 60_000);

    const state: RunnerTurnState = {
      actorCooldownUntil: new Map<string, number>(),
      actorFailures: new Map<string, number>(),
      actorErrorStatusVisible: new Set<string>(),
      actorFastFailoverHops: new Map<string, number>(),
      actorBudgetBlocked: new Map<string, WorkspaceBudgetWaitEntry>(),
    };
    const events: Array<Record<string, unknown>> = [];
    let wakeups = 0;

    const blockedSummary = {
      status: 'blocked' as const,
      actorId: 'worker-budget-1',
      sessionId: 's1',
      turnId: 't1',
      stepsCompleted: 0,
      drainedInboxSeqs: [],
      readTraceBodies: 0,
      sealedCalls: 0,
      storeStats: { reads: 0, traceBodyReads: 0 },
      ipcSent: {},
      committedSeq: 0,
      reason: '工作区已达到每日 API 预算上限，请在设置「额度与花费」提高或清除上限，或等待预算重置后重试。',
      workspaceBudgetBlocked: true as const,
    };

    const settleOpts = {
      summary: blockedSummary,
      actorId: 'worker-budget-1',
      actorName: 'BudgetWorker',
      actorKind: 'worker',
      parentId: 'root',
      client,
      store,
      runnerId: 'runner-test',
      pollMs: 50,
      busySkipCooldownMs: 1000,
      emit: (ev: Record<string, unknown>) => events.push(ev),
      signalWakeup: () => { wakeups += 1; },
      state,
      flags: {
        quarantinedDuringTurn: false,
        circuitBrokenDuringTurn: false,
        providerCircuitOpenDuringTurn: false,
      },
      settingsPath,
      dbPath,
      env: { HOME: tmp, LEAF_HOME: tmp },
      now: fixedNow,
    };

    await settleRunnerTurnSummary(settleOpts);
    const cooldownUntil = state.actorCooldownUntil.get('worker-budget-1') ?? 0;
    assert.equal(cooldownUntil, expectedDailyReset, 'cooldown must park until UTC+8 reset, not 1000ms');
    assert.ok(cooldownUntil - fixedNow >= 3_600_000, 'must avoid 1 Hz spin');

    const actorAfter = store.actors.get('worker-budget-1');
    assert.match(actorAfter?.statusLine ?? '', /^\[budget_exceeded\]/);

    const alertsAfterFirst = db.raw
      .prepare(`SELECT target_actor_id, sender_id, kind, ref_id, payload FROM inbox WHERE kind = 'alert'`)
      .all() as Array<{ target_actor_id: string; sender_id: string; kind: string; ref_id: string | null; payload: string }>;
    assert.equal(alertsAfterFirst.length, 1);
    assert.equal(alertsAfterFirst[0].target_actor_id, 'user');
    assert.equal(alertsAfterFirst[0].ref_id, 'I4349');
    const alertPayload = JSON.parse(alertsAfterFirst[0].payload) as { text: string; issueId?: string };
    assert.equal(alertPayload.issueId, 'I4349');
    assert.match(alertPayload.text, /工作区预算上限/);
    assert.match(alertPayload.text, /I4349/);

    await settleRunnerTurnSummary({ ...settleOpts, now: fixedNow + 5_000 });
    const alertsAfterSecond = db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE kind = 'alert'`)
      .get() as { cnt: number };
    assert.equal(alertsAfterSecond.cnt, 1, 'must deduplicate budget alerts within the same window');

    const stillBlocked = await reconcileWorkspaceBudgetWaits({
      state,
      store,
      client,
      runnerId: 'runner-test',
      settingsPath,
      dbPath,
      env: { HOME: tmp, LEAF_HOME: tmp },
      emit: (ev) => events.push(ev),
      signalWakeup: () => { wakeups += 1; },
      now: fixedNow + 10_000,
    });
    assert.deepEqual(stillBlocked, []);
    assert.equal(wakeups, 0);

    const unblockedByReset = await reconcileWorkspaceBudgetWaits({
      state,
      store,
      client,
      runnerId: 'runner-test',
      settingsPath,
      dbPath,
      env: { HOME: tmp, LEAF_HOME: tmp },
      emit: (ev) => events.push(ev),
      signalWakeup: () => { wakeups += 1; },
      now: expectedDailyReset + 1_000,
    });
    assert.deepEqual(unblockedByReset, ['worker-budget-1']);
    assert.equal(state.actorCooldownUntil.has('worker-budget-1'), false);
    assert.equal(state.actorBudgetBlocked?.size, 0);
    assert.equal(wakeups, 1);
    assert.equal(store.actors.get('worker-budget-1')?.statusLine ?? null, null);

    await settleRunnerTurnSummary(settleOpts);
    assert.equal(state.actorBudgetBlocked?.size, 1);
    fs.writeFileSync(settingsPath, JSON.stringify({ dailyBudgetCents: 100, monthlyBudgetCents: 500 }), 'utf8');
    const unblockedByQuota = await reconcileWorkspaceBudgetWaits({
      state,
      store,
      client,
      runnerId: 'runner-test',
      settingsPath,
      dbPath,
      env: { HOME: tmp, LEAF_HOME: tmp },
      emit: (ev) => events.push(ev),
      signalWakeup: () => { wakeups += 1; },
      now: fixedNow + 20_000,
    });
    assert.deepEqual(unblockedByQuota, ['worker-budget-1']);
    assert.equal(wakeups, 2);
    assert.equal(state.actorCooldownUntil.has('worker-budget-1'), false);
    assert.equal(store.actors.get('worker-budget-1')?.statusLine ?? null, null);
  });

  it('workspaceBudgetBlockDetail uses monthly reset when monthly cap is exceeded', () => {
    const tmp = makeTempDir('r58-1-monthly-');
    const dbPath = path.join(tmp, 'state.db');
    const db = openKernelDb(dbPath);
    try {
      const now = Date.UTC(2026, 11, 20, 12, 0, 0);
      db.raw
        .prepare(
          `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
           VALUES ('m1', 'root', 20000000, 20, 0, ?, '{"billingMode":"billed"}')`,
        )
        .run(budgetDay(now) - 86_400_000);
      const detail = workspaceBudgetBlockDetail(db.raw, { dailyBudgetCents: 10, monthlyBudgetCents: 15 }, 'billed', now);
      assert.ok(detail);
      assert.equal(detail.period, 'monthly');
      assert.equal(detail.resetAt, nextBudgetResetAt('monthly', now));
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Chinese/third-party model pricing table & unknown custom model separation', () => {
  it('prices common Chinese and compatible models using realistic reference rates instead of $2.50/$10.00 fallback', () => {
    const cases: Array<[string, number, number]> = [
      ['deepseek-chat', 27, 110],
      ['deepseek/deepseek-reasoner', 55, 219],
      ['qwen-plus', 40, 120],
      ['qwen-turbo', 5, 20],
      ['qwen-max', 160, 640],
      ['glm-4-flash', 10, 30],
      ['glm-4-plus', 60, 220],
      ['glm-4', 30, 100],
      ['minimax-m1', 30, 120],
      ['kimi-k2', 60, 250],
      ['doubao-pro-32k', 15, 60],
    ];
    for (const [model, inCents, outCents] of cases) {
      const detail = estimateCostDetail('custom', model, 1_000_000, 1_000_000, { env: {} });
      assert.equal(detail.pricingSource, 'known_table', `expected known_table for ${model}`);
      assert.equal(detail.pricingUnknown, false, `expected pricingUnknown=false for ${model}`);
      assert.equal(detail.exactCents, inCents + outCents, `unexpected reference rate for ${model}`);
      assert.ok(detail.exactCents < 1250, `${model} must not fall back to $2.50/$10.00 (1250 cents)`);
    }

    const overridden = estimateCostDetail('custom', 'deepseek-chat', 1_000_000, 1_000_000, {
      env: {
        LEAF_MODEL_PRICING_JSON: JSON.stringify({
          'deepseek-chat': { inputPerMillionCents: 10, outputPerMillionCents: 40 },
        }),
      },
    });
    assert.equal(overridden.pricingSource, 'custom_override');
    assert.equal(overridden.pricingUnknown, false);
    assert.equal(overridden.exactCents, 50);
  });

  it('marks unknown custom/compatible models as pricingUnknown with $0 instead of fabricating $2.50/$10.00', () => {
    const unknownCustom = estimateCostDetail('custom', 'acme/my-private-llm-7b', 1_000_000, 1_000_000, { env: {} });
    assert.equal(unknownCustom.pricingSource, 'unknown_custom');
    assert.equal(unknownCustom.pricingUnknown, true);
    assert.equal(unknownCustom.exactCents, 0);
    assert.equal(estimateExactCostCents('openai-compatible', 'openrouter/new-model-x', 1_000_000, 1_000_000, { env: {} }), 0);
    assert.equal(estimateCostCents('custom', 'acme/my-private-llm-7b', 1_000_000, 1_000_000, { env: {} }), 0);

    const unknownRelay = estimateCostDetail('openai', 'acme/custom-relay-model', 1_000_000, 1_000_000, {
      baseUrl: 'https://relay.example.com/v1',
      env: {},
    });
    assert.equal(unknownRelay.pricingSource, 'unknown_custom');
    assert.equal(unknownRelay.pricingUnknown, true);
    assert.equal(unknownRelay.exactCents, 0);

    const configuredUnknown = estimateCostDetail('custom', 'acme/my-private-llm-7b', 1_000_000, 1_000_000, {
      pricing: { 'acme/my-private-llm-7b': { inputPerMillionCents: 20, outputPerMillionCents: 80 } },
      env: {},
    });
    assert.equal(configuredUnknown.pricingSource, 'custom_override');
    assert.equal(configuredUnknown.pricingUnknown, false);
    assert.equal(configuredUnknown.exactCents, 100);
  });

  it('records unknown custom model usage with pricingUnknown=true in api_spend without falsely tripping workspace budget', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r58-4-e2e-'));
    const dbPath = path.join(tmp, 'state.db');
    const socketPath = path.join(tmp, 'k.sock');
    const settingsPath = path.join(tmp, 'settings.json');
    const tracesDir = path.join(tmp, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ dailyBudgetCents: 100, monthlyBudgetCents: 500 }), 'utf8');

    const cleanEnv = cleanCtxTestEnv({ HOME: tmp });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0, env: cleanEnv, authToken: null });
    await server.start();
    const client = new BoundaryClient(socketPath, { env: cleanEnv, authToken: null });
    await client.connect();
    t.after(async () => {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await client.upsertActor({
      id: 'root',
      kind: 'root',
      name: 'Master',
      model: 'api:custom/acme-unknown-7b',
      budgetCents: 10_000,
      workDir: tmp,
    });
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: 'test unknown model billing' },
      },
    });

    const summary = await runFixtureTurn({
      dbPath,
      tracesDir,
      socketPath,
      settingsPath,
      actorId: 'root',
      sessionId: 'r58-4-s1',
      runtimeMode: 'api',
      env: { HOME: tmp, LEAF_HOME: tmp },
      provider: {
        kind: 'custom',
        async generate(req) {
          return buildPiStreamResponse({
            kind: 'custom',
            reqModel: req.model,
            req,
            env: {},
            baseUrl: 'https://relay.example.com/v1',
            msg: {
              content: [{ type: 'text', text: 'ok' }],
              usage: { input: 1_000_000, output: 500_000 },
              stopReason: 'stop',
            },
            requestDispatchedAtMs: Date.now(),
            firstEventAtMs: Date.now(),
          });
        },
      },
    });

    assert.equal(summary.status, 'completed', summary.reason);
    const spendRow = db.raw
      .prepare('SELECT cost_microcents, cost_cents, meta FROM api_spend ORDER BY rowid DESC LIMIT 1')
      .get() as { cost_microcents: number; cost_cents: number; meta: string } | undefined;
    assert.ok(spendRow, 'api_spend row should still be recorded for token accounting');
    assert.equal(spendRow.cost_microcents, 0);
    assert.equal(spendRow.cost_cents, 0);
    const meta = JSON.parse(spendRow.meta) as { pricingUnknown?: boolean; inputTokens?: number; outputTokens?: number };
    assert.equal(meta.pricingUnknown, true);
    assert.equal(meta.inputTokens, 1_000_000);
    assert.equal(meta.outputTokens, 500_000);
    assert.equal(budgetBlock(db.raw, { dailyBudgetCents: 100, monthlyBudgetCents: 500 }, 'billed'), null);
  });
});

describe('multi-runner & gw-turn retry backoff TOCTOU regression', () => {
  it('blocks competing runner immediately after failed harness turn commit+release (before runner-turn-outcome) and avoids duplicate actor.quarantine RPC', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r61-toctou-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const workDir = path.join(tmp, 'work');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    const sockPath = path.join(tmp, 'kernel.sock');

    const cleanEnv = cleanCtxTestEnv({ HOME: tmp });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, env: cleanEnv, authToken: null });
    const runner1Client = new BoundaryClient(sockPath, { env: cleanEnv, authToken: null });
    const runner2Client = new KernelClient(sockPath, { env: cleanEnv, authToken: null });
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await server.start();
      await runner1Client.connect();
      await runner2Client.connect();

      await runner1Client.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-r61',
          kind: 'worker',
          name: 'del-sim-r61',
          status: 'idle',
          model: 'anthropic/claude-opus-4-6',
          workDir,
        },
      });
      await runner1Client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-sim-r61',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: 'run task' },
        },
      });

      let quarantineCalls = 0;
      const origQuarantine = server.scheduler.quarantineActor.bind(server.scheduler);
      server.scheduler.quarantineActor = ((actorId, opts) => {
        quarantineCalls += 1;
        return origQuarantine(actorId, opts);
      }) as typeof server.scheduler.quarantineActor;

      const failingAgyExecutor: AgyCliProcessExecutor = async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'simulated timeout_step0',
        timedOut: true,
        aborted: false,
      });

      const summary = await runTurnLoop({
        actorId: 'del-sim-r61',
        sessionId: 'sess-r61-1',
        dbPath,
        tracesDir,
        socketPath: sockPath,
        client: runner1Client,
        store,
        runtimeMode: 'agy-cli',
        agyCliExecutor: failingAgyExecutor,
        retryMaxAttempts: 3,
        retryBackoffMs: [5_000, 15_000, 45_000],
      });

      assert.equal(summary.status, 'failed');
      assert.equal(summary.retryAfterMs, 5_000);
      assert.equal(summary.quarantinedAtCommit, true);
      assert.equal(summary.quarantinedBackoffMs, 5_000);
      assert.equal(quarantineCalls, 1, 'boundary.commit must have atomically quarantined the actor once');

      const stealAttempt = (await runner2Client.request({
        op: 'turn.acquire',
        actorId: 'del-sim-r61',
        turnId: 'runner2-steal-turn',
      })) as { ok: boolean; reason?: string; retryAfterMs?: number };

      assert.equal(stealAttempt.ok, false, 'Runner 2 must NOT steal actor at 0ms after failed turn release');
      assert.equal(stealAttempt.reason, 'actor_quarantined');
      assert.ok(
        typeof stealAttempt.retryAfterMs === 'number' && stealAttempt.retryAfterMs > 1_000,
        `expected competing runner to observe >1000ms cooldown, got ${String(stealAttempt.retryAfterMs)}`,
      );

      const state: RunnerTurnState = {
        actorCooldownUntil: new Map(),
        actorFailures: new Map(),
        actorErrorStatusVisible: new Set(),
      };
      await settleRunnerTurnSummary({
        client: runner1Client,
        store,
        runnerId: 'runner-1',
        emit: () => {},
        actorId: 'del-sim-r61',
        summary,
        pollMs: 500,
        busySkipCooldownMs: 1_000,
        signalWakeup: () => {},
        state,
        flags: {
          quarantinedDuringTurn: false,
          circuitBrokenDuringTurn: false,
          providerCircuitOpenDuringTurn: false,
        },
      });

      assert.equal(
        quarantineCalls,
        1,
        'settleRunnerTurnSummary must not send a redundant actor.quarantine RPC when quarantinedAtCommit is set',
      );
      const localCooldown = state.actorCooldownUntil.get('del-sim-r61') ?? 0;
      assert.ok(localCooldown > Date.now() + 3_000, 'local runner actorCooldownUntil must still be updated');
    } finally {
      store.close();
      runner1Client.close();
      runner2Client.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('skips redundant actor.quarantine RPC for interrupted summary when quarantinedAtCommit already covers interruptBackoffMs', async t => {
    const { client, store, requests } = await createRecordingKernel(t, ['w-int-1']);
    const state: RunnerTurnState = {
      actorCooldownUntil: new Map(),
      actorFailures: new Map(),
      actorErrorStatusVisible: new Set(),
    };

    const summary: TurnSummary = {
      status: 'interrupted',
      reason: 'delegate_aborted',
      retryAfterMs: 5_000,
      quarantinedAtCommit: true,
      quarantinedBackoffMs: 5_000,
      actorId: 'w-int-1',
      sessionId: 'sess-int-1',
      turnId: 'turn-int-1',
      stepsCompleted: 0,
      drainedInboxSeqs: [],
      readTraceBodies: {},
      sealedCalls: 0,
      storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
      ipcSent: {},
      committedSeq: 1,
    };

    await settleRunnerTurnSummary({
      client,
      store,
      runnerId: 'runner-1',
      emit: () => {},
      actorId: 'w-int-1',
      summary,
      pollMs: 500,
      busySkipCooldownMs: 1_000,
      signalWakeup: () => {},
      state,
      flags: {
        quarantinedDuringTurn: false,
        circuitBrokenDuringTurn: false,
        providerCircuitOpenDuringTurn: false,
      },
    });

    assert.equal(
      requests.filter((r) => r.op === 'actor.quarantine').length,
      0,
      'interrupted summary with quarantinedAtCommit must skip redundant actor.quarantine RPC',
    );
    assert.ok((state.actorCooldownUntil.get('w-int-1') ?? 0) > Date.now() + 3_000);
  });
});

describe('runner-daemon progressive idle poll backoff and instant wakeup', () => {
  it('computes progressive idle backoff steps capped at maxBackoffMs', () => {
    assert.equal(computeIdlePollBackoffMs(50, 0, 1000), 50);
    assert.equal(computeIdlePollBackoffMs(50, 1, 1000), 100);
    assert.equal(computeIdlePollBackoffMs(50, 2, 1000), 250);
    assert.equal(computeIdlePollBackoffMs(50, 3, 1000), 500);
    assert.equal(computeIdlePollBackoffMs(50, 4, 1000), 1000);
    assert.equal(computeIdlePollBackoffMs(50, 10, 1000), 1000);
  });

  it('backs off polling dramatically while idle and wakes immediately when a new inbox message arrives', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r86-runner-idle-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
    };
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, env, authToken: null, logStream: { write: () => {} } });
    await server.start();
    const client = new KernelClient(sockPath, { env, authToken: null });
    await client.connect();
    await client.request({
      op: 'actor.upsert',
      actor: { id: 'idle-worker', kind: 'worker', name: 'idle-worker', status: 'idle' },
    });

    let pollCount = 0;
    let firstTurnStartedAt = 0;
    let postedSeq = 0;
    const runner = await startRunnerLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      runnerId: 'runner-idle-test',
      mode: 'local',
      pollMs: 20,
      idlePollMaxBackoffMs: 400,
      autoDispatch: true,
      env,
      emitLogs: false,
      findCandidateActors: (now, excluded, soonWakeupMs) => {
        pollCount += 1;
        const rows = db.raw
          .prepare(
            `SELECT DISTINCT target_actor_id FROM inbox
             WHERE drained_at IS NULL AND target_actor_id != 'user' AND deliver_at <= ?`,
          )
          .all(now) as Array<{ target_actor_id: string }>;
        void soonWakeupMs;
        return rows.map((r) => r.target_actor_id).filter((id) => !excluded.has(id));
      },
      runTurn: async (cfg) => {
        if (!firstTurnStartedAt) firstTurnStartedAt = Date.now();
        db.raw
          .prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = ? AND drained_at IS NULL`)
          .run(Date.now(), cfg.actorId);
        return {
          status: 'completed',
          actorId: cfg.actorId,
          sessionId: cfg.sessionId,
          turnId: cfg.turnId ?? 't1',
          stepsCompleted: 1,
          drainedInboxSeqs: postedSeq > 0 ? [postedSeq] : [],
          readTraceBodies: {},
          sealedCalls: 0,
          storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
          ipcSent: {},
          committedSeq: 0,
        };
      },
    });

    try {
      await new Promise((r) => setTimeout(r, 750));
      const idlePolls = pollCount;
      assert.ok(
        idlePolls <= 10,
        `expected idle backoff to keep pollCount <= 10 over 750ms (vs ~37 without backoff), got ${idlePolls}`,
      );

      const postedAt = Date.now();
      const postRes = await client.request<{ seq?: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'idle-worker',
          senderId: 'user',
          kind: 'user_message',
          readUrgency: 'now',
          payload: { text: 'wake up immediately' },
        },
      });
      postedSeq = Number(postRes?.seq ?? 0);

      const deadline = Date.now() + 1000;
      while (!firstTurnStartedAt && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(firstTurnStartedAt > 0, 'expected runner to start turn after inbox.post');
      const wakeLatencyMs = firstTurnStartedAt - postedAt;
      assert.ok(
        wakeLatencyMs < 200,
        `expected immediate hot-path wakeup (<200ms, well below 400ms idle backoff), took ${wakeLatencyMs}ms`,
      );
    } finally {
      await runner.stop('test_done');
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
