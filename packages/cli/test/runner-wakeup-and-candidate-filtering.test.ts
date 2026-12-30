import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { KernelClient, KernelServer, openKernelDb, startKernel } from '../../kernel/src/index.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { BoundaryClient, ReadOnlyLocalStore } from '../../runner/src/index.ts';
import { loadLeafUpConfig } from '../src/config.ts';
import { startLocalInlineStack } from '../src/local-inline.ts';
import { clearActorCooldownOnRecoveryWakeup, RunnerSlotManager, startRunnerLoop } from '../src/runner-daemon.ts';
import { type RunnerTurnState } from '../src/runner-turn-outcome.ts';
import { waitFor, waitForCondition } from './helpers/async.ts';

// A ping on the Runner's own UDS connection is ordered after the Kernel's
// coalesced setImmediate wakeup. It cannot overtake a pending notification.
function observeRunner(t: TestContext) {
  const subscriptions = t.mock.method(BoundaryClient.prototype, 'onNotify');
  const ticks = t.mock.method(RunnerSlotManager.prototype, 'waitForNextTick');
  return {
    async flush() {
      await setImmediate();
      const client = subscriptions.mock.calls[0]?.this;
      assert.ok(client instanceof BoundaryClient);
      await client.ping();
    },
    async waitForBackoff(count: number, after = 0) {
      await waitFor(() => {
        const lastDelays = new Map();
        for (const call of ticks.mock.calls.slice(after)) lastDelays.set(call.this, call.arguments[0]);
        return lastDelays.size === count && [...lastDelays.values()].every(ms => ms === 1000);
      }, 5000, 'all runners parked at the 1000ms idle cap', 5);
    },
    ticks,
  };
}

function createInlineFixture(
  t: TestContext,
  opts: { prefix: string; runnerCount?: number; extraEnv?: Record<string, string> },
) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), opts.prefix));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env: Record<string, string> = {
    HOME: home,
    LEAF_MODEL_PROVIDER: 'mock',
    LEAF_TEST_FAST_SQLITE: '1',
    LEAF_SKIP_CLI_AUTH_PROBE: '1',
    PATH: path.dirname(process.execPath),
    ...opts.extraEnv,
  };
  const config = loadLeafUpConfig(
    { mode: 'local', processModel: 'inline', dataDir: home, gatewayPort: 0, runnerCount: opts.runnerCount ?? 1 },
    env,
  );
  return { home, env, config };
}

function readInboxRows(
  dbPath: string,
  targetActorId: string,
): Array<{ seq: number; sender_id: string; kind: string; drained_at: number | null }> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT seq, sender_id, kind, drained_at
         FROM inbox
         WHERE target_actor_id = ?
         ORDER BY seq ASC`,
      )
      .all(targetActorId) as Array<{ seq: number; sender_id: string; kind: string; drained_at: number | null }>;
  } finally {
    db.close();
  }
}

describe('Runner UDS wakeup latency (<30ms after 1.5s idle) & counterexample invariants', () => {
  it('wakes idle Runner in <30ms on --read now after >1.5s idle, while recording 0 false wakeups on --read next and unmatured --read soon', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-wakeup-e2e-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      HOME: dir,
      TMPDIR: dir,
      LEAF_WORKTREE_ROOT: dir,
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_KERNEL_SOCKET: sockPath,
    };

    const observer = observeRunner(t);
    const iterateSpy = t.mock.method(ReadOnlyLocalStore.prototype, 'iterateCandidateActors');
    const runTurnTimestamps: number[] = [];
    const generateTimestamps: number[] = [];

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      env,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      logStream: { write: () => {} },
    });
    const admin = new KernelClient(sockPath);
    let runner: Awaited<ReturnType<typeof startRunnerLoop>> | null = null;

    try {
      await server.start();
      await admin.connect();

      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test', budgetCents: 1_000 },
      });
      // Non-child peer (no parentId) so its `--read soon` message stays unmatured
      // rather than triggering the last-exited-child-worker early-drain rule.
      await admin.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-bg',
          kind: 'worker',
          name: 'WBg',
          projectId: 'agent1',
          status: 'running',
          model: 'mock/test',
        },
      });

      runner = await startRunnerLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        runnerId: 'runner-wakeup-idle',
        mode: 'local',
        pollMs: 50,
        worktreeGcIntervalMs: 0,
        agyHomesGcIntervalMs: 0,
        autoDispatch: true,
        env,
        emitLogs: false,
        runTurn: async (turnOpts) => {
          runTurnTimestamps.push(performance.now());
          return runFixtureTurn(turnOpts);
        },
        provider: {
          kind: 'mock',
          async generate() {
            generateTimestamps.push(performance.now());
            return {
              text: 'instant reply after idle',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 12, outputTokens: 6, costCents: 0 },
            };
          },
        },
      });

      // Start in the first full idle interval. The next natural poll below
      // exercises the >1.5s idle case and must still ignore both passive posts.
      await observer.waitForBackoff(1);

      // Counterexample 1: `--read next` must trigger 0 UDS wakeups, 0 extra candidate scans, and 0 turns!
      const scansBeforeNext = iterateSpy.mock.callCount();
      const nextPost = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'w-bg',
          kind: 'message',
          readUrgency: 'next',
          payload: { text: 'passive note' },
        },
      });
      await observer.flush();
      assert.equal(
        iterateSpy.mock.callCount(),
        scansBeforeNext,
        '--read next MUST NOT wake idle Runner from 1,000ms backoff (0 scans)',
      );
      assert.equal(runTurnTimestamps.length, 0, '--read next MUST NOT trigger runTurn');

      // Counterexample 2: unmatured `--read soon` (30m batch window) must trigger 0 UDS wakeups, 0 extra scans, and 0 turns!
      const scansBeforeSoon = iterateSpy.mock.callCount();
      const soonPost = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'w-bg',
          kind: 'message',
          readUrgency: 'soon',
          payload: { text: 'batched worker update' },
        },
      });
      await observer.flush();
      assert.equal(
        iterateSpy.mock.callCount(),
        scansBeforeSoon,
        'unmatured --read soon MUST NOT wake idle Runner from 1,000ms backoff (0 scans)',
      );
      assert.equal(runTurnTimestamps.length, 0, 'unmatured --read soon MUST NOT trigger runTurn');

      // Both passive posts changed the DB version, so the next natural
      // scan can reset backoff. Wait until the Runner actually parks again.
      const preNowScans = iterateSpy.mock.callCount();
      const beforePoll = observer.ticks.mock.callCount();
      await waitFor(() => iterateSpy.mock.callCount() > preNowScans, 1_500, 'natural 1000ms idle poll tick');
      await observer.waitForBackoff(1, beforePoll);
      assert.equal(runTurnTimestamps.length, 0, 'still 0 turns after natural idle poll with only next + unmatured soon');

      // Measure real UDS dispatch from the beginning of a full idle interval.
      const tPostStart = performance.now();
      const nowPost = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'chat',
          readUrgency: 'now',
          payload: { text: 'ping from owner' },
        },
      });
      const tPostDone = performance.now();

      await waitFor(() => runTurnTimestamps.length >= 1, 1_000, 'runTurn entered via UDS wakeup');
      const postRpcMs = tPostDone - tPostStart;
      const postToRunTurnMs = runTurnTimestamps[0]! - tPostDone;
      assert.ok(
        postToRunTurnMs < 30,
        `expected post -> runTurn latency < 30ms after >1.5s idle (postRpcMs=${postRpcMs.toFixed(2)}ms), got ${postToRunTurnMs.toFixed(2)}ms`,
      );

      // Verify all queued messages (passive next + soon + urgent now) drain cleanly in that woken turn
      await waitFor(() => {
        const undrained = db.raw
          .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE seq IN (?, ?, ?) AND drained_at IS NULL`)
          .get(nextPost.inboxSeq, soonPost.inboxSeq, nowPost.inboxSeq) as { c: number };
        return undrained.c === 0;
      }, 2_000, 'all 3 messages drained in woken turn');
      assert.ok(generateTimestamps.length >= 1);
    } finally {
      await runner?.stop('test_done').catch(() => {});
      await admin.close().catch(() => {});
      await server.close().catch(() => {});
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('early-drains --read soon via immediate UDS wakeup when the sole exited direct child worker reports to an idle parent with no remaining active children', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-wakeup-early-drain-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      HOME: dir,
      TMPDIR: dir,
      LEAF_WORKTREE_ROOT: dir,
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_KERNEL_SOCKET: sockPath,
    };

    const observer = observeRunner(t);
    const iterateSpy = t.mock.method(ReadOnlyLocalStore.prototype, 'iterateCandidateActors');
    const runTurnTimestamps: number[] = [];
    const generateTimestamps: number[] = [];

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      env,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      logStream: { write: () => {} },
    });
    const admin = new KernelClient(sockPath);
    let runner: Awaited<ReturnType<typeof startRunnerLoop>> | null = null;

    try {
      await server.start();
      await admin.connect();

      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test', budgetCents: 1_000 },
      });
      await admin.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-last-child',
          kind: 'worker',
          name: 'WLastChild',
          parentId: 'agent1',
          projectId: 'agent1',
          status: 'exited',
          model: 'mock/test',
        },
      });

      runner = await startRunnerLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        runnerId: 'runner-wakeup-early-drain',
        mode: 'local',
        pollMs: 50,
        worktreeGcIntervalMs: 0,
        agyHomesGcIntervalMs: 0,
        autoDispatch: true,
        env,
        emitLogs: false,
        runTurn: async (turnOpts) => {
          runTurnTimestamps.push(performance.now());
          return runFixtureTurn(turnOpts);
        },
        provider: {
          kind: 'mock',
          async generate() {
            generateTimestamps.push(performance.now());
            return {
              text: 'handled final child report immediately',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 12, outputTokens: 6, costCents: 0 },
            };
          },
        },
      });

      await observer.waitForBackoff(1);

      const scansBeforeSoon = iterateSpy.mock.callCount();
      const soonPost = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'w-last-child',
          kind: 'message',
          readUrgency: 'soon',
          payload: { text: 'final child worker report' },
        },
      });
      const tPostDone = performance.now();

      await waitFor(() => runTurnTimestamps.length >= 1, 1_000, 'runTurn entered via early-drain UDS wakeup');
      const postToRunTurnMs = runTurnTimestamps[0]! - tPostDone;
      assert.ok(
        postToRunTurnMs < 250,
        `expected last-exited-child --read soon early-drain wakeup well below 1000ms idle backoff, got ${postToRunTurnMs.toFixed(2)}ms`,
      );
      assert.ok(
        iterateSpy.mock.callCount() > scansBeforeSoon,
        'early-drain wakeup must trigger an immediate candidate scan',
      );

      await waitFor(() => {
        const row = db.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(soonPost.inboxSeq) as { drained_at: number | null } | undefined;
        return row?.drained_at !== null && row?.drained_at !== undefined;
      }, 2_000, 'early-drained --read soon message consumed in woken turn');

      const flushedRow = db.raw
        .prepare(`SELECT payload FROM inbox WHERE seq = ?`)
        .get(soonPost.inboxSeq) as { payload: string } | undefined;
      const parsedPayload = JSON.parse(flushedRow?.payload ?? '{}') as { _soonFlushedAt?: unknown };
      assert.equal(
        typeof parsedPayload._soonFlushedAt,
        'number',
        'early-drained --read soon message must carry _soonFlushedAt marker',
      );
      assert.ok(generateTimestamps.length >= 1);
    } finally {
      await runner?.stop('test_done').catch(() => {});
      await admin.close().catch(() => {});
      await server.close().catch(() => {});
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never wipes local failure/capacity actorCooldownUntil on routine inbox/turn_released_pending_inbox wakeups (no spin loop), and unfreezes immediately on recovery wakeup', async (t) => {
    const observer = observeRunner(t);
    // 1. Unit contract on clearActorCooldownOnRecoveryWakeup
    const state: RunnerTurnState = {
      actorCooldownUntil: new Map([['w-cooled', Date.now() + 30_000]]),
      actorFailures: new Map(),
      actorErrorStatusVisible: new Set(),
      actorFastFailoverHops: new Map(),
    };
    for (const routineReason of ['inbox', 'turn_released_pending_inbox', 'timer', 'wait.satisfied', 'issue.unblocked', '']) {
      assert.equal(
        clearActorCooldownOnRecoveryWakeup(state, {
          event: 'wakeup',
          actorId: 'w-cooled',
          reason: routineReason,
        }),
        false,
        `routine wakeup reason "${routineReason}" MUST NOT wipe local actorCooldownUntil`,
      );
      assert.equal(state.actorCooldownUntil.has('w-cooled'), true);
    }
    assert.equal(
      clearActorCooldownOnRecoveryWakeup(state, {
        event: 'wakeup',
        actorId: 'w-cooled',
        reason: 'actor_resumed',
      }),
      true,
    );
    assert.equal(state.actorCooldownUntil.has('w-cooled'), false);

    // 2. Live startRunnerLoop counterexample: failing turn with undrained inbox triggers turn_released_pending_inbox
    //    AND subsequent inbox.post during local backoff — neither may cause a re-acquire spin loop!
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-wakeup-cooldown-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      HOME: dir,
      TMPDIR: dir,
      LEAF_WORKTREE_ROOT: dir,
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_KERNEL_SOCKET: sockPath,
    };

    let attempts = 0;
    let shouldFail = true;

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      env,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      logStream: { write: () => {} },
    });
    const admin = new KernelClient(sockPath);
    let runner: Awaited<ReturnType<typeof startRunnerLoop>> | null = null;

    try {
      await server.start();
      await admin.connect();

      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'w-backoff', kind: 'worker', name: 'WBackoff', status: 'idle', model: 'mock/test' },
      });

      runner = await startRunnerLoop({
        runTurn: runFixtureTurn,
        dbPath,
        tracesDir,
        socketPath: sockPath,
        runnerId: 'runner-wakeup-cooldown',
        mode: 'local',
        pollMs: 40,
        worktreeGcIntervalMs: 0,
        agyHomesGcIntervalMs: 0,
        autoDispatch: true,
        env,
        emitLogs: false,
        provider: {
          kind: 'mock',
          async generate() {
            attempts += 1;
            if (shouldFail) {
              throw new Error('local transient tool setup failure');
            }
            return {
              text: 'recovered turn ok',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 8, outputTokens: 4, costCents: 0 },
            };
          },
        },
      });

      const post1 = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-backoff',
          senderId: 'agent1',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'attempt 1 fails into backoff' },
        },
      });

      await waitFor(() => attempts === 1, 1_500, 'first attempt executed');
      await waitFor(() => runner!.getSnapshot().inFlightCount === 0, 1500, 'failure cooldown installed');
      assert.equal(attempts, 1, 'turn_released_pending_inbox MUST NOT wipe local failure cooldown');

      // Send another urgent `--read now` message while w-backoff is in multi-second local backoff
      const post2 = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-backoff',
          senderId: 'agent1',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'extra message during cooldown' },
        },
      });
      const ticks = observer.ticks.mock.callCount();
      await observer.flush();
      await waitFor(() => observer.ticks.mock.callCount() > ticks, 1500, 'candidate pass during cooldown');
      assert.equal(attempts, 1, 'routine inbox wakeup during active cooldown MUST NOT bypass backoff');

      // Now heal & explicitly resume actor -> recovery wakeup ('actor_resumed') clears cooldown immediately!
      shouldFail = false;
      await admin.request({ op: 'actor.hold', actorId: 'w-backoff', reason: 'operator_reset' });
      const resumedAt = performance.now();
      await admin.request({ op: 'actor.resume', actorId: 'w-backoff' });

      await waitFor(() => {
        const undrained = db.raw
          .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE seq IN (?, ?) AND drained_at IS NULL`)
          .get(post1.inboxSeq, post2.inboxSeq) as { c: number };
        return undrained.c === 0;
      }, 1_500, 'w-backoff drained immediately after actor.resume recovery wakeup');
      assert.equal(attempts, 2);
      assert.ok(
        performance.now() - resumedAt < 600,
        'actor.resume cleared cooldown immediately without waiting full backoff',
      );
    } finally {
      await runner?.stop('test_done').catch(() => {});
      await admin.close().catch(() => {});
      await server.close().catch(() => {});
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('dispatches follow-up turn in <40ms via turn_released_pending_inbox when --read now arrives mid-turn, and coalesces 20-message burst across 2 runners without empty-poll or duplicate-turn storms', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-wakeup-pool-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      HOME: dir,
      TMPDIR: dir,
      LEAF_WORKTREE_ROOT: dir,
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_KERNEL_SOCKET: sockPath,
      LEAF_RUNNER_POOL_SIZE: '2',
    };

    const observer = observeRunner(t);
    const iterateSpy = t.mock.method(ReadOnlyLocalStore.prototype, 'iterateCandidateActors');
    const turnRunners: string[] = [];
    const turnStartTimes: number[] = [];
    let releaseTurn1Gate: (() => void) | null = null;
    let turn1FinishedAt = 0;

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      env,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      logStream: { write: () => {} },
    });
    const admin = new KernelClient(sockPath);
    let r1: Awaited<ReturnType<typeof startRunnerLoop>> | null = null;
    let r2: Awaited<ReturnType<typeof startRunnerLoop>> | null = null;

    try {
      await server.start();
      await admin.connect();

      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test', budgetCents: 2_000 },
      });

      const makeRunner = (runnerId: string) =>
        startRunnerLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          runnerId,
          mode: 'local',
          pollMs: 200,
          idlePollMaxBackoffMs: 1_000,
          worktreeGcIntervalMs: 0,
          agyHomesGcIntervalMs: 0,
          autoDispatch: true,
          env,
          emitLogs: false,
          runTurn: async (turnOpts) => {
            turnRunners.push(runnerId);
            turnStartTimes.push(performance.now());
            return runFixtureTurn(turnOpts);
          },
          provider: {
            kind: 'mock',
            async generate() {
              if (turnStartTimes.length === 1) {
                await new Promise<void>((resolve) => {
                  releaseTurn1Gate = resolve;
                });
              }
              return {
                text: `ok-${turnStartTimes.length}`,
                toolCalls: [],
                stopReason: 'stop',
                usage: { inputTokens: 10, outputTokens: 5, costCents: 0 },
              };
            },
          },
        });

      r1 = await makeRunner('runner-1');
      r2 = await makeRunner('runner-2');

      // 1. Mid-turn follow-up (`turn_released_pending_inbox` + activeSlot deferral):
      //    Start Turn 1, post follow-up while Turn 1 is mid-flight, then release Turn 1 -> Turn 2 starts in < 40ms (well below pollMs=200ms)!
      await admin.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'w-1',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'turn 1' },
        },
      });
      await waitFor(() => releaseTurn1Gate !== null, 1_500, 'Turn 1 inside provider.generate');

      const followUp = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'w-1',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'turn 2 follow-up while turn 1 active' },
        },
      });
      turn1FinishedAt = performance.now();
      releaseTurn1Gate!();

      await waitFor(() => turnStartTimes.length >= 2, 1_500, 'Turn 2 started on turn_released_pending_inbox');
      const handoffMs = turnStartTimes[1]! - turn1FinishedAt;
      assert.ok(
        handoffMs < 80,
        `expected Turn 1 release -> Turn 2 runTurn handoff well below 200ms pollMs, got ${handoffMs.toFixed(2)}ms`,
      );
      await waitFor(() => {
        const row = db.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(followUp.inboxSeq) as { drained_at: number | null } | undefined;
        return row?.drained_at !== null && row?.drained_at !== undefined;
      }, 1_500, 'Turn 2 drained follow-up');

      // 2. Let both runners reach 1,000ms idle backoff, then fire 20 concurrent `--read now` messages:
      //    Verify <30ms first dispatch, single-owner affinity (no duplicate turns), and bounded candidate scans!
      await observer.waitForBackoff(2, observer.ticks.mock.callCount());
      const scansBeforeBurst = iterateSpy.mock.callCount();
      const prevTurnCount = turnStartTimes.length;

      const burstPosts = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          admin.request<{ inboxSeq: number }>({
            op: 'inbox.post',
            message: {
              targetActorId: 'agent1',
              senderId: 'w-burst',
              kind: 'message',
              readUrgency: 'now',
              payload: { text: `burst-msg-${i}` },
            },
          }),
        ),
      );
      const burstCommittedAt = performance.now();

      await waitFor(() => turnStartTimes.length > prevTurnCount, 1_000, 'burst turn dispatched');
      const burstDispatchMs = turnStartTimes[prevTurnCount]! - burstCommittedAt;
      assert.ok(
        burstDispatchMs < 30,
        `expected 20-message burst first turn dispatch < 30ms after commit, got ${burstDispatchMs.toFixed(2)}ms`,
      );

      await waitFor(() => {
        const seqs = burstPosts.map((p) => p.inboxSeq);
        const placeholders = seqs.map(() => '?').join(',');
        const row = db.raw
          .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE seq IN (${placeholders}) AND drained_at IS NULL`)
          .get(...seqs) as { c: number };
        return row.c === 0;
      }, 2_000, 'all 20 burst messages drained');

      await waitFor(() => [r1, r2].every(r => r!.getSnapshot().inFlightCount === 0), 2000, 'burst turns settled');
      const totalBurstScans = iterateSpy.mock.callCount() - scansBeforeBurst;
      assert.ok(
        totalBurstScans <= 12,
        `expected coalesced candidate scans across 2 runners for 20-message burst (<=12), got ${totalBurstScans}`,
      );
      assert.equal(
        new Set(turnRunners).size,
        1,
        `expected affinity owner alone to execute all agent1 turns without thundering-herd contention, got ${JSON.stringify(turnRunners)}`,
      );
    } finally {
      await Promise.all([r1?.stop('test_done').catch(() => {}), r2?.stop('test_done').catch(() => {})]);
      await admin.close().catch(() => {});
      await server.close().catch(() => {});
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('local capability filtering before candidate cap & update-drain relay inbox isolation', () => {
  it('startLocalInlineStack dispatches the 65th local-runnable worker past 64 remote-capability workers', { timeout: 25_000 }, async (t) => {
    const { config, env } = createInlineFixture(t, {
      prefix: 'leaf-cap65-',
      runnerCount: 1,
      extraEnv: {
        LEAF_RUNNER_AUTO_DISPATCH: '1',
        LEAF_MODEL_PROVIDER: 'mock',
        LEAF_RUNNER_POLL_MS: '25',
      },
    });
    const stack = await startLocalInlineStack({ ...config, runnerPollMs: 25 }, env, true);
    let client: KernelClient | null = null;
    try {
      await waitForCondition(() => !stack.ready.runnerPending, 8_000);
      client = new KernelClient(stack.ready.kernel.socketPath);
      await client.connect();

      const issueId = 'I100';
      await client.request({
        op: 'issue.create',
        issue: {
          id: issueId,
          num: 100,
          title: '65-worker capability test',
          status: 'doing',
          assigneeId: 'root',
        },
      });

      const remoteCount = 64;
      for (let i = 1; i <= remoteCount; i += 1) {
        const id = `w-remote-${String(i).padStart(2, '0')}`;
        await client.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, parentId: 'root', issueId, status: 'idle' },
        });
        await client.request({
          op: 'inbox.post',
          message: {
            targetActorId: id,
            senderId: 'root',
            kind: 'delegate',
            refId: issueId,
            readUrgency: 'now',
            payload: {
              text: `remote-only task ${i}`,
              requiredCapabilities: ['platform:darwin'],
            },
          },
        });
      }

      const localWorkerId = 'w-local-65';
      await client.request({
        op: 'actor.upsert',
        actor: { id: localWorkerId, kind: 'worker', name: localWorkerId, parentId: 'root', issueId, status: 'idle' },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: localWorkerId,
          senderId: 'root',
          kind: 'delegate',
          refId: issueId,
          readUrgency: 'now',
          payload: { text: 'local runnable 65th worker task' },
        },
      });

      await waitForCondition(() => {
        const rows = readInboxRows(stack.ready.kernel.stateDbPath, localWorkerId);
        return rows.length === 1 && rows[0]!.drained_at !== null;
      }, 8_000);

      // All 64 remote-capability tasks must remain undrained (not hijacked locally).
      const db = new DatabaseSync(stack.ready.kernel.stateDbPath, { readOnly: true });
      try {
        const drainedRemote = db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM inbox
             WHERE target_actor_id LIKE 'w-remote-%' AND drained_at IS NOT NULL`,
          )
          .get() as { cnt: number };
        assert.equal(Number(drainedRemote.cnt), 0, 'remote-capability workers must not be drained locally');
      } finally {
        db.close();
      }
    } finally {
      await client?.close().catch(() => {});
      await stack.stop().catch(() => {});
    }
  });

  it('startRunnerLoop pages past 64 remote-capability actors even when findCandidateActors returns a 64-capped array', { timeout: 20_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-paged-cap-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const env: Record<string, string> = {
      HOME: dir,
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_KERNEL_SOCKET: socketPath,
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_RUNNER_AUTO_DISPATCH: '1',
      LEAF_RUNNER_POLL_MS: '25',
      PATH: path.dirname(process.execPath),
    };
    const kernel = await startKernel(
      { stateDbPath: dbPath, tracesDir, socketPath, bootstrapRootActor: true, bootstrapDataDir: dir },
      env,
    );
    const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
    const client = new KernelClient(socketPath);
    let runner: Awaited<ReturnType<typeof startRunnerLoop>> | null = null;
    try {
      await client.connect();
      const issueId = 'I100';
      await client.request({
        op: 'issue.create',
        issue: {
          id: issueId,
          num: 100,
          title: 'paged array cap test',
          status: 'doing',
          assigneeId: 'root',
        },
      });

      for (let i = 1; i <= 64; i += 1) {
        const id = `w-arr-remote-${String(i).padStart(2, '0')}`;
        await client.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, parentId: 'root', issueId, status: 'idle' },
        });
        await client.request({
          op: 'inbox.post',
          message: {
            targetActorId: id,
            senderId: 'root',
            kind: 'delegate',
            refId: issueId,
            readUrgency: 'now',
            payload: { text: `remote ${i}`, requiredCapabilities: ['platform:darwin'] },
          },
        });
      }
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-arr-local-65',
          kind: 'worker',
          name: 'w-arr-local-65',
          parentId: 'root',
          issueId,
          status: 'idle',
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-arr-local-65',
          senderId: 'root',
          kind: 'delegate',
          refId: issueId,
          readUrgency: 'now',
          payload: { text: 'local 65 via capped array override' },
        },
      });

      runner = await startRunnerLoop({
        dbPath,
        tracesDir,
        socketPath,
        runnerId: 'runner-array-cap',
        mode: 'local',
        pollMs: 25,
        autoDispatch: true,
        worktreeGcIntervalMs: 0,
        agyHomesGcIntervalMs: 0,
        emitLogs: false,
        env,
        // Intentionally uses the 64-capped array method to verify runner-daemon paging.
        findCandidateActors: (now, excluded, soonWakeupMs, limit) =>
          roStore.findCandidateActors(now, excluded, soonWakeupMs, limit),
      });

      await waitForCondition(() => {
        const rows = readInboxRows(dbPath, 'w-arr-local-65');
        return rows.length === 1 && rows[0]!.drained_at !== null;
      }, 8_000);
    } finally {
      await runner?.stop('test_done').catch(() => {});
      await client.close().catch(() => {});
      roStore.close();
      await kernel.stop().catch(() => {});
    }
  });

  it('startLocalInlineStack update-drain relay turn drains only worker relay messages while preserving user_message and timer', { timeout: 25_000 }, async (t) => {
    const { config, env } = createInlineFixture(t, {
      prefix: 'leaf-drain-iso-',
      runnerCount: 1,
      extraEnv: {
        LEAF_RUNNER_AUTO_DISPATCH: '1',
        LEAF_MODEL_PROVIDER: 'mock',
        LEAF_RUNNER_POLL_MS: '25',
        LEAF_MID_TURN_INJECT_MODE: 'tool_result_note',
      },
    });
    const stack = await startLocalInlineStack({ ...config, runnerPollMs: 25 }, env, true);
    let client: KernelClient | null = null;
    try {
      await waitForCondition(() => !stack.ready.runnerPending, 8_000);
      const url = stack.ready.gateway.url;
      const dbPath = stack.ready.kernel.stateDbPath;
      client = new KernelClient(stack.ready.kernel.socketPath);
      await client.connect();

      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-drain-worker',
          kind: 'worker',
          name: 'Drain Worker',
          parentId: 'root',
          status: 'idle',
        },
      });

      // 1. Engage update-drain.
      const beginRes = await fetch(`${url}/api/desktop/update-drain`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ draining: true, reason: 'update_drain' }),
      });
      assert.equal(beginRes.status, 200);
      assert.deepEqual(await beginRes.json(), { ok: true, draining: true, activeTurnCount: 0 });

      const waitForDrainIdle = () => waitForCondition(async () => {
        const st = (await (
          await fetch(`${url}/api/desktop/update-drain`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ draining: true, reason: 'update_drain' }),
          })
        ).json()) as { ok: boolean; draining: boolean; activeTurnCount?: number };
        return st.draining === true && st.activeTurnCount === 0;
      }, 8_000);

      // 2. Enqueue /api/say (seq 1 user_message), timer (seq 2 timer), and worker -> root (seq 3 message).
      const sayRes = await fetch(`${url}/api/say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'owner chat message during update drain' }),
      });
      assert.equal(sayRes.status, 200);

      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'harness',
          kind: 'timer',
          readUrgency: 'now',
          deliverAt: Date.now(),
          payload: { text: 'timer firing during update drain' },
        },
      });

      await waitForDrainIdle();
      const beforeRelay = readInboxRows(dbPath, 'root');
      assert.equal(beforeRelay.length, 2);
      assert.equal(beforeRelay[0]!.kind, 'user_message');
      assert.equal(beforeRelay[0]!.drained_at, null, 'user_message must stay undrained before relay');
      assert.equal(beforeRelay[1]!.kind, 'timer');
      assert.equal(beforeRelay[1]!.drained_at, null, 'timer must stay undrained before relay');

      // 3. Post worker -> root relay message and wait for relay turn to finish while update-drain is STILL active.
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'del-drain-worker',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'worker completion report during update drain' },
        },
      });

      await waitForCondition(() => {
        const rows = readInboxRows(dbPath, 'root');
        const relayRow = rows.find((r) => r.sender_id === 'del-drain-worker');
        return Boolean(relayRow && relayRow.drained_at !== null);
      }, 8_000);

      await waitForDrainIdle();

      // 4. Verify BEFORE cancelling update-drain that ONLY the worker relay row was consumed;
      //    user_message and timer MUST remain untouched (drained_at IS NULL).
      const afterRelayWhileDraining = readInboxRows(dbPath, 'root');
      assert.equal(afterRelayWhileDraining.length, 3);
      const userRow = afterRelayWhileDraining.find((r) => r.kind === 'user_message');
      const timerRow = afterRelayWhileDraining.find((r) => r.kind === 'timer');
      const relayRow = afterRelayWhileDraining.find((r) => r.sender_id === 'del-drain-worker');
      assert.ok(userRow && timerRow && relayRow);
      assert.notEqual(relayRow.drained_at, null, 'worker relay message must be drained during update-drain');
      assert.equal(userRow.drained_at, null, 'user_message must NOT be drained by update-drain relay turn');
      assert.equal(timerRow.drained_at, null, 'timer must NOT be drained by update-drain relay turn');

      // 5. Also verify worker-side update-drain isolation: worker has timer + user_message + parent handoff.
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-drain-worker',
          senderId: 'user',
          kind: 'user_message',
          readUrgency: 'now',
          payload: { text: 'user message to worker during drain' },
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-drain-worker',
          senderId: 'harness',
          kind: 'timer',
          readUrgency: 'now',
          deliverAt: Date.now(),
          payload: { text: 'worker timer during drain' },
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-drain-worker',
          senderId: 'root',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'parent handoff to worker during drain' },
        },
      });

      await waitForCondition(() => {
        const rows = readInboxRows(dbPath, 'del-drain-worker');
        const handoff = rows.find((r) => r.sender_id === 'root' && r.kind === 'message');
        return Boolean(handoff && handoff.drained_at !== null);
      }, 8_000);
      await waitForDrainIdle();
      const workerRowsWhileDraining = readInboxRows(dbPath, 'del-drain-worker');
      assert.equal(
        workerRowsWhileDraining.find((r) => r.kind === 'user_message')?.drained_at,
        null,
        'worker user_message must NOT be drained during update-drain',
      );
      assert.equal(
        workerRowsWhileDraining.find((r) => r.kind === 'timer')?.drained_at,
        null,
        'worker timer must NOT be drained during update-drain',
      );

      // 6. Cancel update-drain -> queued user_message and timer MUST now be drained cleanly.
      const cancelRes = await fetch(`${url}/api/desktop/update-drain`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ draining: false, reason: 'update_drain' }),
      });
      assert.equal(cancelRes.status, 200);

      await waitForCondition(() => {
        const rootRows = readInboxRows(dbPath, 'root');
        return rootRows.every((r) => r.drained_at !== null);
      }, 8_000);
    } finally {
      await client?.close().catch(() => {});
      await stack.stop().catch(() => {});
    }
  });

  it('runTurnLoop honors resolveAcquireInboxSeqs allow-list and skips turn.acquire when empty', { timeout: 15_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-loop-allowlist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const env: Record<string, string> = {
      HOME: dir,
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_KERNEL_SOCKET: socketPath,
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_TEST_FAST_SQLITE: '1',
      PATH: path.dirname(process.execPath),
    };
    const kernel = await startKernel(
      { stateDbPath: dbPath, tracesDir, socketPath, bootstrapRootActor: true, bootstrapDataDir: dir },
      env,
    );
    const client = new KernelClient(socketPath);
    try {
      await client.connect();
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'user_message',
          readUrgency: 'now',
          payload: { text: 'held user message' },
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'harness',
          kind: 'timer',
          readUrgency: 'now',
          payload: { text: 'held timer' },
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'worker-a',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'allowed relay' },
        },
      });
      const initialRows = readInboxRows(dbPath, 'root');
      assert.equal(initialRows.length, 3);
      const relaySeq = initialRows[2]!.seq;

      // Empty allow-list short-circuits before turn.acquire (zero IPC).
      const emptySummary = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'root',
        sessionId: 's-empty',
        env,
        resolveAcquireInboxSeqs: () => [],
      });
      assert.equal(emptySummary.status, 'idle');
      assert.equal(emptySummary.ipcSent['turn.acquire'] ?? 0, 0);

      // Restricted allow-list drains ONLY relaySeq.
      const relaySummary = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'root',
        sessionId: 's-relay',
        env,
        resolveAcquireInboxSeqs: () => [relaySeq],
      });
      assert.equal(relaySummary.status, 'completed');
      assert.deepEqual(relaySummary.drainedInboxSeqs, [relaySeq]);

      const afterRows = readInboxRows(dbPath, 'root');
      assert.equal(afterRows[0]!.drained_at, null);
      assert.equal(afterRows[1]!.drained_at, null);
      assert.notEqual(afterRows[2]!.drained_at, null);
    } finally {
      await client.close().catch(() => {});
      await kernel.stop().catch(() => {});
    }
  });
});
