import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ExecdClient } from '../../execd/src/index.ts';
import { KernelClient, startKernel, type AcquireTurnResult, type RunningKernel } from '../../kernel/src/index.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { HostTurnExecutor, type ModelProvider, type ModelRequest, type ModelResponse } from '../../runner/src/index.ts';
import { loadLeafUpConfig } from '../src/config.ts';
import {
  createShutdownEscalationController,
  PAIRED_STDIN_SIGTERM_GRACE_MS,
  resolveRunnerMaxAccountsPerProxy,
  startRunnerLoop,
} from '../src/runner-daemon.ts';
import {
  clampMaxConcurrency,
  RunnerSlotManager,
  type RunnerLifecycleState,
} from '../src/runner-slot-manager.ts';
import { waitFor } from './helpers/async.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}


function makeOkResponse(text: string): ModelResponse {
  return {
    text,
    toolCalls: [],
    usage: { inputTokens: 12, outputTokens: 6, costCents: 1 },
    stopReason: 'stop',
  };
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error(`aborted:${String(signal.reason ?? 'signal')}`));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error(`aborted:${String(signal?.reason ?? 'signal')}`));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function createKernelFixture(prefix: string): Promise<{
  dir: string;
  dbPath: string;
  tracesDir: string;
  socketPath: string;
  env: NodeJS.ProcessEnv;
  kernel: RunningKernel;
  client: KernelClient;
  cleanup: () => Promise<void>;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const env = cleanCtxTestEnv({ HOME: dir });
  let kernel: RunningKernel | undefined;
  let client: KernelClient | undefined;
  const cleanup = async () => {
    await client?.close().catch(() => {});
    await kernel?.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    kernel = await startKernel(
      {
        stateDbPath: dbPath,
        tracesDir,
        socketPath: path.join(dir, 'kernel.sock'),
        idleSweepIntervalMs: 0,
        groupCommitMs: 2,
      },
      env,
    );
    // Long temporary paths can force the kernel to bind a shorter endpoint.
    const { socketPath } = kernel.config;
    client = new KernelClient(socketPath, { env, authToken: null });
    await client.connect();
    return { dir, dbPath, tracesDir, socketPath, env, kernel, client, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function seedActorsWithMessages(
  client: KernelClient,
  actorIds: readonly string[],
  textPrefix = 'hello',
): Promise<Map<string, number>> {
  const seqs = new Map<string, number>();
  for (const id of actorIds) {
    await client.request({
      op: 'actor.upsert',
      actor: {
        id,
        kind: 'worker',
        name: id,
        status: 'idle',
        model: 'mock/test',
        budgetCents: 1000,
      },
    });
    const posted = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: id,
        senderId: 'user',
        kind: 'message',
        payload: { text: `${textPrefix} ${id}` },
      },
    });
    seqs.set(id, posted.inboxSeq);
  }
  return seqs;
}

function isInboxDrained(kernel: RunningKernel, seq: number): boolean {
  const row = kernel.db.raw
    .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
    .get(seq) as { drained_at: number | null } | undefined;
  return row?.drained_at !== null && row?.drained_at !== undefined;
}

describe('RunnerSlotManager state machine & multi-slot async runner daemon', () => {
  it('1. enforces RunnerSlotManager invariants: capacity cap, actor uniqueness, error isolation, wakeup, and monotonic transitions', async () => {
    // Clamping invariants
    assert.equal(clampMaxConcurrency(undefined), 8);
    assert.equal(clampMaxConcurrency(0), 1);
    assert.equal(clampMaxConcurrency(-5), 1);
    assert.equal(clampMaxConcurrency(100), 64);
    assert.equal(clampMaxConcurrency(8.9), 8);

    const mgr = new RunnerSlotManager(2);
    assert.equal(mgr.state, 'running');
    assert.equal(mgr.maxConcurrency, 2);
    assert.equal(mgr.canAcceptMore(), true);
    assert.equal(mgr.availableSlots(), 2);

    const d1 = deferred<void>();
    const d2 = deferred<void>();
    const observedErrors: Array<{ actorId: string; msg: string }> = [];

    assert.equal(
      mgr.launch('actor-1', 's1', async ({ setPhase }) => {
        setPhase('running');
        await d1.promise;
        setPhase('settling');
      }),
      true,
    );
    // Duplicate actorId must be rejected immediately
    assert.equal(mgr.launch('actor-1', 's1-dup', async () => {}), false);
    assert.equal(mgr.inFlightCount, 1);
    assert.equal(mgr.availableSlots(), 1);

    assert.equal(
      mgr.launch('actor-2', 's2', async () => {
        await d2.promise;
      }),
      true,
    );
    // At capacity (2/2) -> rejects 3rd actor
    assert.equal(mgr.canAcceptMore(), false);
    assert.equal(mgr.availableSlots(), 0);
    assert.equal(mgr.launch('actor-3', 's3', async () => {}), false);
    assert.deepEqual([...mgr.getActiveActorIds()].sort(), ['actor-1', 'actor-2']);
    assert.equal(mgr.getSnapshot().peakConcurrency, 2);

    // Saturated waitForNextTick must NOT wake on pollMs; wakes immediately when a slot frees
    let saturatedWoke = false;
    const satWait = mgr.waitForNextTick(15).then(() => {
      saturatedWoke = true;
    });
    await sleep(45);
    assert.equal(saturatedWoke, false, 'saturated waitForNextTick must not busy-poll on pollMs');

    d1.resolve();
    await satWait;
    assert.equal(saturatedWoke, true, 'waitForNextTick must wake immediately when a slot settles');
    assert.equal(mgr.inFlightCount, 1);
    assert.equal(mgr.canAcceptMore(), true);

    // Error isolation: sync throw + async rejection + throwing onUnhandledError never leak slots
    assert.equal(
      mgr.launch(
        'actor-sync-boom',
        's-boom-1',
        (() => {
          throw new Error('sync_boom');
        }) as unknown as () => Promise<void>,
        async (actorId, err) => {
          observedErrors.push({ actorId, msg: err instanceof Error ? err.message : String(err) });
          throw new Error('handler_boom_must_be_isolated');
        },
      ),
      true,
    );
    await waitFor(() => !mgr.hasActor('actor-sync-boom'), 1000, 'sync boom slot cleaned up');
    assert.equal(observedErrors.length, 1);
    assert.equal(observedErrors[0]?.actorId, 'actor-sync-boom');
    assert.equal(mgr.getSnapshot().totalFailed, 1);
    // Sibling actor-2 must remain completely unaffected
    assert.equal(mgr.hasActor('actor-2'), true);

    // Monotonic transitions: running -> draining -> aborting -> stopped; zero claims after drain
    const transitions: RunnerLifecycleState[] = [mgr.state];
    const aborted: string[] = [];
    mgr.beginDrain('SIGTERM', {
      onDraining: (snap) => transitions.push(snap.state),
      onAborting: (snap) => transitions.push(snap.state),
      onAbortSlot: (slot) => {
        aborted.push(slot.actorId);
      },
      onStopped: (snap) => transitions.push(snap.state),
    });
    assert.equal(mgr.state, 'draining');
    assert.equal(mgr.canAcceptMore(), false);
    assert.equal(mgr.availableSlots(), 0);
    assert.equal(mgr.launch('actor-after-drain', 's-late', async () => {}), false);

    // Escalate to aborting and let actor-2 settle on abort
    mgr.escalateAbort('runner_sigterm');
    assert.equal(mgr.state, 'aborting');
    assert.deepEqual(aborted, ['actor-2']);
    assert.equal(mgr.getSlot('actor-2')?.abort.signal.aborted, true);
    d2.resolve();

    const drainRes = await mgr.awaitDrain({ drainGraceMs: 500, abortGraceMs: 500 });
    assert.equal(mgr.state, 'stopped');
    assert.equal(drainRes.escalatedToAbort, true);
    assert.equal(drainRes.drainedCleanly, false);
    assert.deepEqual(drainRes.abortedActors, ['actor-2']);
    assert.deepEqual(drainRes.remainingActors, []);
    assert.deepEqual(transitions, ['running', 'draining', 'aborting', 'stopped']);

    // Post-stop transitions are strictly monotonic no-ops
    mgr.beginDrain('SIGTERM');
    mgr.escalateAbort('SIGINT');
    assert.equal(mgr.state, 'stopped');
  });

  it('1b. RunnerSlotManager preserves monotonic drainGraceMs across wall-clock Date.now() jumps', async (t) => {
    const mgr = new RunnerSlotManager(2);
    const originalDateNow = Date.now;
    let clockOffsetMs = 0;
    Date.now = () => originalDateNow() + clockOffsetMs;
    t.after(() => {
      Date.now = originalDateNow;
    });

    assert.equal(
      mgr.launch('actor-wallclock', 's-wc', async ({ abort }) => {
        await abortableDelay(5_000, abort.signal);
      }),
      true,
    );

    const startedPerf = performance.now();
    mgr.beginDrain('stdin_eof', { drainGraceMs: 120, abortGraceMs: 200 });
    // Simulate a +1000ms Hyper-V / NTP wall-clock step forward before awaitDrain computes remainingGraceMs.
    clockOffsetMs = 1_000;

    const res = await mgr.awaitDrain({ drainGraceMs: 120, abortGraceMs: 200 });
    const elapsedPerf = performance.now() - startedPerf;
    assert.equal(res.escalatedToAbort, true);
    assert.deepEqual(res.abortedActors, ['actor-wallclock']);
    assert.ok(elapsedPerf >= 120, `expected monotonic drain >= 120ms despite Date.now jump, got ${elapsedPerf}ms`);
  });

  it('2. achieves true 8-way in-process concurrency in 1 single startRunnerLoop({ maxConcurrency: 8 }) against real KernelServer', async () => {
    const fx = await createKernelFixture('leaf-multislot-8way-');
    try {
      const actorIds = Array.from({ length: 8 }, (_, i) => `actor-slot-${i + 1}`);
      const seqs = await seedActorsWithMessages(fx.client, actorIds, 'concurrent-work');

      let activeNow = 0;
      let providerPeak = 0;
      const events: Array<Record<string, unknown>> = [];

      const slowProvider: ModelProvider = {
        kind: 'mock',
        async generate(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
          activeNow += 1;
          if (activeNow > providerPeak) providerPeak = activeNow;
          try {
            await abortableDelay(250, signal);
            return makeOkResponse(`done:${req.sessionId ?? 'unknown'}`);
          } finally {
            activeNow -= 1;
          }
        },
      };

      const t0 = Date.now();
      const runner = await startRunnerLoop({
        runTurn: runFixtureTurn,
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-8way',
        env: fx.env,
        mode: 'local',
        pollMs: 15,
        autoDispatch: true,
        maxConcurrency: 8,
        provider: slowProvider,
        emitLogs: false,
        onEvent: (ev) => events.push(ev),
      });

      try {
        assert.equal(runner.maxConcurrency, 8);
        const readyEv = events.find((e) => e.event === 'runner.ready');
        assert.ok(readyEv, 'runner.ready must be emitted');
        assert.equal(readyEv.maxConcurrency, 8);

        await waitFor(
          () => [...seqs.values()].every((seq) => isInboxDrained(fx.kernel, seq)),
          4000,
          'all 8 actors drained concurrently',
        );
        const elapsedMs = Date.now() - t0;

        // Wait briefly for inFlightCount to settle back to 0
        await waitFor(() => runner.getSnapshot().inFlightCount === 0, 1500, 'inFlightCount === 0');

        const snap = runner.getSnapshot();
        assert.equal(snap.peakConcurrency, 8, `Expected peakConcurrency === 8, got ${snap.peakConcurrency}`);
        assert.equal(providerPeak, 8, `Expected provider-observed peak === 8, got ${providerPeak}`);
        assert.ok(
          elapsedMs < 1500,
          `Expected 8 x 250ms turns to complete concurrently well under 2000ms, took ${elapsedMs}ms`,
        );

        for (const id of actorIds) {
          const row = fx.kernel.db.raw
            .prepare(`SELECT COUNT(*) AS c FROM messages_meta WHERE actor_id = ? AND role = 'assistant'`)
            .get(id) as { c: number };
          assert.ok(row.c >= 1, `Expected persisted assistant message for ${id}`);
        }
      } finally {
        await runner.stop('TEST_DONE');
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('3. strictly isolates per-turn synchronous throws & async rejections so 7 sibling turns succeed cleanly with zero leaked Kernel locks', async () => {
    const fx = await createKernelFixture('leaf-multislot-chaos-');
    try {
      const siblingIds = Array.from({ length: 7 }, (_, i) => `actor-healthy-${i + 1}`);
      const failingId = 'actor-chaos-boom';
      const allIds = [failingId, ...siblingIds];
      const seqs = await seedActorsWithMessages(fx.client, allIds, 'chaos-check');

      const events: Array<Record<string, unknown>> = [];
      let chaosBoomTriggered = false;
      const chaosProvider: ModelProvider = {
        kind: 'mock',
        generate(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
          const userText = req.messages.map((m) => m.content).join('\n');
          if (userText.includes(failingId)) {
            chaosBoomTriggered = true;
            // Deliberately throw synchronously before even returning a Promise!
            throw new Error('simulated_midflight_sync_crash');
          }
          return (async () => {
            await abortableDelay(150, signal);
            return makeOkResponse('sibling-ok');
          })();
        },
      };

      const runner = await startRunnerLoop({
        runTurn: runFixtureTurn,
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-chaos',
        env: fx.env,
        mode: 'local',
        pollMs: 15,
        autoDispatch: true,
        maxConcurrency: 8,
        provider: chaosProvider,
        emitLogs: false,
        onEvent: (ev) => events.push(ev),
      });

      try {
        await waitFor(
          () => siblingIds.every((id) => isInboxDrained(fx.kernel, seqs.get(id)!)),
          4000,
          'all 7 healthy siblings drained despite 1 crashing turn',
        );
        await waitFor(() => runner.getSnapshot().inFlightCount === 0, 2000, 'all slots settled to 0');

        assert.equal(chaosBoomTriggered, true);
        assert.equal(runner.getSnapshot().inFlightCount, 0);

        for (const id of siblingIds) {
          const row = fx.kernel.db.raw
            .prepare(`SELECT COUNT(*) AS c FROM messages_meta WHERE actor_id = ? AND role = 'assistant'`)
            .get(id) as { c: number };
          assert.ok(row.c >= 1, `Healthy sibling ${id} must persist assistant reply`);
        }

        // Verify zero leaked Kernel active turns / locks across ALL 8 actors (including failing actor)
        for (const id of allIds) {
          const acq = await fx.client.request<{ ok: boolean; reason?: string; leaseEpoch?: number }>({
            op: 'turn.acquire',
            actorId: id,
            turnId: `verify-unlocked-${id}`,
          });
          // Note: failing actor may be quarantined (actor_quarantined), never actor_busy!
          assert.notEqual(
            acq.reason,
            'actor_busy',
            `Actor ${id} must not hold a leaked turn lock in Kernel`,
          );
          if (acq.ok) {
            await fx.client.request({
              op: 'turn.release',
              actorId: id,
              turnId: `verify-unlocked-${id}`,
              leaseEpoch: acq.leaseEpoch,
            });
          }
        }
      } finally {
        await runner.stop('TEST_DONE');
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('4. two-phase graceful drain Phase 1 (zero-abort): rejects new work immediately, finishes 4 active turns cleanly within drainGraceMs', async () => {
    const fx = await createKernelFixture('leaf-drain-phase1-');
    try {
      const activeIds = ['actor-p1-1', 'actor-p1-2', 'actor-p1-3', 'actor-p1-4'];
      const seqs = await seedActorsWithMessages(fx.client, activeIds, 'phase1-turn');

      let inProvider = 0;
      let abortedCount = 0;
      const events: Array<Record<string, unknown>> = [];

      const provider: ModelProvider = {
        kind: 'mock',
        async generate(_req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
          inProvider += 1;
          try {
            await abortableDelay(260, signal);
            return makeOkResponse('gracefully-finished');
          } catch (err) {
            if (signal?.aborted) abortedCount += 1;
            throw err;
          } finally {
            inProvider -= 1;
          }
        },
      };

      const runner = await startRunnerLoop({
        runTurn: runFixtureTurn,
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-phase1',
        env: fx.env,
        mode: 'local',
        pollMs: 15,
        autoDispatch: true,
        maxConcurrency: 8,
        drainGraceMs: 4000,
        abortGraceMs: 1000,
        provider,
        emitLogs: false,
        onEvent: (ev) => events.push(ev),
      });

      await waitFor(() => inProvider === 4, 3000, '4 turns actively in-flight');

      // Trigger Phase 1 drain while 4 turns are active
      const stopPromise = runner.stop('SIGTERM');

      // Immediately enqueue a 5th actor after drain begins — MUST NOT be claimed
      const lateSeqs = await seedActorsWithMessages(fx.client, ['actor-p1-late'], 'must-not-claim');

      await stopPromise;

      assert.equal(abortedCount, 0, 'Phase 1 clean drain must incur 0 aborts');
      for (const id of activeIds) {
        assert.equal(
          isInboxDrained(fx.kernel, seqs.get(id)!),
          true,
          `Active actor ${id} must finish and drain inbox cleanly during Phase 1`,
        );
      }
      assert.equal(
        isInboxDrained(fx.kernel, lateSeqs.get('actor-p1-late')!),
        false,
        'Late actor posted during draining must NOT be claimed',
      );

      assert.equal(runner.getSnapshot().state, 'stopped');
      assert.equal(runner.getSnapshot().inFlightCount, 0);

      const drainingEv = events.find((e) => e.event === 'runner.draining');
      const stoppingEv = events.find((e) => e.event === 'runner.stopping');
      const abortingEv = events.find((e) => e.event === 'runner.aborting');
      const stoppedEv = events.find((e) => e.event === 'runner.stopped');
      assert.ok(drainingEv, 'must emit runner.draining');
      assert.ok(stoppingEv, 'must emit runner.stopping for backward compatibility');
      assert.equal(abortingEv, undefined, 'must NOT emit runner.aborting on clean Phase 1 drain');
      assert.ok(stoppedEv, 'must emit runner.stopped');
      assert.equal(stoppedEv.drainedCleanly, true);
      assert.equal(stoppedEv.escalatedToAbort, false);
      assert.deepEqual(stoppedEv.abortedActors, []);
    } finally {
      await fx.cleanup();
    }
  });

  it('three desktop stops preserve a turn still cleaning up when the shared connection closes', { timeout: 15000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4797-'));
    let lastKernel: RunningKernel | undefined;
    let lastClient: KernelClient | undefined;
    t.after(async () => {
      await lastClient?.close();
      await lastKernel?.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const cleanEnv = cleanCtxTestEnv({ HOME: dir });
    const start = () => startKernel(
      {
        stateDbPath: dbPath, tracesDir, socketPath: path.join(dir, 'kernel.sock'),
        idleSweepIntervalMs: 0, groupCommitMs: 1,
      },
      cleanEnv,
    );
    const actorId = 'slow-cleanup';
    let seq = 0;
    for (let round = 1; round <= 3; round++) {
      const kernel = await start();
      const admin = new KernelClient(kernel.config.socketPath, { env: cleanEnv, authToken: null });
      const started = deferred();
      const cleanup = deferred();
      const finished = deferred();
      const events: Array<Record<string, unknown>> = [];
      let runner: Awaited<ReturnType<typeof startRunnerLoop>> | undefined;
      try {
        await admin.connect();
        if (round === 1) {
          await admin.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' } });
          seq = (await seedActorsWithMessages(admin, [actorId])).get(actorId)!;
        }
        runner = await startRunnerLoop({
          runTurn: runFixtureTurn,
          dbPath, tracesDir, socketPath: kernel.config.socketPath, runnerId: 'desktop', env: cleanEnv,
          mode: 'local', pollMs: 15, autoDispatch: true, maxConcurrency: 1,
          drainGraceMs: 0, abortGraceMs: 100, emitLogs: false, onEvent: e => events.push(e),
          provider: {
            kind: 'mock',
            async generate(_, signal) {
              started.resolve();
              try {
                await abortableDelay(10000, signal);
                return makeOkResponse('never');
              } finally {
                // Hold provider cleanup past abortGraceMs, without relying on a timing race.
                await cleanup.promise;
                finished.resolve();
              }
            },
          },
        });
        await started.promise;
        await runner.stop('SIGTERM');
        assert.deepEqual(events.find(e => e.event === 'runner.stopped')?.remainingActors, [actorId]);
      } finally {
        await runner?.stop();
        await kernel.stop();
        await admin.close();
        cleanup.resolve();
      }
      await finished.promise;
    }

    const kernel = await start();
    lastKernel = kernel;
    const client = new KernelClient(kernel.config.socketPath, { env: cleanEnv, authToken: null });
    lastClient = client;
    await client.connect();
    const db = kernel.db.raw;
    assert.ok(db.prepare("SELECT 1 FROM turn_attempts WHERE failure_reason = 'runner_disconnected_during_drain'").get());
    assert.deepEqual(db.prepare('SELECT status FROM turn_attempts').all().map(r => r.status),
      ['interrupted', 'interrupted', 'interrupted']);
    assert.deepEqual(db.prepare('SELECT outcome_class FROM release_turn_outcomes').all().map(r => r.outcome_class),
      ['user_abort', 'user_abort', 'user_abort']);
    assert.equal(db.prepare("SELECT seq FROM inbox WHERE kind = 'alert'").get(), undefined);
    const diagnostics = await client.request<{
      selfAudit: { invariants: { checks: { law: string; status: string }[] } };
    }>({ op: 'system.diagnostics', actorId: 'root', probeGateway: false, probeExecd: false, refresh: true });
    assert.equal(diagnostics.selfAudit.invariants.checks.find(c => c.law === 'restart_failure_storm')?.status, 'ok');
    const retry = await client.request<AcquireTurnResult>({ op: 'turn.acquire', actorId, turnId: 'resume' });
    assert.equal(retry.ok, true);
    assert.equal(retry.attemptNum, 1);
    assert.deepEqual(retry.claimedInboxSeqs, [seq]);
    await client.request({ op: 'turn.release', actorId, turnId: 'resume', leaseEpoch: retry.leaseEpoch });
  });

  it('5a. two-phase graceful drain Phase 2 (drainGraceMs timeout): aborts hung turns, cancels delegates, and releases Kernel active turns', async (t) => {
    const fx = await createKernelFixture('leaf-drain-phase2-timeout-');
    try {
      const hungIds = ['actor-hung-1', 'actor-hung-2', 'actor-hung-3'];
      const seqs = await seedActorsWithMessages(fx.client, hungIds, 'hang-forever');

      let inProvider = 0;
      let abortedCount = 0;
      const events: Array<Record<string, unknown>> = [];

      const hangingProvider: ModelProvider = {
        kind: 'mock',
        async generate(_req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
          inProvider += 1;
          try {
            await abortableDelay(30_000, signal);
            return makeOkResponse('never');
          } catch (err) {
            if (signal?.aborted) abortedCount += 1;
            throw err;
          } finally {
            inProvider -= 1;
          }
        },
      };

      // Isolate the runner's drain hook from the host's independent AbortSignal handler.
      t.mock.method(HostTurnExecutor.prototype, 'cancelDelegate', async () => {});
      const cancel = t.mock.method(ExecdClient.prototype, 'cancelDelegate', async () => ({
        runId: '', cancelled: false,
      }));
      const runner = await startRunnerLoop({
        runTurn: runFixtureTurn,
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-phase2-timeout',
        env: { LEAF_EXECD_SOCK: path.join(fx.dir, 'execd.sock') },
        worktreeGcIntervalMs: 0,
        mode: 'local',
        pollMs: 15,
        autoDispatch: true,
        maxConcurrency: 8,
        drainGraceMs: 180,
        abortGraceMs: 1500,
        provider: hangingProvider,
        emitLogs: false,
        onEvent: (ev) => events.push(ev),
      });

      await waitFor(() => inProvider === 3, 3000, '3 hung turns active');

      const stopT0 = Date.now();
      await runner.stop('SIGTERM');
      const stopDurationMs = Date.now() - stopT0;

      assert.ok(stopDurationMs >= 140, `Expected Phase 1 grace wait (~180ms), got ${stopDurationMs}ms`);
      assert.ok(stopDurationMs < 2500, `Expected bounded Phase 2 abort shutdown, got ${stopDurationMs}ms`);
      const cancellations = cancel.mock.calls.map((call) => call.arguments[0]);
      assert.deepEqual(
        new Set(cancellations),
        new Set(hungIds.map((actorId) => ({ actorId, reason: 'drain_timeout' }))),
      );
      assert.equal(abortedCount, 3, 'all 3 hung turns must observe AbortSignal');
      assert.equal(runner.getSnapshot().state, 'stopped');
      assert.equal(runner.getSnapshot().inFlightCount, 0);

      const abortingEv = events.find((e) => e.event === 'runner.aborting');
      const stoppedEv = events.find((e) => e.event === 'runner.stopped');
      assert.ok(abortingEv, 'must emit runner.aborting on drain timeout');
      assert.equal(abortingEv.reason, 'drain_timeout');
      assert.ok(stoppedEv, 'must emit runner.stopped');
      assert.equal(stoppedEv.escalatedToAbort, true);
      assert.equal((stoppedEv.abortedActors as string[]).length, 3);
      assert.deepEqual(stoppedEv.remainingActors, []);

      // Verify Kernel active turn locks were cleanly released for every aborted actor
      for (const id of hungIds) {
        const acq = await fx.client.request<AcquireTurnResult>({
          op: 'turn.acquire',
          actorId: id,
          turnId: `post-abort-check-${id}`,
        });
        assert.equal(acq.ok, true, `Kernel turn lock must be released for ${id}`);
        assert.equal(acq.priorRetry?.reason, 'drain_timeout');
        const outcome = fx.kernel.db.raw.prepare('SELECT outcome_class FROM release_turn_outcomes WHERE actor_id = ?').get(id);
        assert.equal(outcome?.outcome_class, 'user_abort');
        assert.deepEqual(acq.claimedInboxSeqs, [seqs.get(id)]);
        assert.equal(acq.attemptNum, 1, 'shutdown must not spend a retry');
        await fx.client.request({
          op: 'turn.release',
          actorId: id,
          turnId: `post-abort-check-${id}`,
          leaseEpoch: acq.leaseEpoch,
        });
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('5b. two-phase graceful drain Phase 2 (second SIGTERM fast-escalation): aborts immediately without waiting full drainGraceMs', async () => {
    const fx = await createKernelFixture('leaf-drain-phase2-sig2-');
    try {
      const hungIds = ['actor-sig2-1', 'actor-sig2-2', 'actor-sig2-3'];
      const seqs = await seedActorsWithMessages(fx.client, hungIds, 'hang-sig2');

      let inProvider = 0;
      let abortedCount = 0;
      const events: Array<Record<string, unknown>> = [];

      const hangingProvider: ModelProvider = {
        kind: 'mock',
        async generate(_req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
          inProvider += 1;
          try {
            await abortableDelay(30_000, signal);
            return makeOkResponse('never');
          } catch (err) {
            if (signal?.aborted) abortedCount += 1;
            throw err;
          } finally {
            inProvider -= 1;
          }
        },
      };

      const runner = await startRunnerLoop({
        runTurn: runFixtureTurn,
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-phase2-sig2',
        env: fx.env,
        mode: 'local',
        pollMs: 15,
        autoDispatch: true,
        maxConcurrency: 8,
        drainGraceMs: 10_000,
        abortGraceMs: 2000,
        provider: hangingProvider,
        emitLogs: false,
        onEvent: (ev) => events.push(ev),
      });

      await waitFor(() => inProvider === 3, 3000, '3 hung turns active');

      const stopT0 = Date.now();
      const firstStop = runner.stop('SIGTERM');
      await waitFor(() => runner.getSnapshot().state === 'draining', 1000, 'entered draining');
      await sleep(60);

      // Second SIGTERM during draining must escalate immediately to aborting!
      const secondStop = runner.stop('SIGTERM');
      await Promise.all([firstStop, secondStop]);
      const elapsedMs = Date.now() - stopT0;

      assert.ok(
        elapsedMs < 2000,
        `Second SIGTERM must fast-abort well before 10_000ms drainGraceMs, took ${elapsedMs}ms`,
      );
      assert.equal(abortedCount, 3);
      assert.equal(runner.getSnapshot().state, 'stopped');
      assert.equal(runner.getSnapshot().inFlightCount, 0);

      const abortingEv = events.find((e) => e.event === 'runner.aborting');
      assert.ok(abortingEv, 'must emit runner.aborting on second SIGTERM');
      assert.equal(abortingEv.reason, 'runner_sigterm');

      for (const id of hungIds) {
        const acq = await fx.client.request<AcquireTurnResult>({
          op: 'turn.acquire',
          actorId: id,
          turnId: `post-sig2-check-${id}`,
        });
        assert.equal(acq.ok, true, `Kernel turn lock must be released for ${id}`);
        assert.equal(acq.priorRetry?.reason, 'runner_sigterm');
        const outcome = fx.kernel.db.raw.prepare('SELECT outcome_class FROM release_turn_outcomes WHERE actor_id = ?').get(id);
        assert.equal(outcome?.outcome_class, 'user_abort');
        assert.deepEqual(acq.claimedInboxSeqs, [seqs.get(id)]);
        assert.equal(acq.attemptNum, 1, 'shutdown must not spend a retry');
        await fx.client.request({
          op: 'turn.release',
          actorId: id,
          turnId: `post-sig2-check-${id}`,
          leaseEpoch: acq.leaseEpoch,
        });
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('6. verifies CLI config defaults for 3 processes x 8 async slots (server) and 1 x 8 (local)', () => {
    const serverCfg = loadLeafUpConfig({ mode: 'server' }, {});
    assert.equal(serverCfg.runnerCount, 3);
    assert.equal(serverCfg.runnerMaxConcurrency, 8);
    assert.equal(serverCfg.processModel, 'multi');

    const localCfg = loadLeafUpConfig({ mode: 'local' }, {});
    assert.equal(localCfg.runnerCount, 1);
    assert.equal(localCfg.runnerMaxConcurrency, 8);
    assert.equal(localCfg.processModel, 'inline');

    const envOverrideCfg = loadLeafUpConfig(
      { mode: 'server' },
      { LEAF_RUNNER_POOL_SIZE: '4', LEAF_RUNNER_MAX_CONCURRENCY: '12' },
    );
    assert.equal(envOverrideCfg.runnerCount, 4);
    assert.equal(envOverrideCfg.runnerMaxConcurrency, 12);

    const clampedCfg = loadLeafUpConfig({ mode: 'server', runnerMaxConcurrency: 128 }, {});
    assert.equal(clampedCfg.runnerMaxConcurrency, 64);

    assert.throws(
      () => loadLeafUpConfig({ mode: 'server' }, { LEAF_RUNNER_MAX_CONCURRENCY: '0' }),
      /Invalid env LEAF_RUNNER_MAX_CONCURRENCY/,
    );
  });

  it('7. [P0 #1] RunnerSlotManager.awaitDrain awaits slow onAbortSlot promises (bounded by abortGraceMs) before resolving', async () => {
    // (a) Slow onAbortSlot (150ms) finishes BEFORE awaitDrain resolves and before execd.close(),
    // even when the in-flight slot settles immediately on abort.
    const mgr = new RunnerSlotManager(4);
    const timeline: string[] = [];
    let cancelCompleted = false;

    assert.equal(
      mgr.launch('actor-cancel-rpc', 's-cancel', async ({ abort }) => {
        try {
          await abortableDelay(30_000, abort.signal);
        } catch {
          timeline.push('slot_settled');
        }
      }),
      true,
    );

    const drainOpts = {
      drainGraceMs: 25,
      abortGraceMs: 1_500,
      onAbortSlot: async () => {
        await sleep(150);
        cancelCompleted = true;
        timeline.push('cancelDelegate_completed');
      },
    };

    mgr.beginDrain('SIGTERM', drainOpts);
    const res = await mgr.awaitDrain(drainOpts);
    timeline.push('execd_closed');

    assert.equal(res.escalatedToAbort, true);
    assert.deepEqual(res.abortedActors, ['actor-cancel-rpc']);
    assert.deepEqual(res.remainingActors, []);
    assert.equal(cancelCompleted, true, 'onAbortSlot must finish before awaitDrain resolves');
    assert.deepEqual(timeline, ['slot_settled', 'cancelDelegate_completed', 'execd_closed']);

    // (b) Hung onAbortSlot is still bounded by abortGraceMs and does not hang awaitDrain forever.
    const boundedMgr = new RunnerSlotManager(2);
    const hungCancel = deferred<void>();
    assert.equal(
      boundedMgr.launch('actor-cancel-hung', 's-cancel-hung', async ({ abort }) => {
        try {
          await abortableDelay(30_000, abort.signal);
        } catch {
          // Settle slot immediately while onAbortSlot remains pending
        }
      }),
      true,
    );

    const boundedOpts = {
      drainGraceMs: 10,
      abortGraceMs: 120,
      onAbortSlot: async () => {
        await hungCancel.promise;
      },
    };
    const t0 = Date.now();
    boundedMgr.beginDrain('SIGTERM', boundedOpts);
    const boundedRes = await boundedMgr.awaitDrain(boundedOpts);
    const elapsedMs = Date.now() - t0;
    hungCancel.resolve();

    assert.equal(boundedRes.escalatedToAbort, true);
    assert.equal(boundedMgr.state, 'stopped');
    assert.ok(elapsedMs >= 90, `Expected bounded wait near abortGraceMs (120ms), got ${elapsedMs}ms`);
    assert.ok(elapsedMs < 800, `Expected awaitDrain to respect abortGraceMs bound, took ${elapsedMs}ms`);
  });

  it('9. [P1 #2] launchActorTurn preserves TurnFailureFlags in onUnhandledError so quarantineActor is never called twice', async () => {
    const fx = await createKernelFixture('leaf-flags-hoist-');
    try {
      const fatalActorId = 'actor-fatal-400';
      const httpActorId = 'actor-http-503';
      await seedActorsWithMessages(fx.client, [fatalActorId, httpActorId], 'trigger-error');

      const quarantineCounts = new Map<string, number>();
      const origQuarantine = fx.kernel.server.scheduler.quarantineActor.bind(
        fx.kernel.server.scheduler,
      );
      fx.kernel.server.scheduler.quarantineActor = ((actorId, opts) => {
        quarantineCounts.set(actorId, (quarantineCounts.get(actorId) ?? 0) + 1);
        return origQuarantine(actorId, opts);
      }) as typeof fx.kernel.server.scheduler.quarantineActor;

      const events: Array<Record<string, unknown>> = [];
      const failingProvider: ModelProvider = {
        kind: 'mock',
        async generate(req: ModelRequest): Promise<ModelResponse> {
          const text = req.messages.map((m) => m.content).join('\n');
          if (text.includes(fatalActorId)) {
            throw new Error('HTTP 400 invalid_request_error: malformed tool_use');
          }
          throw new Error('HTTP 503 service_unavailable');
        },
      };

      const runner = await startRunnerLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-flags-hoist',
        env: fx.env,
        mode: 'local',
        pollMs: 15,
        autoDispatch: true,
        maxConcurrency: 4,
        provider: failingProvider,
        // Let guardedProvider's rethrown error escape directly into RunnerSlotManager's onUnhandledError
        runTurn: (async (cfg) => {
          await cfg.provider!.generate({
            model: 'mock/test',
            sessionId: cfg.sessionId,
            system: '',
            messages: [{ role: 'user', content: cfg.actorId }],
            tools: [],
          });
          throw new Error('unreachable');
        }) as Parameters<typeof startRunnerLoop>[0]['runTurn'],
        emitLogs: false,
        onEvent: (ev) => events.push(ev),
      });

      try {
        await waitFor(
          () =>
            events.some((e) => e.event === 'runner.turn' && e.actorId === fatalActorId) &&
            events.some((e) => e.event === 'runner.turn_error' && e.actorId === httpActorId),
          3000,
          'both failing actors processed via onUnhandledError',
        );
        await waitFor(() => runner.getSnapshot().inFlightCount === 0, 1500, 'slots settled');

        assert.equal(
          quarantineCounts.get(fatalActorId),
          1,
          'fatal 400 actor must be quarantined exactly once (circuitBrokenDuringTurn preserved)',
        );
        assert.equal(
          quarantineCounts.get(httpActorId),
          1,
          'HTTP 503 actor must be quarantined exactly once (quarantinedDuringTurn preserved)',
        );

        const fatalEv = events.find((e) => e.event === 'runner.turn' && e.actorId === fatalActorId);
        assert.equal(fatalEv?.circuitBroken, true);
      } finally {
        await runner.stop('TEST_DONE');
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('10. [P1 #3] stdin-initiated drain ignores immediate paired <250ms SIGTERM while subsequent or >250ms SIGTERM escalates to Phase 2', async () => {
    // (a) Deterministic unit verification of createShutdownEscalationController
    let fakeNow = 10_000;
    const calls: string[] = [];
    const ctrl = createShutdownEscalationController({
      onStop: (sig) => calls.push(sig),
      now: () => fakeNow,
    });

    ctrl.onInitialShutdown('supervisor_shutdown');
    assert.deepEqual(calls, ['supervisor_shutdown']);

    // Paired SIGTERM from sendGracefulShutdown within <250ms is ignored (Phase 1 NOT skipped)
    fakeNow += 20;
    assert.equal(ctrl.onEscalationSignal('SIGTERM'), false);
    assert.deepEqual(calls, ['supervisor_shutdown']);

    // A subsequent SIGTERM escalates immediately even within 250ms
    fakeNow += 30;
    assert.equal(ctrl.onEscalationSignal('SIGTERM'), true);
    assert.deepEqual(calls, ['supervisor_shutdown', 'SIGTERM']);

    // Pure stdin shutdown followed by SIGTERM after >250ms escalates directly to Phase 2
    const callsAfterGrace: string[] = [];
    let fakeNow2 = 20_000;
    const ctrlAfterGrace = createShutdownEscalationController({
      onStop: (sig) => callsAfterGrace.push(sig),
      now: () => fakeNow2,
    });
    ctrlAfterGrace.onInitialShutdown('stdin_shutdown');
    fakeNow2 += PAIRED_STDIN_SIGTERM_GRACE_MS + 10;
    assert.equal(ctrlAfterGrace.onEscalationSignal('SIGTERM'), true);
    assert.deepEqual(callsAfterGrace, ['stdin_shutdown', 'SIGTERM']);

    // SIGTERM-initiated drain escalates immediately on a second SIGTERM (<250ms)
    const callsSigTerm: string[] = [];
    let fakeNow3 = 30_000;
    const ctrlSigTerm = createShutdownEscalationController({
      onStop: (sig) => callsSigTerm.push(sig),
      now: () => fakeNow3,
    });
    ctrlSigTerm.onInitialShutdown('SIGTERM');
    fakeNow3 += 10;
    assert.equal(ctrlSigTerm.onEscalationSignal('SIGTERM'), true);
    assert.deepEqual(callsSigTerm, ['SIGTERM', 'SIGTERM']);

    // (b) Live integration against startRunnerLoop + real KernelServer:
    // stdin shutdown -> paired SIGTERM (<250ms) keeps Phase 1 draining -> SIGTERM >250ms escalates to Phase 2 abort.
    const fx = await createKernelFixture('leaf-stdin-escalate-');
    try {
      await seedActorsWithMessages(fx.client, ['actor-stdin-hung'], 'hang-stdin');
      let inProvider = 0;
      let abortedCount = 0;
      const events: Array<Record<string, unknown>> = [];

      const hangingProvider: ModelProvider = {
        kind: 'mock',
        async generate(_req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
          inProvider += 1;
          try {
            await abortableDelay(30_000, signal);
            return makeOkResponse('never');
          } catch (err) {
            if (signal?.aborted) abortedCount += 1;
            throw err;
          } finally {
            inProvider -= 1;
          }
        },
      };

      const runner = await startRunnerLoop({
        runTurn: runFixtureTurn,
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-stdin-escalate',
        env: fx.env,
        mode: 'local',
        pollMs: 15,
        autoDispatch: true,
        maxConcurrency: 4,
        drainGraceMs: 10_000,
        abortGraceMs: 2_000,
        provider: hangingProvider,
        emitLogs: false,
        onEvent: (ev) => events.push(ev),
      });

      await waitFor(() => inProvider === 1, 3000, 'hung turn active');

      const liveEscalation = createShutdownEscalationController({
        onStop: (sig) => {
          void runner.stop(sig);
        },
      });

      const t0 = Date.now();
      liveEscalation.onInitialShutdown('supervisor_shutdown');
      await waitFor(() => runner.getSnapshot().state === 'draining', 1000, 'entered draining');

      // Immediate paired SIGTERM (<250ms) must NOT skip Phase 1
      assert.equal(liveEscalation.onEscalationSignal('SIGTERM'), false);
      await sleep(80);
      assert.equal(runner.getSnapshot().state, 'draining', 'Phase 1 must remain draining after paired SIGTERM');
      assert.equal(abortedCount, 0, 'paired SIGTERM must not abort active turn');

      // Wait past 250ms grace window and send SIGTERM -> must escalate to Phase 2 abort immediately
      const remaining = Math.max(0, PAIRED_STDIN_SIGTERM_GRACE_MS + 20 - (Date.now() - t0));
      if (remaining > 0) await sleep(remaining);
      assert.equal(liveEscalation.onEscalationSignal('SIGTERM'), true);

      await runner.done;
      const elapsedMs = Date.now() - t0;

      assert.ok(elapsedMs < 2500, `Expected Phase 2 escalation well before 10_000ms drainGraceMs, took ${elapsedMs}ms`);
      assert.equal(abortedCount, 1);
      assert.equal(runner.getSnapshot().state, 'stopped');
      const abortingEv = events.find((e) => e.event === 'runner.aborting');
      assert.ok(abortingEv, 'must emit runner.aborting after >250ms SIGTERM');
      assert.equal(abortingEv.reason, 'runner_sigterm');
    } finally {
      await fx.cleanup();
    }
  });

  it('11. wires shared RuntimeRegistry with LEAF_RUNNER_MAX_CONCURRENCY=10, redacted telemetry, and fail-closed startup on proxy collision', async () => {
    const fx = await createKernelFixture('leaf-daemon-rt-');
    try {
      const workDir = path.dirname(fx.dbPath);
      const seedA = path.join(workDir, 'seed-a');
      const seedB = path.join(workDir, 'seed-b');
      fs.mkdirSync(seedA, { recursive: true });
      fs.mkdirSync(seedB, { recursive: true });
      const baseCleanEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, LEAF_DATA_DIR: workDir };

      const events: Array<Record<string, unknown>> = [];
      const runner = await startRunnerLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-rt-10',
        mode: 'local',
        pollMs: 25,
        autoDispatch: false,
        emitLogs: false,
        onEvent: (ev) => events.push(ev),
        env: {
          ...baseCleanEnv,
          LEAF_RUNNER_MAX_CONCURRENCY: '10',
          LEAF_RUNTIME_POLICY: 'sticky-hrw',
          LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
            { id: 'rt-a', seedHomeDir: seedA, upstreamProxyUrl: 'http://user:TOP_SECRET_A@127.0.0.1:18701', maxConcurrency: 5 },
            { id: 'rt-b', seedHomeDir: seedB, upstreamProxyUrl: 'http://user:TOP_SECRET_B@127.0.0.1:18702', maxConcurrency: 5 },
          ]),
        },
      });
      try {
        assert.equal(runner.maxConcurrency, 10);
        const rtReady = events.find((e) => e.event === 'runner.runtime_registry.ready');
        assert.ok(rtReady, 'expected runner.runtime_registry.ready telemetry event');
        const serialized = JSON.stringify(events);
        assert.doesNotMatch(serialized, /TOP_SECRET_A|TOP_SECRET_B|18701|18702|seed-a|seed-b/);
      } finally {
        await runner.stop('SIGTERM');
      }

      // Default maxAccountsPerProxy=2: 2 accounts sharing 1 proxy stay active with non-blocking warning (zero quarantine)
      const sharedEvents: Array<Record<string, unknown>> = [];
      const sharedProxyRunner = await startRunnerLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-rt-shared-ok',
        mode: 'local',
        autoDispatch: false,
        emitLogs: false,
        onEvent: (ev) => sharedEvents.push(ev),
        env: {
          ...baseCleanEnv,
          LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
            { id: 'rt-a', seedHomeDir: seedA, upstreamProxyUrl: 'http://user:SECRET_Q@127.0.0.1:18799' },
            { id: 'acct-shared', seedHomeDir: seedB, upstreamProxyUrl: 'http://user:SECRET_Q@127.0.0.1:18799' },
          ]),
        },
      });
      try {
        assert.equal(sharedEvents.find((e) => e.event === 'runner.runtime_isolation_quarantined'), undefined);
        const wEv = sharedEvents.find((e) => e.event === 'runner.runtime_isolation_warning');
        assert.ok(wEv, 'expected runner.runtime_isolation_warning for 2 accounts sharing 1 proxy');
        assert.equal(wEv.code, 'egress_proxy_shared');
        assert.equal(wEv.maxAccountsPerProxy, 2);
        assert.deepEqual(wEv.acceptedIds, ['rt-a', 'acct-shared']);
        assert.doesNotMatch(JSON.stringify(sharedEvents), /SECRET_Q|18799/);
      } finally {
        await sharedProxyRunner.stop('SIGTERM');
      }

      // 3 accounts on 1 proxy under default maxAccountsPerProxy=2: keeps first 2 active + warns, quarantines 3rd
      const seedC = path.join(workDir, 'seed-c');
      fs.mkdirSync(seedC, { recursive: true });
      const excessEvents: Array<Record<string, unknown>> = [];
      const excessRunner = await startRunnerLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-rt-excess',
        mode: 'local',
        autoDispatch: false,
        emitLogs: false,
        onEvent: (ev) => excessEvents.push(ev),
        env: {
          ...baseCleanEnv,
          LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
            { id: 'rt-a', seedHomeDir: seedA, upstreamProxyUrl: 'http://user:SECRET_Q@127.0.0.1:18799' },
            { id: 'acct-shared', seedHomeDir: seedB, upstreamProxyUrl: 'http://user:SECRET_Q@127.0.0.1:18799' },
            { id: 'rt-c', seedHomeDir: seedC, upstreamProxyUrl: 'http://user:SECRET_Q@127.0.0.1:18799' },
          ]),
        },
      });
      try {
        const wEv = excessEvents.find((e) => e.event === 'runner.runtime_isolation_warning');
        const qEv = excessEvents.find((e) => e.event === 'runner.runtime_isolation_quarantined');
        assert.ok(wEv, 'expected runner.runtime_isolation_warning for surviving shared pair');
        assert.ok(qEv, 'expected runner.runtime_isolation_quarantined for 3rd account');
        assert.deepEqual(qEv.acceptedIds, ['rt-a', 'acct-shared']);
        assert.equal((qEv.quarantined as Array<{ runtimeId: string }>)[0]?.runtimeId, 'rt-c');
        assert.doesNotMatch(JSON.stringify(excessEvents), /SECRET_Q|18799/);
      } finally {
        await excessRunner.stop('SIGTERM');
      }

      // LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY=1 preserves strict 1:1 quarantine behavior without self-bricking daemon
      const quarantineEvents: Array<Record<string, unknown>> = [];
      const failSafeRunner = await startRunnerLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-rt-quarantine',
        mode: 'local',
        autoDispatch: false,
        emitLogs: false,
        onEvent: (ev) => quarantineEvents.push(ev),
        env: {
          ...baseCleanEnv,
          LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: '1',
          LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
            { id: 'rt-a', seedHomeDir: seedA, upstreamProxyUrl: 'http://user:SECRET_Q@127.0.0.1:18799' },
            { id: 'rt-b', seedHomeDir: seedB, upstreamProxyUrl: 'http://user:SECRET_Q@127.0.0.1:18799' },
          ]),
        },
      });
      try {
        const qEv = quarantineEvents.find((e) => e.event === 'runner.runtime_isolation_quarantined');
        assert.ok(qEv, 'expected runner.runtime_isolation_quarantined critical event');
        assert.equal(quarantineEvents.find((e) => e.event === 'runner.runtime_isolation_warning'), undefined);
        assert.deepEqual(qEv.acceptedIds, ['rt-a']);
        assert.equal((qEv.quarantined as Array<{ runtimeId: string }>)[0]?.runtimeId, 'rt-b');
        assert.doesNotMatch(JSON.stringify(quarantineEvents), /SECRET_Q|18799/);
      } finally {
        await failSafeRunner.stop('SIGTERM');
      }

      // policy.json runtimePolicy.maxAccountsPerProxy=1 overrides default=2,
      // and hot-editing maxAccountsPerProxy on disk emits warn restartRequired without resetting selector policy
      const policyPath = path.join(workDir, 'policy-max1.json');
      fs.writeFileSync(
        policyPath,
        JSON.stringify({ schemaVersion: 1, runtimePolicy: { selector: 'sticky-hrw', maxAccountsPerProxy: 1 } }),
        'utf8',
      );
      const policyEvents: Array<Record<string, unknown>> = [];
      const policyRunner = await startRunnerLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        policyFilePath: policyPath,
        runnerId: 'runner-rt-policy-max1',
        mode: 'local',
        pollMs: 25,
        autoDispatch: false,
        emitLogs: false,
        onEvent: (ev) => policyEvents.push(ev),
        env: {
          ...baseCleanEnv,
          LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
            { id: 'rt-a', seedHomeDir: seedA, upstreamProxyUrl: 'http://127.0.0.1:18799' },
            { id: 'rt-b', seedHomeDir: seedB, upstreamProxyUrl: 'http://127.0.0.1:18799' },
          ]),
        },
      });
      try {
        const qEv = policyEvents.find((e) => e.event === 'runner.runtime_isolation_quarantined');
        assert.ok(qEv, 'expected policy.json runtimePolicy.maxAccountsPerProxy=1 to quarantine 2nd account');
        assert.deepEqual(qEv.acceptedIds, ['rt-a']);
        assert.equal((qEv.quarantined as Array<{ runtimeId: string }>)[0]?.runtimeId, 'rt-b');

        // Edit only maxAccountsPerProxy in policy.json: must emit warn with restartRequired=true and NOT reload selector
        await sleep(20);
        fs.writeFileSync(
          policyPath,
          JSON.stringify({ schemaVersion: 1, runtimePolicy: { selector: 'sticky-hrw', maxAccountsPerProxy: 3 } }),
          'utf8',
        );
        await waitFor(
          () => policyEvents.some((e) => e.event === 'runner.policy.restart_required'),
          1500,
          'restart_required warning for maxAccountsPerProxy edit',
        );
        const restartEv = policyEvents.find((e) => e.event === 'runner.policy.restart_required');
        assert.equal(restartEv?.level, 'warn');
        assert.equal(restartEv?.restartRequired, true);
        assert.equal(restartEv?.field, 'runtimePolicy.maxAccountsPerProxy');
        assert.equal(restartEv?.previous, 1);
        assert.equal(restartEv?.next, 3);
        assert.equal(
          policyEvents.find((e) => e.event === 'runner.policy.reloaded' && e.field === 'runtimePolicy'),
          undefined,
          'editing maxAccountsPerProxy alone must not reload selector policy',
        );
      } finally {
        await policyRunner.stop('SIGTERM');
      }

      // P1-2 unit & daemon check: LEAF_RUNTIME_STRICT_ISOLATION=1 fails closed to 1 on invalid LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY
      assert.equal(
        resolveRunnerMaxAccountsPerProxy({ LEAF_RUNTIME_STRICT_ISOLATION: '1', LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: 'NaN' }),
        1,
      );
      assert.equal(
        resolveRunnerMaxAccountsPerProxy({ LEAF_RUNTIME_STRICT_ISOLATION: '1', LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: 'abc' }),
        1,
      );
      assert.equal(
        resolveRunnerMaxAccountsPerProxy({ LEAF_RUNTIME_STRICT_ISOLATION: '1', LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: '1.5' }),
        1,
      );
      assert.equal(
        resolveRunnerMaxAccountsPerProxy({ LEAF_RUNTIME_STRICT_ISOLATION: '1', LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: '2' }),
        2,
      );

      // Strict mode (LEAF_RUNTIME_STRICT_ISOLATION=1) fails closed before daemon enters loop (both default and invalid env)
      for (const strictEnv of [
        { LEAF_RUNTIME_STRICT_ISOLATION: '1' },
        { LEAF_RUNTIME_STRICT_ISOLATION: '1', LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: 'NaN' },
      ]) {
        await assert.rejects(
          () =>
            startRunnerLoop({
              dbPath: fx.dbPath,
              tracesDir: fx.tracesDir,
              socketPath: fx.socketPath,
              runnerId: 'runner-rt-bad',
              mode: 'local',
              autoDispatch: false,
              emitLogs: false,
              env: {
                ...baseCleanEnv,
                ...strictEnv,
                LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
                  { id: 'rt-a', seedHomeDir: seedA, upstreamProxyUrl: 'http://127.0.0.1:18799' },
                  { id: 'rt-b', seedHomeDir: seedB, upstreamProxyUrl: 'http://127.0.0.1:18799' },
                ]),
              },
            }),
          /share the same normalized upstreamProxyUrl/,
        );
      }

      // P2-2: LEAF_RUNTIME_STRICT_ISOLATION=1 + explicit maxAccountsPerProxy=2 still emits egress_proxy_shared warning
      const strictWarnEvents: Array<Record<string, unknown>> = [];
      const strictWarnRunner = await startRunnerLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-rt-strict-warn',
        mode: 'local',
        autoDispatch: false,
        emitLogs: false,
        onEvent: (ev) => strictWarnEvents.push(ev),
        env: {
          ...baseCleanEnv,
          LEAF_RUNTIME_STRICT_ISOLATION: '1',
          LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: '2',
          LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
            { id: 'rt-a', seedHomeDir: seedA, upstreamProxyUrl: 'http://user:SECRET_S@127.0.0.1:18799' },
            { id: 'acct-shared', seedHomeDir: seedB, upstreamProxyUrl: 'http://user:SECRET_S@127.0.0.1:18799' },
          ]),
        },
      });
      try {
        const wEv = strictWarnEvents.find((e) => e.event === 'runner.runtime_isolation_warning');
        assert.ok(wEv, 'expected egress_proxy_shared warning under strictIsolation=1 with maxAccountsPerProxy=2');
        assert.equal(wEv.code, 'egress_proxy_shared');
        assert.equal(wEv.maxAccountsPerProxy, 2);
        assert.equal(strictWarnEvents.find((e) => e.event === 'runner.runtime_isolation_quarantined'), undefined);
        assert.doesNotMatch(JSON.stringify(strictWarnEvents), /SECRET_S|18799/);
      } finally {
        await strictWarnRunner.stop('SIGTERM');
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('setDispatchPaused(true) lets in-flight turns finish cleanly while blocking new claims until resumed', async () => {
    const fx = await createKernelFixture('leaf-i5177-pause-claims-');
    const firstEntered = deferred<void>();
    const releaseFirst = deferred<void>();
    const startedActors: string[] = [];
    const completedActors: string[] = [];

    const provider: ModelProvider = {
      kind: 'mock',
      async generate(req: ModelRequest): Promise<ModelResponse> {
        const text = JSON.stringify(req.messages);
        const actor = text.includes('msg-first') ? 'actor-a' : 'actor-b';
        startedActors.push(actor);
        if (actor === 'actor-a') {
          firstEntered.resolve();
          await releaseFirst.promise;
        }
        completedActors.push(actor);
        return makeOkResponse(`done:${actor}`);
      },
    };

    try {
      await seedActorsWithMessages(fx.client, ['actor-a'], 'msg-first');
      const runner = await startRunnerLoop({
        runTurn: runFixtureTurn,
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        runnerId: 'runner-i5177-pause',
        mode: 'local',
        pollMs: 20,
        maxConcurrency: 2,
        autoDispatch: true,
        provider,
        emitLogs: false,
        env: { HOME: fx.dir, PATH: process.env.PATH ?? '' },
      });

      try {
        await firstEntered.promise;
        const liveSnap = runner.getSnapshot();
        assert.equal(liveSnap.inFlightCount, 1);
        assert.equal(liveSnap.pid, process.pid);
        assert.ok(liveSnap.memory.rssBytes > 0, 'runner snapshot must report positive rssBytes');
        assert.ok(liveSnap.memory.heapUsedBytes > 0, 'runner snapshot must report positive heapUsedBytes');
        assert.equal(liveSnap.eventLoopDelay.enabled, true, 'runner snapshot must report active eventLoopDelay');
        assert.equal(typeof liveSnap.activeWarmSessions, 'number');
        assert.ok(liveSnap.activeWarmSessions >= 0);

        const runFilesDuringRun = fs.existsSync(path.join(fx.dir, 'run'))
          ? fs.readdirSync(path.join(fx.dir, 'run')).filter((f) => f.startsWith('runner-diag-') && f.endsWith('.json'))
          : [];
        assert.equal(runFilesDuringRun.length, 1, 'runner must publish a passive diagnostics sidecar while running');

        // Pause new claims while actor-a is in-flight
        runner.setDispatchPaused(true, 'update_drain');
        assert.equal(runner.isDispatchPaused(), true);

        // Enqueue a second actor while paused
        await seedActorsWithMessages(fx.client, ['actor-b'], 'msg-second');
        await sleep(150);
        assert.deepEqual(startedActors, ['actor-a']);

        // Let actor-a finish cleanly; actor-b must STILL remain unclaimed while paused
        releaseFirst.resolve();
        await waitFor(() => runner.getSnapshot().inFlightCount === 0, 5_000, 'inFlightCount === 0');
        assert.deepEqual(completedActors, ['actor-a']);
        await sleep(150);
        assert.deepEqual(startedActors, ['actor-a']);

        // Resume dispatch -> actor-b is claimed and completes immediately
        runner.setDispatchPaused(false);
        assert.equal(runner.isDispatchPaused(), false);
        await waitFor(() => completedActors.includes('actor-b'), 5_000, 'actor-b completed');
        assert.deepEqual(startedActors, ['actor-a', 'actor-b']);
      } finally {
        releaseFirst.resolve();
        await runner.stop('SIGTERM');
      }
      const runFilesAfterStop = fs.existsSync(path.join(fx.dir, 'run'))
        ? fs.readdirSync(path.join(fx.dir, 'run')).filter((f) => f.startsWith('runner-diag-') && f.endsWith('.json'))
        : [];
      assert.equal(runFilesAfterStop.length, 0, 'runner must unlink diagnostics sidecar on stop');
    } finally {
      await fx.cleanup();
    }
  });
});
