import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCtxMain } from '../../cli/src/ctx/index.ts';
import { createExecdClient } from '../../execd/src/index.ts';
import { cancelDaemonDelegateOrActor } from '../../execd/src/tools/daemon-tool-handler.ts';
import {
  AgyStreamJsonDriver,
  OarClaudeDriver,
  OarCodexDriver,
  createHarnessDriverRegistry,
  createHarnessSession,
  HarnessDriverRegistry,
  MockHarnessDriver,
} from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../platform/src/index.ts';
import { ReadOnlyLocalStore, queryRunningRetries } from '../../store/src/index.ts';
import { BoundaryClient, LiveEventPublisher } from '../src/boundary-client.ts';
import {
  createHarnessContextGuard,
  CTX_POST_END_CUTOFF_REASON,
} from '../src/harness-context-guard.ts';
import { buildAgyContinuityHistory } from '../src/harness-session-continuity.ts';
import {
  ApiHarnessDriver,
  classifyReleaseTurnOutcome,
  classifyTurnErrorCode,
  isNonRetryableInterruptReason,
  isRetryableNon429Failure,
  isUserStopInterruptReason,
  resolveTurnRetryPolicy,
  runAgyCliTurn,
  runDelegateTurn,
  runTurnLoop,
  type AgyCliProcessExecutor,
  type DelegateExecutor,
} from '../src/index.ts';
import { finishToolCall, startToolCall } from '../src/pi-core/calls.ts';
import { clearEmittedCompactHints } from '../src/pi-core/compact.ts';
import { buildPiStreamResponse, type ModelProvider, type ModelRequest } from '../src/pi-core/provider-adapter.ts';
import type { ToolExecutorBridge } from '../src/tools/executor-bridge.ts';
import { startTurnHeartbeat } from '../src/turn-heartbeat.ts';
import { computeTurnRetryAndDrainDisposition } from '../src/turn-settlement-core.ts';
import { PersistentWorkerLifecycleManager } from '../src/worker-lifecycle.ts';
import { waitFor } from './helpers/async.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { makeTmpDir, makeTmpDir as makeTempDir } from './helpers/tmp.ts';

async function createRealKernelEnv(prefix: string) {
  const tmpDir = makeTmpDir(prefix);
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const socketPath = path.join(tmpDir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });
  const kdb = openKernelDb(dbPath);
  const server = new KernelServer(kdb, {
    socketPath,
    tracesDir,
    groupCommitMs: 1,
    idleSweepIntervalMs: 0,
  });
  await server.start();
  const kClient = new KernelClient(socketPath);
  await kClient.connect();
  const client = new BoundaryClient(socketPath);
  await client.connect();
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  const cleanup = async () => {
    store.close();
    await client.close().catch(() => {});
    await kClient.close().catch(() => {});
    await server.close().catch(() => {});
    kdb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return {
    tmpDir,
    dbPath,
    tracesDir,
    socketPath,
    sockPath: socketPath,
    kdb,
    server,
    kClient,
    kc: kClient,
    client,
    store,
    cleanup,
    close: cleanup,
  };
}

const createKernelHarness = createRealKernelEnv;

const ALL_USER_STOP_REASONS = [
  'panic_stop',
  'panic_stop:hotkey',
  'panic_stop:menubar',
  'panic_stop:panel',
  'panic_stop:mouse_takeover',
  'panic_stop:remote',
  'owner_stop',
  'owner_stopped',
  'user_stop',
  'owner_stop_preview',
  'owner_stop_worker',
  'stopped',
  'cancelled',
  'canceled',
  'aborted',
] as const;

it('only an explicit shutdown reason signals runner SIGTERM', async (t) => {
  const dir = makeTmpDir('leaf-i4751-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'state.db');
  openKernelDb(dbPath).close();
  for (const [signal, reason] of [
    [AbortSignal.abort(), 'turn_cancelled'],
    [AbortSignal.abort('runner_sigterm'), 'runner_sigterm'],
    [AbortSignal.abort('credential_revoked'), 'credential_revoked'],
  ] as const) {
    const summary = await runTurnLoop({
      dbPath, tracesDir: dir, socketPath: path.join(dir, 'kernel.sock'),
      actorId: 'worker', sessionId: 'cancel', externalSignal: signal,
    });
    assert.equal(summary.status, 'interrupted');
    assert.equal(summary.reason, reason);
  }
});

describe('user/Owner stop reasons are non-retryable and drain claimed trigger inbox', () => {
  it('1. classifies every user/Owner stop reason as non-retryable user_abort while preserving transient & preemption distinctions', () => {
    for (const reason of ALL_USER_STOP_REASONS) {
      assert.equal(isUserStopInterruptReason(reason), true, `expected isUserStopInterruptReason(${reason})=true`);
      assert.equal(isUserStopInterruptReason(` ${reason.toUpperCase()} `), true, `case/trim parity for ${reason}`);
      assert.equal(isNonRetryableInterruptReason(reason), true, `expected isNonRetryableInterruptReason(${reason})=true`);
      assert.equal(
        isRetryableNon429Failure({
          accountFatal: null,
          isQuotaOrRateLimit: false,
          effectiveInterrupted: true,
          interruptReason: reason,
          reason,
          effectiveTimedOut: false,
          exitCode: null,
          actorStatus: 'running',
        }),
        false,
        `expected isRetryableNon429Failure(${reason})=false`,
      );
      assert.equal(
        classifyTurnErrorCode({
          mode: 'harness',
          rawCli: 'agy',
          aborted: true,
          timedOut: false,
          interruptReason: reason,
          reason,
        }),
        'user_abort',
        `expected user_abort errorCode for ${reason}`,
      );
      assert.deepEqual(
        classifyReleaseTurnOutcome({ status: 'interrupted', aborted: true, reason }),
        { outcomeClass: 'user_abort', failureKind: 'cancelled' },
      );
      assert.deepEqual(
        classifyReleaseTurnOutcome({ status: 'failed', exitCode: 1, reason }),
        { outcomeClass: 'user_abort', failureKind: 'cancelled' },
      );
    }

    // Preemption & actor-kill reasons are NOT user stop reasons (preserve their distinct drain rules)
    for (const nonUserStop of ['inbox_interrupt', 'user_input_interrupt', 'killed', 'actor_killed', 'actor_closed', 'runner_sigterm'] as const) {
      assert.equal(isUserStopInterruptReason(nonUserStop), false, `expected isUserStopInterruptReason(${nonUserStop})=false`);
    }

    // Transient interrupts remain retryable
    for (const transient of ['runner_sigterm', 'execd_disconnected', 'upstream_disconnect'] as const) {
      assert.equal(isNonRetryableInterruptReason(transient), false);
      assert.equal(
        isRetryableNon429Failure({
          accountFatal: null,
          isQuotaOrRateLimit: false,
          effectiveInterrupted: true,
          interruptReason: transient,
          reason: transient,
          effectiveTimedOut: false,
          exitCode: null,
          actorStatus: 'running',
        }),
        true,
        `expected transient interrupt ${transient} to stay retryable`,
      );
    }
  });

  it('2. computeTurnRetryAndDrainDisposition yields willRetry=false, retryAfterMs=undefined, preserveInbox=false for all user stop reasons', () => {
    const dir = makeTmpDir('leaf-i3839-disp-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, model, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('root', 'root', 'Master', null, 'running', 'agy-cli/gemini-2.5-pro', 10_000, 0, now);
    const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      const actor = ro.actors.get('root')!;
      const retryPolicy = resolveTurnRetryPolicy({ maxAttempts: 3, backoffMs: [5_000, 15_000, 45_000] });
      const inboxItem = {
        seq: 101,
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        refId: null,
        payload: { text: 'Long running task' },
        readUrgency: 'now',
        deliverAt: now,
        dedupKey: null,
        drainedAt: null,
        createdAt: now,
      };

      for (const reason of ALL_USER_STOP_REASONS) {
        for (const isNonRetryableStop of [false, true] as const) {
          const disp = computeTurnRetryAndDrainDisposition({
            store: ro,
            actor,
            peekedInbox: [inboxItem],
            pendingDrainSeqs: [inboxItem.seq],
            retryPolicy,
            priorRetry: null,
            currentAttempt: 1,
            recoverySource: 'harness_turn',
            isQuotaOrRateLimit: false,
            effectiveInterrupted: true,
            interruptReason: reason,
            aborted: true,
            effectiveTimedOut: false,
            exitCode: null,
            turnSucceeded: false,
            reason,
            hadProgress: false,
            isNonRetryableStop,
          });
          assert.equal(disp.retryableFailure, false, `${reason} (flag=${isNonRetryableStop}) must not be retryable`);
          assert.equal(disp.willRetry, false, `${reason} (flag=${isNonRetryableStop}) must not retry`);
          assert.equal(disp.retryAfterMs, undefined, `${reason} (flag=${isNonRetryableStop}) must not schedule 5s backoff`);
          assert.equal(disp.preserveInbox, false, `${reason} (flag=${isNonRetryableStop}) must drain trigger inbox`);
          assert.deepEqual(disp.effectiveDrainInboxSeqs, [inboxItem.seq], `${reason} must drain seq 101`);
          assert.equal(disp.retryExhaustedAlert, undefined, `${reason} must not emit retry alert`);
        }
      }

      // Contrast: inbox_interrupt still preserves inbox (zero-loss preemption)
      const preemptDisp = computeTurnRetryAndDrainDisposition({
        store: ro,
        actor,
        peekedInbox: [inboxItem],
        pendingDrainSeqs: [inboxItem.seq],
        retryPolicy,
        priorRetry: null,
        currentAttempt: 1,
        recoverySource: 'harness_turn',
        isQuotaOrRateLimit: false,
        effectiveInterrupted: true,
        interruptReason: 'inbox_interrupt',
        aborted: true,
        effectiveTimedOut: false,
        exitCode: null,
        turnSucceeded: false,
        reason: 'inbox_interrupt',
        hadProgress: false,
        isNonRetryableStop: true,
      });
      assert.equal(preemptDisp.willRetry, false);
      assert.equal(preemptDisp.preserveInbox, true);
      assert.equal(preemptDisp.effectiveDrainInboxSeqs, undefined);

      // A shutdown keeps the inbox ready for the next runner without a cooldown.
      const transientDisp = computeTurnRetryAndDrainDisposition({
        store: ro,
        actor,
        peekedInbox: [inboxItem],
        pendingDrainSeqs: [inboxItem.seq],
        retryPolicy,
        priorRetry: null,
        currentAttempt: 1,
        recoverySource: 'harness_turn',
        isQuotaOrRateLimit: false,
        effectiveInterrupted: true,
        interruptReason: 'runner_sigterm',
        aborted: true,
        effectiveTimedOut: false,
        exitCode: null,
        turnSucceeded: false,
        reason: 'runner_sigterm',
        hadProgress: false,
      });
      assert.equal(transientDisp.retryableFailure, true);
      assert.equal(transientDisp.willRetry, true);
      assert.equal(transientDisp.retryAfterMs, undefined);
      assert.equal(transientDisp.preserveInbox, true);
      assert.equal(transientDisp.effectiveDrainInboxSeqs, undefined);
    } finally {
      ro.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. harness runTurnLoop: all stop reasons settle cleanly without retry backoff, drain inbox, and never auto-revive', async () => {
    const dir = makeTmpDir('leaf-i3839-harness-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });

      const testedReasons = [
        'panic_stop:hotkey',
        'owner_stop',
        'owner_stopped',
        'user_stop',
        'owner_stop_preview',
        'owner_stop_worker',
        'stopped',
        'cancelled',
        'aborted',
      ] as const;

      for (const reason of testedReasons) {
        const msg = await admin.postInbox({
          targetActorId: 'root',
          senderId: 'user',
          kind: 'user_message',
          readUrgency: 'now',
          payload: { text: `Run task stopped by ${reason}` },
        });

        let startedResolve!: () => void;
        const started = new Promise<void>((r) => {
          startedResolve = r;
        });

        const executor: AgyCliProcessExecutor = async (req) => {
          req.onEvent({ type: 'text_delta', text: `Partial work before ${reason}`, ts: Date.now() });
          startedResolve();
          await new Promise<void>((resolve) => {
            if (req.signal?.aborted) {
              resolve();
              return;
            }
            req.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: '', durationMs: 12 };
        };

        const turnPromise = runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'root',
          sessionId: `sess-stop-${reason}`,
          runtimeMode: 'agy-cli',
          agyCliExecutor: executor,
          retryMaxAttempts: 3,
          retryBackoffMs: [5_000, 15_000, 45_000],
        });

        await started;
        await admin.request({ op: 'actor.interrupt', actorId: 'root', reason });

        const summary = await turnPromise;
        assert.equal(summary.status, 'interrupted', `${reason}: expected interrupted status`);
        assert.equal(summary.reason, reason, `${reason}: expected exact interrupt reason`);
        assert.equal(summary.retryAfterMs, undefined, `${reason}: must NEVER set 5000ms retryAfterMs`);
        assert.equal(summary.retryAttempt, undefined, `${reason}: must NEVER enter retry attempts`);
        assert.equal(summary.retryMaxAttempts, undefined, `${reason}: must NEVER set retryMaxAttempts`);
        assert.equal(summary.retryExhausted, undefined, `${reason}: must NEVER mark retryExhausted`);
        assert.deepEqual(
          summary.drainedInboxSeqs,
          [msg.inboxSeq],
          `${reason}: must drain claimed trigger message so task cannot revive`,
        );

        const undrained = db.raw
          .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'root' AND drained_at IS NULL`)
          .all() as Array<{ seq: number }>;
        assert.deepEqual(undrained, [], `${reason}: SQLite inbox must have zero undrained rows`);

        const msgRow = db.raw
          .prepare(
            `SELECT meta FROM messages_meta
             WHERE actor_id = 'root' AND role = 'assistant'
             ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get() as { meta: string } | undefined;
        assert.ok(msgRow, `${reason}: assistant message must be persisted`);
        const meta = JSON.parse(msgRow.meta) as Record<string, unknown>;
        assert.notEqual(meta.failed, true, `${reason}: must not set meta.failed=true`);
        assert.equal(meta.aborted, true, `${reason}: must set meta.aborted=true`);
        assert.equal(meta.turnRetry, undefined, `${reason}: must not persist meta.turnRetry`);
        assert.equal(meta.errorCode, 'user_abort', `${reason}: must classify errorCode as user_abort`);

        // Immediate follow-up poll MUST see empty inbox (never re-runs stopped work)
        const followUp = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'root',
          sessionId: `sess-after-${reason}`,
          runtimeMode: 'agy-cli',
          agyCliExecutor: async () => {
            throw new Error(`executor must not be invoked after ${reason}`);
          },
        });
        assert.equal(followUp.status, 'idle', `${reason}: follow-up turn must remain idle`);
        assert.equal(followUp.reason, 'inbox_empty', `${reason}: follow-up turn must see inbox_empty`);
      }

      const alertCount = db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE kind = 'alert'`)
        .get() as { cnt: number };
      assert.equal(alertCount.cnt, 0, 'user stops must never emit retry-exhausted alerts');
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. API runTurnLoop: owner_stop and user_stop drain claimed inbox without scheduling retry', async () => {
    const dir = makeTmpDir('leaf-i3839-api-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'mock/test-model',
        workDir: dir,
        budgetCents: 10_000,
      });

      for (const reason of ['panic_stop:panel', 'owner_stop', 'user_stop', 'stopped'] as const) {
        const msg = await admin.postInbox({
          targetActorId: 'root',
          senderId: 'user',
          kind: 'user_message',
          readUrgency: 'now',
          payload: { text: `API task stopped by ${reason}` },
        });

        let startedResolve!: () => void;
        const started = new Promise<void>((r) => {
          startedResolve = r;
        });

        const abortingProvider: ModelProvider = {
          kind: 'openai',
          generate: async (_req, signal) => {
            startedResolve();
            await new Promise<void>((_, reject) => {
              const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              if (signal?.aborted) {
                fail();
                return;
              }
              signal?.addEventListener('abort', fail, { once: true });
            });
            return { text: '', toolCalls: [], stopReason: 'aborted', usage: { inputTokens: 0, outputTokens: 0, costCents: 0 } };
          },
        };

        const turnPromise = runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'root',
          sessionId: `sess-api-${reason}`,
          runtimeMode: 'api',
          provider: abortingProvider,
          retryMaxAttempts: 3,
          retryBackoffMs: [5_000, 15_000, 45_000],
        });

        await started;
        await admin.request({ op: 'actor.interrupt', actorId: 'root', reason });

        const summary = await turnPromise;
        assert.equal(summary.status, 'interrupted');
        assert.equal(summary.reason, reason);
        assert.equal(summary.retryAfterMs, undefined, `API ${reason}: must not set retryAfterMs`);
        assert.equal(summary.retryAttempt, undefined, `API ${reason}: must not set retryAttempt`);
        assert.deepEqual(summary.drainedInboxSeqs, [msg.inboxSeq], `API ${reason}: must drain claimed inbox`);

        const undrained = db.raw
          .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'root' AND drained_at IS NULL`)
          .all() as Array<{ seq: number }>;
        assert.deepEqual(undrained, [], `API ${reason}: inbox must be empty after stop`);
        if (reason === 'panic_stop:panel' || reason === 'owner_stop') {
          const delivery = db.raw.prepare(
            'SELECT status, failure_reason FROM turn_attempt_inbox WHERE inbox_seq = ?',
          ).get(msg.inboxSeq);
          assert.equal(delivery?.status, 'released');
          assert.equal(delivery?.failure_reason, reason);
        }

        const followUp = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'root',
          sessionId: `sess-api-after-${reason}`,
          runtimeMode: 'api',
          provider: abortingProvider,
        });
        assert.equal(followUp.status, 'idle');
        assert.equal(followUp.reason, 'inbox_empty');
      }
      // Stopping only I2 must leave the main input available for another claim.
      const main = await admin.postInbox({ targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text: 'main' } });
      const issue = await admin.postInbox({ targetActorId: 'root', senderId: 'user', kind: 'user_message', refId: 'I2', payload: { text: 'issue' } });
      const startedMixed = Promise.withResolvers<void>();
      const mixed = runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'root', sessionId: 'mixed', runtimeMode: 'api',
        provider: {
          kind: 'openai', generate: async (_req, signal) => {
            startedMixed.resolve();
            return new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
          },
        },
      });
      await startedMixed.promise;
      const stop = (issueId: string) => admin.request<{ interrupted: boolean }>({
        op: 'actor.interrupt', actorId: 'root', reason: 'owner_stop', cancelPending: { issueId },
      });
      const unrelated = await stop('I3');
      const requested = await stop('I2');
      const stopped = await mixed;
      assert.equal(unrelated.interrupted, false);
      assert.equal(requested.interrupted, true);
      assert.equal(stopped.reason, 'owner_stop');
      const sibling = db.raw.prepare(`SELECT status, failure_reason, drained_at FROM turn_attempt_inbox
        JOIN inbox ON inbox_seq = seq WHERE inbox_seq = ?`).get(main.inboxSeq);
      assert.equal(sibling?.status, 'released');
      assert.equal(sibling?.failure_reason, null);
      assert.equal(sibling?.drained_at, null);
      assert.deepEqual(stopped.drainedInboxSeqs, [issue.inboxSeq]);
      const history = db.raw.prepare('SELECT entry_id FROM view_entries WHERE actor_id = ? AND active = 1');
      const activeIds = history.all('root').map(row => row.entry_id);
      assert.ok(activeIds.includes(`inbox:root:${issue.inboxSeq}`));
      assert.ok(!activeIds.includes(`inbox:root:${main.inboxSeq}`));
      const resumed = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'root', sessionId: 'resume-main', runtimeMode: 'api',
        provider: { kind: 'openai', generate: async () => ({
          text: 'main done', toolCalls: [], stopReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, costCents: 0 },
        }) },
      });
      assert.equal(resumed.status, 'completed');
      assert.deepEqual(resumed.drainedInboxSeqs, [main.inboxSeq]);

    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const mode of ['direct', 'aborted response', 'conversation', 'after tool'] as const) {
    it(`API stop during streaming retains the exact input and partial reply once (${mode})`, async t => {
      const { client, store, dbPath, tracesDir, socketPath, tmpDir, cleanup } = await createRealKernelEnv('leaf-i4999-');
      t.after(cleanup);
      await client.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle',
        model: 'test-model', workDir: tmpDir, budgetCents: 10_000 });
      const post = (text: string) => client.postInbox({
        targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text },
      });
      const first = await post('请列出三座城市，\n按人口排序。');
      const requests: ModelRequest[] = [];
      const usage = { inputTokens: 20, outputTokens: 3, costCents: 0 };
      const streaming = Promise.withResolvers<void>();
      const followUpPosted = Promise.withResolvers<void>();
      const config = { dbPath, tracesDir, socketPath, actorId: 'root', runtimeMode: 'api' as const };
      const turn = runTurnLoop({ ...config, sessionId: 'first', provider: {
        kind: 'openai', async generate(req, signal) {
          requests.push(req);
          if (mode === 'after tool' && requests.length === 1) {
            return { text: 'checking', stopReason: 'tool_calls', usage,
              toolCalls: [{ callId: 'lookup', tool: 'bash', args: { command: 'true' } }] };
          }
          req.onEvent!({ type: 'text_delta', text: 'discarded' });
          req.onEvent!({ type: 'stream_reset' });
          req.onEvent!({ type: 'thinking_delta', text: 'private' });
          req.onEvent!({ type: 'text_delta', text: '第一座' });
          req.onEvent!({ type: 'text_delta', text: '城市是' });
          streaming.resolve();
          await once(signal!, 'abort');
          await followUpPosted.promise;
          if (mode === 'aborted response') return { text: '', toolCalls: [], stopReason: 'aborted', usage };
          throw new DOMException('aborted', 'AbortError');
        },
      } });
      await streaming.promise;
      await client.request({ op: 'actor.interrupt', actorId: 'root', reason: 'owner_stop',
        ...(mode === 'direct' || mode === 'aborted response' ? {} : { cancelPending: { issueId: null } }) });
      const second = await post('改成按面积排序。');
      followUpPosted.resolve();
      const stopped = await turn;
      assert.equal(stopped.status, 'interrupted');
      assert.equal(stopped.reason, 'owner_stop');
      assert.deepEqual(stopped.drainedInboxSeqs, [first.inboxSeq]);
      const followUp = await runTurnLoop({ ...config, sessionId: 'second', provider: {
        kind: 'openai', async generate(req) {
          requests.push(req);
          return { text: 'done', toolCalls: [], stopReason: 'stop', usage };
        },
      } });
      assert.deepEqual(followUp.drainedInboxSeqs, [second.inboxSeq]);
      const next = requests.at(-1)!;
      const inputs = next.messages.filter(m => m.role === 'user' && m.content.includes('<ch:owner'));
      assert.equal(inputs.length, 2);
      assert.deepEqual(inputs[0], requests[0].messages.find(m => m.content.includes('请列出三座城市')));
      assert.match(inputs[1].content, /改成按面积排序。/);
      assert.deepEqual(next.messages.filter(m => m.role === 'assistant').map(m => m.content),
        mode === 'after tool' ? ['checking', '第一座城市是'] : ['第一座城市是']);
      assert.equal(next.system, requests[0].system);
      assert.equal(next.sessionId, requests[0].sessionId);
      assert.deepEqual(store.view.entries('root', false).filter(e => e.entryKind === 'user').map(e => e.entryId),
        [first, second].map(m => `inbox:root:${m.inboxSeq}`));
    });
  }

  it('5. API runTurnLoop owner_stop drains only the active turn input and preserves mid-turn steering message', async () => {
    const dir = makeTmpDir('leaf-r59-steer-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);

    try {
      await admin.connect();
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        model: 'gemini-2.5-flash-lite',
        workDir: dir,
        budgetCents: 10_000,
      });

      const initial = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'do A' },
      });
      const startedSteer = Promise.withResolvers<void>();
      const runningTurn = runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 'r59-initial',
        runtimeMode: 'api',
        provider: {
          kind: 'openai',
          generate: async (_req, signal) => {
            startedSteer.resolve();
            return new Promise<never>((_, reject) =>
              signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
            );
          },
        },
      });
      await startedSteer.promise;

      const steering = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'stop A, do B instead' },
      });
      const stopMain = await admin.request<{ interrupted: boolean }>({
        op: 'actor.interrupt',
        actorId: 'root',
        reason: 'owner_stop',
        cancelPending: { issueId: null },
      });
      const stoppedInitial = await runningTurn;
      assert.equal(stopMain.interrupted, true);
      assert.equal(stoppedInitial.reason, 'owner_stop');
      assert.deepEqual(stoppedInitial.drainedInboxSeqs, [initial.inboxSeq]);

      const steeringRow = db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(steering.inboxSeq) as
        | { drained_at: number | null }
        | undefined;
      assert.equal(steeringRow?.drained_at, null, 'steering message must remain undrained after stopping active turn');

      const steerTurn = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 'r59-steer',
        runtimeMode: 'api',
        provider: {
          kind: 'openai',
          generate: async () => ({
            text: 'doing B now',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 1, outputTokens: 1, costCents: 0 },
          }),
        },
      });
      assert.equal(steerTurn.status, 'completed');
      assert.deepEqual(steerTurn.drainedInboxSeqs, [steering.inboxSeq]);
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function extractPromptFromStdin(rawStdin: string | undefined): string {
  const s = (rawStdin ?? '').trim();
  if (!s) return '';
  try {
    const parsed = JSON.parse(s) as { message?: { content?: string } };
    if (typeof parsed?.message?.content === 'string') return parsed.message.content;
  } catch {
    // Plain-text stdin fallback
  }
  return s;
}

describe('Ingest-proof 3-state settlement on user_abort & zero O(N^2) re-injection', () => {
  it('State B & C (pre-ingest & grey-zone aborts): keeps inbox undrained, skips messages_meta user write, and marks worldSnapshot uncertain (zero message loss)', async () => {
    const dir = makeTmpDir('leaf-i4326-preingest-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ rootRuntime: 'agy-cli' }));

    const env: NodeJS.ProcessEnv = { LEAF_MODE: 'server' };
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, env });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });
      // Seed a running child worker so `<world>` is non-empty and injected on Turn 1.
      await admin.upsertActor({
        id: 'w-child',
        kind: 'worker',
        name: 'Child',
        parentId: 'root',
        status: 'running',
        workDir: dir,
        budgetCents: 1_000,
      });

      const msg1 = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: 'PRE_INGEST_OWNER_MSG_1' },
      });

      // Turn 1 (State B): Aborted before session_opened with only stderr diagnostic text.
      let t1StartedRes!: () => void;
      const t1Started = new Promise<void>((r) => { t1StartedRes = r; });
      const t1Promise = runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 's-state-b',
        runtimeMode: 'agy-cli',
        agyCliExecutor: async (req) => {
          t1StartedRes();
          await new Promise<void>((resolve) => {
            if (req.signal?.aborted) resolve();
            else req.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return {
            exitCode: null,
            signal: 'SIGTERM',
            timedOut: false,
            aborted: true,
            stderr: 'context canceled during startup',
            durationMs: 12,
          };
        },
      });
      await t1Started;
      const msg2 = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: 'FOLLOWUP_MSG_2' },
      });
      const sum1 = await t1Promise;
      assert.equal(sum1.status, 'interrupted');
      assert.equal(sum1.reason, 'user_input_interrupt');
      assert.deepEqual(sum1.drainedInboxSeqs, [], 'State B pre-ingest abort MUST keep inbox undrained');

      // Turn 2 (State C grey-zone): session_opened + empty keepalive thinking ONLY (no step usage, no tool, no text).
      let t2StartedRes!: () => void;
      const t2Started = new Promise<void>((r) => { t2StartedRes = r; });
      const t2Promise = runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 's-state-c',
        runtimeMode: 'agy-cli',
        agyCliExecutor: async (req) => {
          req.onEvent({ type: 'session', sessionId: 'agy-sess-grey-1', ts: Date.now() });
          req.onEvent({ type: 'thinking', text: '', ts: Date.now() }); // empty keepalive heartbeat (C2)
          t2StartedRes();
          await new Promise<void>((resolve) => {
            if (req.signal?.aborted) resolve();
            else req.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return {
            exitCode: null,
            signal: 'SIGTERM',
            timedOut: false,
            aborted: true,
            stderr: 'context canceled before first token',
            durationMs: 20,
          };
        },
      });
      await t2Started;
      const msg3 = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: 'FOLLOWUP_MSG_3' },
      });
      const sum2 = await t2Promise;
      assert.equal(sum2.status, 'interrupted');
      assert.equal(sum2.reason, 'user_input_interrupt');
      assert.equal(sum2.externalSessionId, 'agy-sess-grey-1');
      assert.deepEqual(sum2.drainedInboxSeqs, [], 'State C grey-zone abort (session_opened + empty keepalive only) MUST stay conservative and keep inbox undrained');

      // Verify zero premature user rows in messages_meta and worldSnapshot marked uncertain=true.
      const userRows = db.raw
        .prepare(`SELECT id FROM messages_meta WHERE actor_id = 'root' AND role = 'user'`)
        .all() as Array<{ id: string }>;
      assert.deepEqual(userRows, [], 'State B/C must not persist premature user rows in messages_meta');
      const lastAsst = db.raw
        .prepare(
          `SELECT meta FROM messages_meta WHERE actor_id = 'root' AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get() as { meta: string } | undefined;
      assert.ok(lastAsst);
      const lastAsstMeta = JSON.parse(lastAsst.meta) as Record<string, unknown>;
      assert.equal((lastAsstMeta.worldSnapshot as Record<string, unknown> | undefined)?.uncertain, true);
      assert.equal(lastAsstMeta.preemptedUnaddressedSeqs, undefined);

      // Turn 3 completes: receives ALL 3 messages with zero message loss and zero preempt_resume marker.
      let t3Stdin = '';
      const sum3 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 's-state-final',
        runtimeMode: 'agy-cli',
        agyCliExecutor: async (req) => {
          t3Stdin = extractPromptFromStdin(req.stdin);
          req.onEvent({ type: 'result', sessionId: 'agy-sess-grey-1', text: 'Handled all 3!', ts: Date.now() });
          return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
        },
      });
      assert.equal(sum3.status, 'completed');
      assert.deepEqual(sum3.drainedInboxSeqs, [msg1.inboxSeq, msg2.inboxSeq, msg3.inboxSeq]);
      assert.ok(t3Stdin.includes('PRE_INGEST_OWNER_MSG_1'));
      assert.ok(t3Stdin.includes('FOLLOWUP_MSG_2'));
      assert.ok(t3Stdin.includes('FOLLOWUP_MSG_3'));
      assert.equal(t3Stdin.includes('preempt_resume'), false);
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('State A (post-ingest user_abort): drains + persists messages_meta + prevents O(N^2) re-injection across 4 consecutive aborts + preserves cold-rebuild continuity', async () => {
    const dir = makeTmpDir('leaf-i4326-postingest-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ rootRuntime: 'agy-cli' }));

    const env: NodeJS.ProcessEnv = { LEAF_MODE: 'server' };
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, env });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });

      const postedSeqs: number[] = [];
      const first = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: 'UNIQUE_TURN_PAYLOAD_1_ALPHA' },
      });
      postedSeqs.push(first.inboxSeq);

      const observedStdins: string[] = [];
      const observedResumeIds: Array<string | null> = [];
      const signals = ['thinking', 'step_usage', 'tool_call', 'text_delta'] as const;

      // 4 consecutive post-ingest aborts on the same CLI session, each exercising a distinct substantive proof signal.
      for (let idx = 0; idx < 4; idx += 1) {
        const signalKind = signals[idx]!;
        let startedRes!: () => void;
        const started = new Promise<void>((r) => { startedRes = r; });

        const exec: AgyCliProcessExecutor = async (req) => {
          observedStdins.push(extractPromptFromStdin(req.stdin));
          const rIdx = req.args.indexOf('--resume');
          observedResumeIds.push(rIdx !== -1 ? (req.args[rIdx + 1] ?? null) : null);

          req.onEvent({ type: 'session', sessionId: 'agy-sess-chain-1', ts: Date.now() });
          if (signalKind === 'thinking') {
            req.onEvent({ type: 'thinking', text: 'Analyzing turn 1 carefully...', ts: Date.now() });
          } else if (signalKind === 'step_usage') {
            req.onEvent({
              type: 'usage',
              scope: 'step',
              usage: { inputTokens: 1200, outputTokens: 80, contextTokens: 1280, usageKind: 'step' },
              ts: Date.now(),
            });
          } else if (signalKind === 'tool_call') {
            req.onEvent({ type: 'tool_start', toolName: 'read_file', callId: 'c-1', input: { Path: '/tmp/a' }, ts: Date.now() });
            req.onEvent({ type: 'tool_end', toolName: 'read_file', callId: 'c-1', output: 'ok', isError: false, ts: Date.now() });
          } else {
            req.onEvent({ type: 'text_delta', text: 'Partial draft reply...', ts: Date.now() });
          }
          startedRes();
          await new Promise<void>((resolve) => {
            if (req.signal?.aborted) resolve();
            else req.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: '', durationMs: 30 };
        };

        const turnP = runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'root',
          sessionId: `s-chain-${idx + 1}`,
          runtimeMode: 'agy-cli',
          agyCliExecutor: exec,
        });
        await started;

        const nextPost = await admin.postInbox({
          targetActorId: 'root',
          senderId: 'user',
          kind: 'user_message',
          readUrgency: 'now',
          payload: { text: `UNIQUE_TURN_PAYLOAD_${idx + 2}_BETA` },
        });
        postedSeqs.push(nextPost.inboxSeq);

        const summary = await turnP;
        assert.equal(summary.status, 'interrupted');
        assert.equal(summary.reason, 'user_input_interrupt');
        assert.equal(summary.externalSessionId, 'agy-sess-chain-1');
        assert.deepEqual(
          summary.drainedInboxSeqs,
          [postedSeqs[idx]!],
          `Abort #${idx + 1} (${signalKind}) must drain its own confirmed-ingested seq`,
        );
      }

      // Verify C5 cold-rebuild safety BEFORE Turn 5: buildAgyContinuityHistory recovers all 4 drained user rows
      // while filtering out all 4 aborted assistant rows!
      const roMid = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const coldHistory = buildAgyContinuityHistory(roMid, 'root');
        assert.ok(coldHistory, 'cold rebuild after State A aborts must preserve user messages');
        assert.ok(coldHistory.includes('UNIQUE_TURN_PAYLOAD_1_ALPHA'));
        assert.ok(coldHistory.includes('UNIQUE_TURN_PAYLOAD_2_BETA'));
        assert.ok(coldHistory.includes('UNIQUE_TURN_PAYLOAD_3_BETA'));
        assert.ok(coldHistory.includes('UNIQUE_TURN_PAYLOAD_4_BETA'));
        assert.equal(coldHistory.includes('Partial draft reply...'), false, 'aborted assistant rows must stay filtered');
      } finally {
        roMid.close();
      }

      // Turn 5 completes normally on --resume agy-sess-chain-1.
      const sum5 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 's-chain-5',
        runtimeMode: 'agy-cli',
        agyCliExecutor: async (req) => {
          observedStdins.push(extractPromptFromStdin(req.stdin));
          const rIdx = req.args.indexOf('--resume');
          observedResumeIds.push(rIdx !== -1 ? (req.args[rIdx + 1] ?? null) : null);
          req.onEvent({ type: 'result', sessionId: 'agy-sess-chain-1', text: 'All 5 addressed.', ts: Date.now() });
          return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 15 };
        },
      });
      assert.equal(sum5.status, 'completed');
      assert.deepEqual(sum5.drainedInboxSeqs, [postedSeqs[4]!]);

      // Verify O(N) injection invariant: EVERY turn 1..5 saw ONLY its own payload, NEVER any earlier payload!
      assert.deepEqual(observedResumeIds, [
        null,
        'agy-sess-chain-1',
        'agy-sess-chain-1',
        'agy-sess-chain-1',
        'agy-sess-chain-1',
      ]);
      const allPayloads = [
        'UNIQUE_TURN_PAYLOAD_1_ALPHA',
        'UNIQUE_TURN_PAYLOAD_2_BETA',
        'UNIQUE_TURN_PAYLOAD_3_BETA',
        'UNIQUE_TURN_PAYLOAD_4_BETA',
        'UNIQUE_TURN_PAYLOAD_5_BETA',
      ];
      for (let t = 0; t < 5; t += 1) {
        const stdin = observedStdins[t]!;
        assert.ok(stdin.includes(allPayloads[t]!), `Turn ${t + 1} must contain its own payload`);
        for (let prev = 0; prev < t; prev += 1) {
          assert.equal(
            stdin.includes(allPayloads[prev]!),
            false,
            `Turn ${t + 1} must NOT re-inject already-ingested Turn ${prev + 1} payload (prevents O(N^2) avalanche)`,
          );
        }
        if (t === 0) {
          assert.equal(stdin.includes('preempt_resume'), false);
        } else {
          const expectedPrevSeqs = postedSeqs.slice(0, t).join(',');
          assert.ok(
            stdin.includes(`<sys kind="preempt_resume" prev_seqs="${expectedPrevSeqs}"`),
            `Turn ${t + 1} --resume must carry 1-line preempt_resume marker for prev_seqs=${expectedPrevSeqs}`,
          );
        }
      }

      // Turn 6 (after Turn 5 completed normally): preempt_resume marker MUST be cleared (one-shot!).
      await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: 'TURN_6_CLEAN_FOLLOWUP' },
      });
      let turn6Stdin = '';
      const sum6 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 's-chain-6',
        runtimeMode: 'agy-cli',
        agyCliExecutor: async (req) => {
          turn6Stdin = extractPromptFromStdin(req.stdin);
          req.onEvent({ type: 'result', sessionId: 'agy-sess-chain-1', text: 'Clean!', ts: Date.now() });
          return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
        },
      });
      assert.equal(sum6.status, 'completed');
      assert.ok(turn6Stdin.includes('TURN_6_CLEAN_FOLLOWUP'));
      assert.equal(
        turn6Stdin.includes('preempt_resume'),
        false,
        'preempt_resume marker must only fire once and clear after a completed turn',
      );
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preemptedUnaddressedSeqs keeps only unanswered Owner threads across State A and transient retry', async () => {
    const dir = makeTmpDir('leaf-i4326-retry-zdg-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ rootRuntime: 'agy-cli' }));

    const env: NodeJS.ProcessEnv = { LEAF_MODE: 'server' };
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, env });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();
    const subscriber = new KernelClient(sockPath);
    await subscriber.connect();
    const starts = new Map<string, unknown>();
    subscriber.onLive(ev => {
      if (ev.turnId && ev.text === 'running' && !starts.has(ev.turnId)) starts.set(ev.turnId, ev.meta?.issueIds);
    });
    await subscriber.request({ op: 'live.subscribe' });

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });
      await admin.upsertActor({
        id: 'w-interrupt',
        kind: 'worker',
        name: 'WorkerInt',
        parentId: 'root',
        status: 'running',
        workDir: dir,
        budgetCents: 1_000,
      });

      // Turn 1: two issues, one reply before a worker interrupt.
      const [unansweredId, answeredId] = [1, 2].map(n => 'I' + n);
      const ownerMsg = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'issue_say', refId: unansweredId,
        readUrgency: 'now',
        payload: { text: 'OWNER_QUESTION_MUST_NOT_BE_STRANDED' },
      });

      const replied = await admin.postInbox({
        targetActorId: 'root', senderId: 'user', kind: 'issue_say', refId: answeredId,
        readUrgency: 'now', payload: { text: 'SECOND_QUESTION' },
      });

      let t1StartedRes!: () => void;
      const t1Started = new Promise<void>((r) => { t1StartedRes = r; });
      const t1Promise = runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 's-zdg-1',
        runtimeMode: 'agy-cli',
        agyCliExecutor: async (req) => {
          req.onEvent({ type: 'session', sessionId: 'agy-sess-zdg-1', ts: Date.now() });
          req.onEvent({ type: 'thinking', text: 'Working on owner question...', ts: Date.now() });
          await admin.postInbox({
            targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: answeredId,
            payload: { text: 'Answered before interruption' },
          });
          t1StartedRes();
          await new Promise<void>((resolve) => {
            if (req.signal?.aborted) resolve();
            else req.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: '', durationMs: 15 };
        },
      });
      await t1Started;

      const workerIntMsg = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'w-interrupt',
        kind: 'message',
        readUrgency: 'interrupt',
        payload: { text: 'NON_OWNER_WORKER_URGENT_NOTE' },
      });

      const sum1 = await t1Promise;
      assert.equal(sum1.status, 'interrupted');
      assert.equal(sum1.reason, 'inbox_interrupt');
      assert.deepEqual(sum1.drainedInboxSeqs, [ownerMsg.inboxSeq, replied.inboxSeq]);

      // Turn 2: Transient retryable failure (exitCode=1, failed=true, aborted=false) on the SAME resumed session S1.
      let turn2Prompt = '';
      const sum2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 's-zdg-2',
        runtimeMode: 'agy-cli',
        retryMaxAttempts: 3,
        retryBackoffMs: [0, 0, 0],
        agyCliExecutor: async (req) => {
          turn2Prompt = extractPromptFromStdin(req.stdin);
          req.onEvent({ type: 'session', sessionId: 'agy-sess-zdg-1', ts: Date.now() });
          return { exitCode: 1, signal: null, timedOut: false, aborted: false, stderr: 'transient 502 bad gateway', durationMs: 10 };
        },
      });
      assert.equal(sum2.status, 'failed');
      assert.deepEqual(sum2.drainedInboxSeqs, [], 'transient failure must keep workerIntMsg queued for retry');
      assert.ok(turn2Prompt.includes(`<sys kind="preempt_resume" prev_seqs="${ownerMsg.inboxSeq}"`));

      // Verify Turn 2 failed assistant row preserved BOTH preemptedUnaddressedSeqs and preemptedHasOwnerInput!
      const t2Row = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE actor_id = 'root' AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1`)
        .get() as { meta: string } | undefined;
      assert.ok(t2Row);
      const t2Meta = JSON.parse(t2Row.meta) as Record<string, unknown>;
      assert.equal(t2Meta.failed, true);
      assert.equal(t2Meta.aborted, false);
      assert.deepEqual(t2Meta.preemptedUnaddressedSeqs, [ownerMsg.inboxSeq]);
      assert.equal(t2Meta.preemptedHasOwnerInput, true);

      // Turn 3 answers a new chat message. It must not clear the outstanding issue.
      const chat = await admin.postInbox({
        targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text: 'New chat' },
      });
      // 1) MUST still carry `<sys kind="preempt_resume" prev_seqs="1" />` across Turn 2's failed retry!
      let turn3Prompt = '';
      const sum3 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 's-zdg-3',
        runtimeMode: 'agy-cli',
        agyCliExecutor: async (req) => {
          turn3Prompt = extractPromptFromStdin(req.stdin);
          await admin.postInbox({
            targetActorId: 'user', senderId: 'root', kind: 'message', payload: { text: 'Answered in main chat' },
          });
          req.onEvent({
            type: 'result',
            sessionId: 'agy-sess-zdg-1',
            text: 'Unposted issue draft',
            ts: Date.now(),
          });
          return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 12 };
        },
      });
      assert.equal(sum3.status, 'completed');
      assert.deepEqual(sum3.drainedInboxSeqs, [workerIntMsg.inboxSeq, chat.inboxSeq]);
      assert.ok(
        turn3Prompt.includes(`<sys kind="preempt_resume" prev_seqs="${ownerMsg.inboxSeq}"`),
        'Turn 3 retry after Turn 2 transient failure must STILL carry <sys kind="preempt_resume" />',
      );
      assert.ok(turn3Prompt.includes('NON_OWNER_WORKER_URGENT_NOTE'));

      await waitFor(() => starts.has(sum3.turnId));
      assert.deepEqual(starts.get(sum1.turnId), [unansweredId, answeredId]);
      assert.deepEqual(starts.get(sum2.turnId), [unansweredId]);
      assert.deepEqual(starts.get(sum3.turnId), [unansweredId]);

      const t3Row = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE actor_id = 'root' AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1`)
        .get() as { meta: string } | undefined;
      assert.ok(t3Row);
      const t3Meta = JSON.parse(t3Row.meta) as Record<string, unknown>;
      assert.equal(
        t3Meta.zeroDeliveryGuard,
        true,
        'zeroDeliveryGuard MUST trigger when root exits without replying to a State-A preempted Owner message',
      );
      assert.equal(t3Meta.zeroDeliveryReason, 'zero_delivery_clean_exit');
      assert.equal(t3Meta.preemptedUnaddressedSeqs, undefined, 'completed Turn 3 clears preemptedUnaddressedSeqs');
      assert.equal(t3Meta.preemptedHasOwnerInput, undefined, 'completed Turn 3 clears preemptedHasOwnerInput');

      // Clean-exit unanswered preempted Owner message hints the model (never leaks system alert or draft to Owner)
      const roCheck = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const userInbox = roCheck.inbox.peek('user');
        const alerts = userInbox.filter(m => m.payload.event === 'turn.zero_delivery_guard');
        assert.deepEqual(alerts, [], 'clean-exit zero delivery must not inject user-facing system alert');
        const hints = roCheck.inbox.peek('root').filter(m => m.kind === 'delivery_hint');
        assert.equal(hints.length, 1, 'root must receive waking delivery_hint for unanswered preempted Owner thread');
        assert.equal(hints[0]!.readUrgency, 'now');
        assert.equal(hints[0]!.refId, unansweredId);
        assert.deepEqual(hints[0]!.payload.unansweredThreads, [{ issueId: unansweredId, inboxSeqs: [ownerMsg.inboxSeq] }]);
        const hintText = String(hints[0]!.payload.text ?? '');
        assert.match(hintText, new RegExp('ctx issue say ' + unansweredId + ' --to user'));
        assert.doesNotMatch(hintText, /Unposted issue draft/);
      } finally {
        roCheck.close();
      }
    } finally {
      await subscriber.close();
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function makePiAdapterProvider(
  responses: Array<{ text: string; stopReason: string; outputTokens?: number }>,
  opts?: { onRequest?: (req: ModelRequest, callIdx: number) => void },
): { provider: ModelProvider; getCallCount: () => number } {
  let callIdx = 0;
  const provider: ModelProvider = {
    kind: 'openai',
    async generate(req, signal) {
      opts?.onRequest?.(req, callIdx);
      const spec = responses[Math.min(callIdx, responses.length - 1)]!;
      callIdx += 1;
      const now = Date.now();
      return buildPiStreamResponse({
        kind: 'openai',
        reqModel: req.model,
        req,
        msg: {
          content: [{ type: 'text', text: spec.text }],
          usage: { input: 64, output: spec.outputTokens ?? 32 },
          stopReason: spec.stopReason,
        },
        signal,
        env: {},
        requestDispatchedAtMs: now - 5,
        firstEventAtMs: now - 2,
      });
    },
  };
  return { provider, getCallCount: () => callIdx };
}

describe('API stopReason=length output truncation settlement', () => {
  it('worker actor: contrasts stopReason=stop vs stopReason=length, preserves inbox on attempt 1, and trips same-error circuit breaker on deterministic attempt 2', async () => {
    const h = await createKernelHarness('leaf-i4182-worker-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', model: 'openai/gpt-4o-mini', status: 'idle' },
      });
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-control', kind: 'worker', name: 'worker-control', parentId: 'root', model: 'openai/gpt-4o-mini', status: 'idle' },
      });
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-trunc', kind: 'worker', name: 'worker-trunc', parentId: 'root', model: 'openai/gpt-4o-mini', status: 'idle' },
      });

      const controlMsg = (await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-control', senderId: 'root', kind: 'message', payload: { text: '请用 JSON 返回三个城市' } },
      })) as { inboxSeq: number };
      const truncMsg = (await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-trunc', senderId: 'root', kind: 'message', payload: { text: '请用 JSON 返回三个城市' } },
      })) as { inboxSeq: number };

      // 1. Control group: stopReason='stop' -> normal clean completion
      const ctrlProv = makePiAdapterProvider([{ text: '["北京","上海","广州"]', stopReason: 'stop' }]);
      const ctrlSummary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sockPath,
        actorId: 'w-control',
        sessionId: 'sess-ctrl',
        runtimeMode: 'api',
        provider: ctrlProv.provider,
        env: {},
      });

      assert.equal(ctrlProv.getCallCount(), 1);
      assert.equal(ctrlSummary.status, 'completed');
      assert.equal(ctrlSummary.reason, undefined);
      assert.equal(ctrlSummary.finalReplyText, '["北京","上海","广州"]');
      assert.equal(ctrlSummary.stepsCompleted, 1);
      assert.deepEqual(ctrlSummary.drainedInboxSeqs, [controlMsg.inboxSeq]);

      // 2. Truncated group (Attempt 1): stopReason='length' -> failed, inbox preserved, metadata persisted
      const truncProv1 = makePiAdapterProvider([{ text: '["北京","上', stopReason: 'length' }]);
      const truncSummary1 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sockPath,
        actorId: 'w-trunc',
        sessionId: 'sess-trunc-1',
        runtimeMode: 'api',
        provider: truncProv1.provider,
        env: {},
      });

      assert.equal(truncProv1.getCallCount(), 1);
      assert.equal(truncSummary1.status, 'failed');
      assert.equal(truncSummary1.reason, 'output_truncated');
      assert.equal(truncSummary1.finalReplyText, undefined, 'truncated half-JSON must not be returned as finalReplyText');
      assert.equal(truncSummary1.stepsCompleted, 0);
      assert.deepEqual(truncSummary1.drainedInboxSeqs, [], 'attempt 1 must not silently consume the request');
      assert.equal(truncSummary1.retryAttempt, 1);
      assert.equal(truncSummary1.retryExhausted, false);
      assert.ok((truncSummary1.retryAfterMs ?? 0) > 0, 'attempt 1 must expose bounded backoff retryAfterMs');

      const db = openKernelDb(h.dbPath);
      try {
        // Verify control DB state
        const ctrlAttempt = db.raw
          .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'w-control' ORDER BY lease_epoch DESC LIMIT 1`)
          .get() as { status: string; failure_reason: string | null };
        assert.equal(ctrlAttempt.status, 'completed');
        assert.equal(ctrlAttempt.failure_reason, null);

        const ctrlMetaRow = db.raw
          .prepare(`SELECT summary, meta FROM messages_meta WHERE actor_id = 'w-control' AND role = 'assistant' ORDER BY created_at DESC LIMIT 1`)
          .get() as { summary: string; meta: string };
        const ctrlMeta = JSON.parse(ctrlMetaRow.meta) as Record<string, unknown>;
        assert.equal(ctrlMetaRow.summary, '["北京","上海","广州"]');
        assert.equal(ctrlMeta.stopReason, 'stop');
        assert.equal(ctrlMeta.outputTruncated, undefined);
        assert.equal(ctrlMeta.failed, undefined);

        const ctrlInbox = db.raw
          .prepare(`SELECT drained_at FROM inbox WHERE target_actor_id = 'w-control' AND seq = ?`)
          .get(controlMsg.inboxSeq) as { drained_at: number | null };
        assert.notEqual(ctrlInbox.drained_at, null);

        // Verify truncated Attempt 1 DB state
        const truncAttempt1 = db.raw
          .prepare(`SELECT status, failure_reason, consecutive_same_error FROM turn_attempts WHERE actor_id = 'w-trunc' ORDER BY lease_epoch DESC LIMIT 1`)
          .get() as { status: string; failure_reason: string | null; consecutive_same_error: number };
        assert.equal(truncAttempt1.status, 'failed');
        assert.equal(truncAttempt1.failure_reason, 'output_truncated');
        assert.equal(truncAttempt1.consecutive_same_error, 1);

        const truncMetaRow1 = db.raw
          .prepare(`SELECT summary, meta FROM messages_meta WHERE actor_id = 'w-trunc' AND role = 'assistant' ORDER BY created_at DESC LIMIT 1`)
          .get() as { summary: string; meta: string };
        const truncMeta1 = JSON.parse(truncMetaRow1.meta) as Record<string, unknown>;
        assert.equal(truncMetaRow1.summary, '["北京","上');
        assert.equal(truncMeta1.stopReason, 'length');
        assert.equal(truncMeta1.outputTruncated, true);
        assert.equal(truncMeta1.failed, true);
        assert.equal(truncMeta1.errorCode, 'output_truncated');

        const truncInbox1 = db.raw
          .prepare(`SELECT drained_at FROM inbox WHERE target_actor_id = 'w-trunc' AND seq = ?`)
          .get(truncMsg.inboxSeq) as { drained_at: number | null };
        assert.equal(truncInbox1.drained_at, null, 'attempt 1 must leave inbox.drained_at NULL');

        const truncActiveView1 = db.raw
          .prepare(`SELECT entry_id, entry_kind FROM view_entries WHERE actor_id = 'w-trunc' AND active = 1`)
          .all() as Array<{ entry_id: string; entry_kind: string }>;
        assert.equal(truncActiveView1.length, 0, 'truncated half-JSON must not pollute active view_entries');

        const truncOutcome1 = db.raw
          .prepare(`SELECT outcome_class, failure_kind FROM release_turn_outcomes WHERE actor_id = 'w-trunc' ORDER BY settled_at DESC LIMIT 1`)
          .get() as { outcome_class: string; failure_kind: string | null };
        assert.equal(truncOutcome1.outcome_class, 'local_fault');
        assert.equal(truncOutcome1.failure_kind, 'output_truncated');

        // 3. Deterministic repeat (Attempt 2): same-error circuit breaker trips, drains inbox, alerts parent
        await h.kc.request({ op: 'actor.resume', actorId: 'w-trunc' });
        const truncProv2 = makePiAdapterProvider([{ text: '["北京","上', stopReason: 'length' }]);
        const truncSummary2 = await runTurnLoop({
          dbPath: h.dbPath,
          tracesDir: h.tracesDir,
          socketPath: h.sockPath,
          actorId: 'w-trunc',
          sessionId: 'sess-trunc-2',
          runtimeMode: 'api',
          provider: truncProv2.provider,
          env: {},
        });

        assert.equal(truncProv2.getCallCount(), 1);
        assert.equal(truncSummary2.status, 'failed');
        assert.equal(truncSummary2.reason, 'output_truncated');
        assert.equal(truncSummary2.finalReplyText, undefined);
        assert.equal(truncSummary2.retryAttempt, 2);
        assert.equal(truncSummary2.retryExhausted, true);
        assert.equal(truncSummary2.retryCircuitBreakerTripped, true);
        assert.deepEqual(truncSummary2.drainedInboxSeqs, [truncMsg.inboxSeq], 'exhausted attempt must drain to prevent infinite retry loop');

        const truncAttempt2 = db.raw
          .prepare(`SELECT status, failure_reason, consecutive_same_error FROM turn_attempts WHERE actor_id = 'w-trunc' ORDER BY lease_epoch DESC LIMIT 1`)
          .get() as { status: string; failure_reason: string | null; consecutive_same_error: number };
        assert.equal(truncAttempt2.status, 'exhausted');
        assert.equal(truncAttempt2.failure_reason, 'output_truncated');
        assert.equal(truncAttempt2.consecutive_same_error, 2);

        const truncInbox2 = db.raw
          .prepare(`SELECT drained_at FROM inbox WHERE target_actor_id = 'w-trunc' AND seq = ?`)
          .get(truncMsg.inboxSeq) as { drained_at: number | null };
        assert.notEqual(truncInbox2.drained_at, null, 'exhausted attempt must stamp inbox.drained_at');

        const parentAlerts = db.raw
          .prepare(`SELECT kind, payload FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'w-trunc' AND kind = 'alert'`)
          .all() as Array<{ kind: string; payload: string }>;
        assert.equal(parentAlerts.length, 1);
        const alertPayload = JSON.parse(parentAlerts[0]!.payload) as Record<string, unknown>;
        assert.equal(alertPayload.event, 'turn.retry_exhausted');
        assert.equal(alertPayload.reason, 'output_truncated');
        assert.equal(alertPayload.circuitBreakerTripped, true);
      } finally {
        db.close();
      }
    } finally {
      await h.close();
    }
  });

  it('worker actor: recovers cleanly on attempt 2 after attempt 1 stopReason=length without poisoned history', async () => {
    const h = await createKernelHarness('leaf-i4182-recover-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', model: 'openai/gpt-4o-mini', status: 'idle' },
      });
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-recover', kind: 'worker', name: 'worker-recover', parentId: 'root', model: 'openai/gpt-4o-mini', status: 'idle' },
      });
      const msg = (await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-recover', senderId: 'root', kind: 'message', payload: { text: '请用 JSON 返回三个城市' } },
      })) as { inboxSeq: number };

      // Attempt 1 truncates
      const p1 = makePiAdapterProvider([{ text: '["北京","上', stopReason: 'length' }]);
      const s1 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sockPath,
        actorId: 'w-recover',
        sessionId: 'sess-rec-1',
        runtimeMode: 'api',
        provider: p1.provider,
        env: {},
      });
      assert.equal(s1.status, 'failed');
      assert.equal(s1.reason, 'output_truncated');
      assert.deepEqual(s1.drainedInboxSeqs, []);

      // Attempt 2 succeeds and receives recovery notice without broken half-JSON assistant turn
      await h.kc.request({ op: 'actor.resume', actorId: 'w-recover' });
      const seenMessages: ModelRequest['messages'][] = [];
      const p2 = makePiAdapterProvider(
        [{ text: '["北京","上海","广州"]', stopReason: 'stop' }],
        { onRequest: (req) => seenMessages.push(req.messages) },
      );
      const s2 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sockPath,
        actorId: 'w-recover',
        sessionId: 'sess-rec-2',
        runtimeMode: 'api',
        provider: p2.provider,
        env: {},
      });

      assert.equal(s2.status, 'completed');
      assert.equal(s2.reason, undefined);
      assert.equal(s2.finalReplyText, '["北京","上海","广州"]');
      assert.deepEqual(s2.drainedInboxSeqs, [msg.inboxSeq]);
      assert.equal(seenMessages.length, 1);
      assert.ok(
        seenMessages[0]!.some((m) => m.content.includes('output_truncated')),
        'attempt 2 request should include interrupted-turn-recovery notice citing output_truncated',
      );
      assert.ok(
        !seenMessages[0]!.some((m) => m.role === 'assistant' && m.content.includes('["北京","上')),
        'attempt 2 request must not contain truncated half-JSON assistant message in active history',
      );
    } finally {
      await h.close();
    }
  });

  it('root actor: stopReason=length fails without bogus zero_delivery_clean_exit and escalates output_truncated on circuit breaker trip (contrasted with stopReason=stop)', async () => {
    const h = await createKernelHarness('leaf-i4182-root-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', model: 'openai/gpt-4o-mini', status: 'idle' },
      });

      // 1. Truncated root turn (Attempt 1)
      const ownerMsg1 = (await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'root', senderId: 'user', kind: 'message', payload: { text: '请用 JSON 返回三个城市' } },
      })) as { inboxSeq: number };

      const rootTrunc1 = makePiAdapterProvider([{ text: '["北京","上', stopReason: 'length' }]);
      const r1 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sockPath,
        actorId: 'root',
        sessionId: 'sess-root-1',
        runtimeMode: 'api',
        provider: rootTrunc1.provider,
        env: {},
      });

      assert.equal(r1.status, 'failed');
      assert.equal(r1.reason, 'output_truncated');
      assert.equal(r1.finalReplyText, undefined);
      assert.deepEqual(r1.drainedInboxSeqs, []);
      assert.equal(r1.retryAttempt, 1);
      assert.equal(r1.retryExhausted, false);

      const db = openKernelDb(h.dbPath);
      try {
        const userAlertsAfter1 = db.raw
          .prepare(`SELECT kind, payload FROM inbox WHERE target_actor_id = 'user' AND kind = 'alert'`)
          .all() as Array<{ kind: string; payload: string }>;
        assert.equal(userAlertsAfter1.length, 0, 'attempt 1 must NOT emit misleading zero_delivery_clean_exit alert to user');

        const rootMetaRow1 = db.raw
          .prepare(`SELECT meta FROM messages_meta WHERE actor_id = 'root' AND role = 'assistant' ORDER BY created_at DESC LIMIT 1`)
          .get() as { meta: string };
        const rootMeta1 = JSON.parse(rootMetaRow1.meta) as Record<string, unknown>;
        assert.equal(rootMeta1.stopReason, 'length');
        assert.equal(rootMeta1.outputTruncated, true);
        assert.equal(rootMeta1.failed, true);
        assert.equal(rootMeta1.errorCode, 'output_truncated');
        assert.equal(rootMeta1.zeroDeliveryGuard, undefined);

        const rootAttempt1 = db.raw
          .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'root' ORDER BY lease_epoch DESC LIMIT 1`)
          .get() as { status: string; failure_reason: string | null };
        assert.equal(rootAttempt1.status, 'failed');
        assert.equal(rootAttempt1.failure_reason, 'output_truncated');

        // 2. Truncated root turn (Attempt 2) -> trips same-error circuit breaker, drains, notifies user with output_truncated
        await h.kc.request({ op: 'actor.resume', actorId: 'root' });
        const rootTrunc2 = makePiAdapterProvider([{ text: '["北京","上', stopReason: 'length' }]);
        const r2 = await runTurnLoop({
          dbPath: h.dbPath,
          tracesDir: h.tracesDir,
          socketPath: h.sockPath,
          actorId: 'root',
          sessionId: 'sess-root-2',
          runtimeMode: 'api',
          provider: rootTrunc2.provider,
          env: {},
        });

        assert.equal(r2.status, 'failed');
        assert.equal(r2.reason, 'output_truncated');
        assert.equal(r2.retryAttempt, 2);
        assert.equal(r2.retryExhausted, true);
        assert.equal(r2.retryCircuitBreakerTripped, true);
        assert.deepEqual(r2.drainedInboxSeqs, [ownerMsg1.inboxSeq]);

        const rootAttempt2 = db.raw
          .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'root' ORDER BY lease_epoch DESC LIMIT 1`)
          .get() as { status: string; failure_reason: string | null };
        assert.equal(rootAttempt2.status, 'exhausted');
        assert.equal(rootAttempt2.failure_reason, 'output_truncated');

        const userAlertsAfter2 = db.raw
          .prepare(`SELECT kind, payload FROM inbox WHERE target_actor_id = 'user' AND kind = 'alert'`)
          .all() as Array<{ kind: string; payload: string }>;
        assert.equal(userAlertsAfter2.length, 1);
        const userAlertPayload = JSON.parse(userAlertsAfter2[0]!.payload) as Record<string, unknown>;
        assert.equal(userAlertPayload.event, 'turn.retry_exhausted');
        assert.equal(userAlertPayload.reason, 'output_truncated');
        assert.equal(userAlertPayload.circuitBreakerTripped, true);
        assert.match(String(userAlertPayload.text ?? ''), /stopReason=length/);

        // 3. Control root turn: stopReason='stop' -> completes cleanly with meta.stopReason='stop'
        const ownerMsg2 = (await h.kc.request({
          op: 'inbox.post',
          message: { targetActorId: 'root', senderId: 'user', kind: 'message', payload: { text: '再试一次：请用 JSON 返回三个城市' } },
        })) as { inboxSeq: number };
        const rootStop = makePiAdapterProvider([{ text: '["北京","上海","广州"]', stopReason: 'stop' }]);
        const r3 = await runTurnLoop({
          dbPath: h.dbPath,
          tracesDir: h.tracesDir,
          socketPath: h.sockPath,
          actorId: 'root',
          sessionId: 'sess-root-3',
          runtimeMode: 'api',
          provider: rootStop.provider,
          env: {},
        });

        assert.equal(r3.status, 'completed');
        assert.equal(r3.reason, undefined);
        assert.equal(r3.finalReplyText, '["北京","上海","广州"]');
        assert.deepEqual(r3.drainedInboxSeqs, [ownerMsg2.inboxSeq]);

        const rootAttempt3 = db.raw
          .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'root' ORDER BY lease_epoch DESC LIMIT 1`)
          .get() as { status: string; failure_reason: string | null };
        assert.equal(rootAttempt3.status, 'completed');
        assert.equal(rootAttempt3.failure_reason, null);

        const rootMetaRow3 = db.raw
          .prepare(`SELECT meta FROM messages_meta WHERE actor_id = 'root' AND role = 'assistant' ORDER BY created_at DESC LIMIT 1`)
          .get() as { meta: string };
        const rootMeta3 = JSON.parse(rootMetaRow3.meta) as Record<string, unknown>;
        assert.equal(rootMeta3.stopReason, 'stop');
        assert.equal(rootMeta3.outputTruncated, undefined);
        assert.equal(rootMeta3.failed, undefined);
      } finally {
        db.close();
      }
    } finally {
      await h.close();
    }
  });

  it('buildPiStreamResponse normalizes max_tokens/MAX_TOKENS/length and standalone ApiHarnessDriver fails truncated turns', async () => {
    const req: ModelRequest = {
      model: 'gpt-4o-mini',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    };
    for (const rawStop of ['length', 'max_tokens', 'MAX_TOKENS']) {
      const resp = buildPiStreamResponse({
        kind: 'openai',
        reqModel: 'gpt-4o-mini',
        req,
        msg: { content: [{ type: 'text', text: '{"partial":' }], usage: { input: 10, output: 20 }, stopReason: rawStop },
        env: {},
        requestDispatchedAtMs: Date.now() - 5,
        firstEventAtMs: Date.now() - 2,
      });
      assert.equal(resp.stopReason, 'length', `raw stopReason "${rawStop}" must normalize to "length"`);
    }

    const { provider } = makePiAdapterProvider([{ text: '["北京","上', stopReason: 'length' }]);
    const driver = new ApiHarnessDriver({ provider });
    const spi = await driver.open({
      cwd: process.cwd(),
      model: 'gpt-4o-mini',
      sessionId: 'sess-driver-trunc',
    });
    const session = createHarnessSession(spi, { cwd: process.cwd(), continuationKey: driver.continuationKey });
    const endedEvents: Array<{ outcome: string; code?: string; stopReason?: string }> = [];
    const waitDone = new Promise<void>((resolve) => {
      const unsub = session.subscribeRaw((rec) => {
        if (rec.kind === 'frame' && rec.frameType === 'api/turn_ended') {
          const native = rec.native as { outcome?: string; stopReason?: string; failure?: { code?: string } } | undefined;
          endedEvents.push({
            outcome: String(native?.outcome ?? ''),
            code: native?.failure?.code,
            stopReason: native?.stopReason,
          });
          unsub();
          resolve();
        }
      });
    });
    try {
      const accepted = await session.prompt({ inputId: 'in-1', text: '请用 JSON 返回三个城市' });
      assert.equal(accepted.ok, true);
      await waitDone;
    } finally {
      await session.dispose();
    }
    assert.equal(endedEvents.length, 1);
    assert.equal(endedEvents[0]!.outcome, 'failed');
    assert.equal(endedEvents[0]!.code, 'OUTPUT_TRUNCATED');
    assert.equal(endedEvents[0]!.stopReason, 'length');
  });

  it('multi-step tool turn truncated on step 2 preserves step 1 progress without polluting active view, and canary handshake fails without retry', async () => {
    const h = await createKernelHarness('leaf-i4182-multistep-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', model: 'openai/gpt-4o-mini', status: 'idle' },
      });
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-multi', kind: 'worker', name: 'worker-multi', parentId: 'root', model: 'openai/gpt-4o-mini', status: 'idle' },
      });
      const multiMsg = (await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-multi', senderId: 'root', kind: 'message', payload: { text: '查数据后输出 JSON' } },
      })) as { inboxSeq: number };

      let stepIdx = 0;
      const multiProvider: ModelProvider = {
        kind: 'openai',
        async generate(req, signal) {
          stepIdx += 1;
          const now = Date.now();
          if (stepIdx === 1) {
            return buildPiStreamResponse({
              kind: 'openai',
              reqModel: req.model,
              req,
              msg: {
                content: [
                  { type: 'text', text: 'checking' },
                  { type: 'toolCall', id: 'tc-1', name: 'bash', arguments: { command: 'echo ok' } },
                ],
                usage: { input: 40, output: 15 },
                stopReason: 'toolUse',
              },
              signal,
              env: {},
              requestDispatchedAtMs: now - 5,
              firstEventAtMs: now - 2,
            });
          }
          return buildPiStreamResponse({
            kind: 'openai',
            reqModel: req.model,
            req,
            msg: {
              content: [{ type: 'text', text: '{"cities":["北京","上' }],
              usage: { input: 80, output: 40 },
              stopReason: 'length',
            },
            signal,
            env: {},
            requestDispatchedAtMs: now - 5,
            firstEventAtMs: now - 2,
          });
        },
      };

      const multiSummary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sockPath,
        actorId: 'w-multi',
        sessionId: 'sess-multi-1',
        runtimeMode: 'api',
        provider: multiProvider,
        toolExecutor: {
          async executeCall(batch, tc) {
            return {
              record: {
                id: `tool:${tc.callId}`,
                assistantId: batch.assistantId,
                callId: tc.callId,
                tool: tc.tool,
                text: 'ok',
                isError: false,
                meta: {
                  assistantId: batch.assistantId,
                  callId: tc.callId,
                  tool: tc.tool,
                  outcome: 'ok',
                  exitCode: 0,
                },
              },
              outboundInbox: [],
              endTurn: false,
            };
          },
        },
        env: {},
      });

      assert.equal(stepIdx, 2);
      assert.equal(multiSummary.status, 'failed');
      assert.equal(multiSummary.reason, 'output_truncated');
      assert.equal(multiSummary.finalReplyText, undefined);
      assert.equal(multiSummary.stepsCompleted, 1);
      assert.deepEqual(multiSummary.drainedInboxSeqs, []);

      // Canary handshake actor: stopReason=length fails immediately without retry or alert
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: RELEASE_CANARY_ACTOR_ID, kind: 'worker', name: 'canary', parentId: 'root', model: 'openai/gpt-4o-mini', status: 'idle' },
      });
      const canaryMsg = (await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: RELEASE_CANARY_ACTOR_ID, senderId: 'system', kind: 'message', payload: { text: 'Reply PONG' } },
      })) as { inboxSeq: number };
      const canaryProv = makePiAdapterProvider([{ text: 'PO', stopReason: 'length' }]);
      const canarySummary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sockPath,
        actorId: RELEASE_CANARY_ACTOR_ID,
        sessionId: 'sess-canary-trunc',
        runtimeMode: 'api',
        provider: canaryProv.provider,
        env: {},
      });

      assert.equal(canarySummary.status, 'failed');
      assert.equal(canarySummary.reason, 'output_truncated');
      assert.equal(canarySummary.finalReplyText, undefined);
      assert.equal(canarySummary.retryAttempt, undefined, 'handshake must fail immediately without retry metadata');
      assert.deepEqual(canarySummary.drainedInboxSeqs, [canaryMsg.inboxSeq]);

      const db = openKernelDb(h.dbPath);
      try {
        const stepMsgs = db.raw
          .prepare(`SELECT summary, meta FROM messages_meta WHERE actor_id = 'w-multi' AND role = 'assistant' ORDER BY created_at ASC`)
          .all() as Array<{ summary: string; meta: string }>;
        assert.equal(stepMsgs.length, 2);
        const step1Meta = JSON.parse(stepMsgs[0]!.meta) as Record<string, unknown>;
        const step2Meta = JSON.parse(stepMsgs[1]!.meta) as Record<string, unknown>;
        assert.equal(step1Meta.stopReason, 'tool_calls');
        assert.equal(step2Meta.stopReason, 'length');
        assert.equal(step2Meta.outputTruncated, true);
        assert.equal(step2Meta.failed, true);

        const activeAssistants = db.raw
          .prepare(`SELECT entry_id FROM view_entries WHERE actor_id = 'w-multi' AND entry_kind = 'assistant' AND active = 1`)
          .all() as Array<{ entry_id: string }>;
        assert.equal(activeAssistants.length, 1, 'only completed step 1 assistant should be in active view, not truncated step 2');

        const multiInbox = db.raw
          .prepare(`SELECT drained_at FROM inbox WHERE target_actor_id = 'w-multi' AND seq = ?`)
          .get(multiMsg.inboxSeq) as { drained_at: number | null };
        assert.equal(multiInbox.drained_at, null);

        const canaryAttempt = db.raw
          .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = ? ORDER BY lease_epoch DESC LIMIT 1`)
          .get(RELEASE_CANARY_ACTOR_ID) as { status: string; failure_reason: string | null };
        assert.equal(canaryAttempt.status, 'failed');
        assert.equal(canaryAttempt.failure_reason, 'output_truncated');

        const canaryAlerts = db.raw
          .prepare(`SELECT seq FROM inbox WHERE sender_id = ? AND kind = 'alert'`)
          .all(RELEASE_CANARY_ACTOR_ID);
        assert.equal(canaryAlerts.length, 0, 'canary handshake truncation must not emit escalation alerts');
      } finally {
        db.close();
      }
    } finally {
      await h.close();
    }
  });
});

function makeTestHarnessEnv(tmpDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: tmpDir,
    LEAF_DELEGATE_EPHEMERAL_HOME: '0',
    LEAF_DELEGATE_PERSISTENT_HOME_ROOT: path.join(tmpDir, 'homes'),
    LEAF_WORK_DIR: tmpDir,
    ...extra,
  };
}

describe('Early-stop external CLI/Harness turns after explicit ctx post --end delivery', () => {
  it('unit: cutoffOnCtxPostEnd waits indefinitely for active/sibling tools (no mid-tool force-kill timer), aborts cleanly at step boundary, and never fires without --end', async () => {
    let ended = false;
    const guard = createHarnessContextGuard({
      scopeKey: `test::i4334-unit::${Date.now()}`,
      compactBoundary: 'genesis',
      compactAtTokens: 200_000,
      contextWindowTokens: 400_000,
      isCompactedInTurn: () => false,
      isEndedByCtxPost: () => ended,
      cutoffOnCtxPostEnd: true,
      hardGraceMs: 25,
    });

    // 1. Single tool without --end -> does NOT abort
    const abortNoEnd = new AbortController();
    const attNoEnd = guard.beginAttempt({
      attemptAbort: abortNoEnd,
      initialResumeSessionId: 'sid-1',
    });
    attNoEnd.onToolStart('c-post-no-end');
    attNoEnd.onToolEnd('c-post-no-end');
    attNoEnd.onToolStart('c-followup');
    attNoEnd.onToolEnd('c-followup');
    assert.equal(abortNoEnd.signal.aborted, false, 'non-end ctx post must NOT trigger early stop');
    assert.equal(attNoEnd.wasPostEndCutoffTriggered(), false);
    attNoEnd.dispose();

    // 2. Parallel sibling tools: tool 1 runs ctx post --end while tool 2 runs >120ms (> Math.max(50, hardGraceMs)) -> NEVER force-killed mid-flight
    const abortParallel = new AbortController();
    const attParallel = guard.beginAttempt({
      attemptAbort: abortParallel,
      initialResumeSessionId: 'sid-2',
    });
    attParallel.onToolStart('c-post-end');
    attParallel.onToolStart('c-sibling-issue-set');
    ended = true;
    attParallel.onToolEnd('c-post-end');
    assert.equal(abortParallel.signal.aborted, false, 'must wait for active sibling tool to finish');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      abortParallel.signal.aborted,
      false,
      'postEndCutoffCtrl must NEVER force-kill an active sibling tool via hardGraceMs timer',
    );
    attParallel.onToolEnd('c-sibling-issue-set');
    assert.equal(abortParallel.signal.aborted, true, 'must abort immediately once all active tools finish');
    assert.equal(abortParallel.signal.reason, CTX_POST_END_CUTOFF_REASON);
    assert.equal(attParallel.wasPostEndCutoffTriggered(), true);
    assert.equal(attParallel.wasContextInterrupted(), true);
    attParallel.dispose();

    // 3. Crossing 80% context pressure AND ending via ctx post --end still cuts off at the boundary
    ended = false;
    const abortPressure = new AbortController();
    const attPressure = guard.beginAttempt({
      attemptAbort: abortPressure,
      initialResumeSessionId: 'sid-3',
    });
    attPressure.onToolStart('c-post-85pct');
    attPressure.onStepContextTokens(170_000, 'msg-85');
    ended = true;
    attPressure.onToolEnd('c-post-85pct');
    assert.equal(abortPressure.signal.aborted, true);
    assert.equal(abortPressure.signal.reason, CTX_POST_END_CUTOFF_REASON);
    assert.equal(attPressure.wasPostEndCutoffTriggered(), true);
    attPressure.dispose();
  });

  it('E2E (real AgyStreamJsonDriver subprocess): Worker running ctx post --to parent --end terminates subprocess early with clean completed status, sessionId, and usage', async () => {
    const tmpDir = makeTempDir('leaf-i4334-agy-e2e-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const mockBin = path.join(tmpDir, 'mock-agy-post-end.mjs');
    const markerPath = path.join(tmpDir, 'sigterm.txt');
    const kernelIndexPath = path.resolve(import.meta.dirname, '../../kernel/src/index.ts');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 200_000 }), 'utf8');

    // Simulates an external CLI that runs `ctx post --to parent --end`, emits tool DONE,
    // and then would hang for 15s doing a wasted final LLM inference turn if not stopped early.
    fs.writeFileSync(
      mockBin,
      [
        '#!/usr/bin/env node',
        'import fs from "node:fs";',
        'import readline from "node:readline";',
        `import { KernelClient } from ${JSON.stringify(kernelIndexPath)};`,
        `const sockPath = ${JSON.stringify(sockPath)};`,
        `const markerPath = ${JSON.stringify(markerPath)};`,
        'const rl = readline.createInterface({ input: process.stdin });',
        'process.on("SIGTERM", () => {',
        '  fs.writeFileSync(markerPath, "SIGTERM_RECEIVED", "utf8");',
        '  process.stderr.write("interrupted by SIGTERM\\n");',
        '  process.exit(143);',
        '});',
        'rl.once("line", async () => {',
        '  console.log(JSON.stringify({ event: "init", conversation_id: "sid-worker-i4334", init: { model: "gemini-4-neon" } }));',
        '  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-worker-i4334", step_index: 1, state: "RUNNING", step_type: "tool", tool_name: "bash", call_id: "c-end-1", input: { command: "ctx post --to parent --end" }, usage: { input_tokens: 4200, output_tokens: 180, cache_read_tokens: 165000 } } }));',
        '  const kc = new KernelClient(sockPath);',
        '  await kc.connect();',
        '  await kc.request({ op: "inbox.post", message: { targetActorId: "agent1", senderId: "worker-i4334", kind: "message", payload: { text: "WORK_DONE_VIA_POST_END", end: true } } });',
        '  await kc.close();',
        '  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-worker-i4334", step_index: 1, state: "DONE", step_type: "tool", tool_name: "bash", call_id: "c-end-1", output: "posted inboxSeq=2" } }));',
        '  setTimeout(() => {',
        '    console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-worker-i4334", status: "COMPLETED", text: "WASTED_FINAL_LLM_TURN" } }));',
        '    process.exit(0);',
        '  }, 15000);',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir });
    const kClient = new KernelClient(sockPath);
    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-i4334', kind: 'worker', name: 'WorkerI4334', parentId: 'agent1', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-i4334', senderId: 'agent1', kind: 'input', payload: { text: 'run task and ctx post --to parent --end' } },
      });

      const env = makeTestHarnessEnv(tmpDir, { LEAF_AGY_BIN: mockBin });
      const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false });
      harnessRegistry.register(new AgyStreamJsonDriver({ bin: mockBin, defaultEnv: env }), { aliases: ['agy'] });

      const t0 = Date.now();
      const res = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-i4334',
        sessionId: 'sess-i4334-1',
        settingsPath,
        env,
        harnessRegistry,
        compactAtTokens: 200_000,
      });
      const elapsedMs = Date.now() - t0;

      assert.equal(res.status, 'completed', `expected clean completed status, got: ${JSON.stringify(res)}`);
      assert.equal(res.reason, undefined, 'early-stopped post --end turn must not carry an error/interrupt reason');
      assert.ok(elapsedMs < 8_000, `expected early termination well below 15s wasted turn, took ${elapsedMs}ms`);
      assert.equal(fs.existsSync(markerPath), true, 'subprocess must have been terminated early via SIGTERM');

      const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const sentToParent = roStore.inbox.sentSince('worker-i4334', 0).filter((m) => m.targetActorId === 'agent1');
        assert.equal(sentToParent.length, 1, 'parent must receive exactly 1 message (no duplicate fallback)');
        assert.equal(sentToParent[0]?.payload.text, 'WORK_DONE_VIA_POST_END');

        const asstMsgs = roStore.messages.listByActor('worker-i4334').filter((m) => m.role === 'assistant');
        assert.equal(asstMsgs.length, 1);
        const meta = asstMsgs[0]!.meta as Record<string, unknown>;
        assert.equal(meta.endedByCtxPost, true, 'assistant meta must record endedByCtxPost=true');
        assert.equal(meta.zeroDeliveryGuard, undefined, 'must not trigger zeroDeliveryGuard');
        assert.equal(meta.turnRetry, undefined, 'must not record retry metadata');
        assert.equal(meta.externalSessionId, 'sid-worker-i4334', 'externalSessionId must be preserved for continuity');
        assert.equal(meta.agySessionId, 'sid-worker-i4334', 'agySessionId must be preserved for continuity');
        assert.equal(meta.contextTokens, 169_200, 'step contextTokens must be preserved');
        assert.equal(meta.inputTokens, 4200, 'step inputTokens must be preserved');
        assert.equal(meta.outputTokens, 180, 'step outputTokens must be preserved');
        assert.equal(meta.cacheReadTokens, 165_000, 'step cacheReadTokens must be preserved');
        assert.doesNotMatch(asstMsgs[0]!.summary, /SIGTERM|WASTED_FINAL_LLM_TURN/, 'must not pollute reply with SIGTERM or run wasted LLM turn');
      } finally {
        roStore.close();
      }
    } finally {
      clearEmittedCompactHints(`${dbPath}::worker-i4334`);
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('E2E (delegate RPC): Worker ctx post --to parent --end aborts delegateRun early, preserves sessionId, lifecycle state, and multi-step usage', async () => {
    const k = await createTestKernel('leaf-i4334-delegate-rpc-');
    try {
      await k.client.upsertActor({
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'agy/gemini-4-neon',
        workDir: k.workDir,
      });
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I4334', title: 'Early-stop after ctx post --end', createdBy: 'user', assigneeId: 'agent1' },
      });
      await k.client.upsertActor({
        id: 'del-w-end',
        kind: 'worker',
        name: 'WorkerRpcEnd',
        parentId: 'agent1',
        issueId: 'I4334',
        status: 'idle',
        model: 'delegate:agy',
        workDir: k.workDir,
      });
      const post = await k.client.postInbox({
        targetActorId: 'del-w-end',
        senderId: 'agent1',
        kind: 'delegate',
        refId: 'I4334',
        payload: { goal: 'Do work and post --end.', issueId: 'I4334' },
      });

      const workerLifecycle = new PersistentWorkerLifecycleManager();
      let sawAbortReason: unknown = null;
      let ranWastedFinalStep = false;

      const acq = await k.client.acquireTurn('del-w-end', 'turn-del-1', { inboxSeqs: [post.inboxSeq] });
      assert.equal(acq.ok, true);
      let res;
      try {
        res = await runDelegateTurn({
          store: k.store,
          client: k.client,
          actor: k.store.actors.get('del-w-end')!,
          peekedInbox: k.store.inbox.peek('del-w-end', 10),
          tracesDir: k.tracesDir,
          sessionId: 'sess-del-1',
          turnId: 'turn-del-1',
          leaseEpoch: acq.leaseEpoch,
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          dbPath: k.dbPath,
          env: { LEAF_STATE_DB: k.dbPath, LEAF_HARNESS_DRIVER: 'agy-stream-json' },
          requireSandboxedDelegate: true,
          workerLifecycle,
          getInterrupted: () => ({ interrupted: false }),
          turnAbort: new AbortController(),
          delegateExecutor: {
            async delegateRun(_req, onEvent, signal) {
              onEvent?.({ type: 'session_opened', externalSessionId: 'del-sid-rpc-1' });
              onEvent?.({
                type: 'usage',
                usage: { inputTokens: 1000, outputTokens: 120, cacheReadTokens: 80_000, contextTokens: 81_000, usageKind: 'step' },
              });
              onEvent?.({ type: 'tool_started', toolName: 'bash', callId: 'c-work', input: { raw: { command: 'npm test' } } });
              onEvent?.({ type: 'tool_ended', toolName: 'bash', callId: 'c-work', output: { text: 'all pass' } });
              assert.equal(signal?.aborted, false, 'normal non-end tool must not abort');

              onEvent?.({
                type: 'usage',
                usage: { inputTokens: 1500, outputTokens: 200, cacheReadTokens: 85_000, contextTokens: 86_500, usageKind: 'step' },
              });
              onEvent?.({ type: 'tool_started', toolName: 'bash', callId: 'c-post', input: { raw: { command: 'ctx post --to parent --end' } } });
              await k.client.postInbox({
                targetActorId: 'agent1',
                senderId: 'del-w-end',
                kind: 'message',
                payload: { text: 'RPC_FINAL_RESULT', end: true, turnId: 'turn-del-1' },
              });
              assert.equal(signal?.aborted, false, 'must wait for active tool to end');
              onEvent?.({ type: 'tool_ended', toolName: 'bash', callId: 'c-post', output: { text: 'posted inboxSeq=2' } });
              sawAbortReason = signal?.aborted ? signal.reason : null;
              if (signal?.aborted) {
                const err = new Error('aborted by runner') as Error & { code: string };
                err.code = 'ABORTED';
                throw err;
              }
              ranWastedFinalStep = true;
              return { exitCode: 0, text: 'wasted', externalSessionId: 'del-sid-rpc-1' };
            },
          },
        });
      } finally {
        await k.client.releaseTurn('del-w-end', 'turn-del-1', acq.leaseEpoch, { outcome: 'released' });
      }

      assert.equal(sawAbortReason, CTX_POST_END_CUTOFF_REASON, 'delegateRun must be aborted with ctx_post_end_cutoff');
      assert.equal(ranWastedFinalStep, false, 'must not run wasted post-delivery step');
      assert.equal(res.status, 'completed', `expected completed, got: ${JSON.stringify(res)}`);
      assert.equal(res.externalSessionId, 'del-sid-rpc-1', 'sessionId must be preserved across RPC abort');
      assert.equal(workerLifecycle.get('del-w-end')?.sessionId, 'del-sid-rpc-1', 'workerLifecycle must record sessionId via clean onTurnEnd');
      assert.equal(res.usage?.inputTokens, 2500, 'multi-step inputTokens must be conserved');
      assert.equal(res.usage?.outputTokens, 320, 'multi-step outputTokens must be conserved');
      assert.equal(res.usage?.cacheReadTokens, 165_000, 'multi-step cacheReadTokens must be conserved');
      assert.equal(res.usage?.contextTokens, 86_500, 'latest step contextTokens must be preserved');

      const parentMsgs = k.store.inbox.peek('agent1', 20);
      assert.equal(parentMsgs.length, 1, 'parent must receive exactly 1 post with no fallback duplicate');
      assert.equal(parentMsgs[0]?.payload.text, 'RPC_FINAL_RESULT');

      // Back-to-back Turn 2 (even within the same millisecond!) must NOT falsely trigger on Turn 1's end=true post
      const post2 = await k.client.postInbox({
        targetActorId: 'del-w-end',
        senderId: 'agent1',
        kind: 'delegate',
        refId: 'I4334',
        payload: { goal: 'Second task without --end yet.', issueId: 'I4334' },
      });
      const acq2 = await k.client.acquireTurn('del-w-end', 'turn-del-2', { inboxSeqs: [post2.inboxSeq] });
      assert.equal(acq2.ok, true);
      let turn2Tool1Aborted = false;
      let res2;
      try {
        res2 = await runDelegateTurn({
          store: k.store,
          client: k.client,
          actor: k.store.actors.get('del-w-end')!,
          peekedInbox: k.store.inbox.peek('del-w-end', 10),
          tracesDir: k.tracesDir,
          sessionId: 'sess-del-2',
          turnId: 'turn-del-2',
          leaseEpoch: acq2.leaseEpoch,
          reserveCents: 0,
          committedSeq: res.committedSeq,
          sealedCalls: 0,
          readTraceBodies: {},
          dbPath: k.dbPath,
          env: { LEAF_STATE_DB: k.dbPath, LEAF_HARNESS_DRIVER: 'agy-stream-json' },
          requireSandboxedDelegate: true,
          workerLifecycle,
          getInterrupted: () => ({ interrupted: false }),
          turnAbort: new AbortController(),
          delegateExecutor: {
            async delegateRun(_req, onEvent, signal) {
              onEvent?.({ type: 'tool_started', toolName: 'bash', callId: 'c-t2-1', input: { raw: { command: 'ls' } } });
              onEvent?.({ type: 'tool_ended', toolName: 'bash', callId: 'c-t2-1', output: { text: 'ok' } });
              turn2Tool1Aborted = Boolean(signal?.aborted);
              return { exitCode: 0, text: 'Turn 2 finished naturally.', externalSessionId: 'del-sid-rpc-1' };
            },
          },
        });
      } finally {
        await k.client.releaseTurn('del-w-end', 'turn-del-2', acq2.leaseEpoch, { outcome: 'released' });
      }
      assert.equal(turn2Tool1Aborted, false, 'Turn 2 must NOT be aborted by Turn 1 ctx post --end');
      assert.equal(res2.status, 'completed');
    } finally {
      await k.cleanup();
    }
  });

  it('Coordinator running ctx post --to user WITHOUT --end followed by another tool call is NOT prematurely killed; explicit --end DOES stop early', async () => {
    const k = await createTestKernel('leaf-i4334-coord-');
    try {
      await k.client.upsertActor({
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'agy/gemini-4-neon',
        workDir: k.workDir,
      });

      // Part A: Coordinator sends `ctx post --to user` WITHOUT `--end`, then runs follow-up `ctx delegate`
      const userMsg1 = await k.client.postInbox({
        targetActorId: 'agent1',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Acknowledge and spawn a worker.' },
      });
      const acq1 = await k.client.acquireTurn('agent1', 'turn-coord-1', { inboxSeqs: [userMsg1.inboxSeq] });
      assert.equal(acq1.ok, true);
      let abortedAfterUserPostWithoutEnd = false;
      let ranFollowUpDelegateTool = false;
      let res1;
      try {
        res1 = await runAgyCliTurn({
          store: k.store,
          client: k.client,
          actor: k.store.actors.get('agent1')!,
          peekedInbox: k.store.inbox.peek('agent1', 10),
          tracesDir: k.tracesDir,
          sessionId: 'sess-coord-1',
          turnId: 'turn-coord-1',
          leaseEpoch: acq1.leaseEpoch,
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          dbPath: k.dbPath,
          runtimeMode: 'agy-cli',
          live: new LiveEventPublisher(k.client, 'agent1', 'turn-coord-1'),
          env: { LEAF_STATE_DB: k.dbPath },
          getInterrupted: () => ({ interrupted: false }),
          turnAbort: new AbortController(),
          executor: async (req) => {
            req.onEvent({ type: 'session', sessionId: 'coord-sid-1' } as never);
            req.onEvent({ type: 'tool_start', toolName: 'bash', callId: 'c-user-post', input: { command: 'ctx post --to user -m "收到，这就派发"' } } as never);
            await k.client.postInbox({
              targetActorId: 'user',
              senderId: 'agent1',
              kind: 'message',
              payload: { body: '收到，这就派发', turnId: 'turn-coord-1' },
            });
            req.onEvent({ type: 'tool_end', toolName: 'bash', callId: 'c-user-post', output: { stdout: 'posted' } } as never);
            abortedAfterUserPostWithoutEnd = Boolean(req.signal?.aborted);

            if (!req.signal?.aborted) {
              req.onEvent({ type: 'tool_start', toolName: 'bash', callId: 'c-delegate', input: { command: 'ctx delegate --goal ...' } } as never);
              ranFollowUpDelegateTool = true;
              req.onEvent({ type: 'tool_end', toolName: 'bash', callId: 'c-delegate', output: { stdout: 'delegated' } } as never);
            }
            req.onEvent({ type: 'result', sessionId: 'coord-sid-1', text: 'Done dispatching.' } as never);
            return { exitCode: 0, stderr: '' };
          },
        });
      } finally {
        await k.client.releaseTurn('agent1', 'turn-coord-1', acq1.leaseEpoch, { outcome: 'released' });
      }

      assert.equal(abortedAfterUserPostWithoutEnd, false, 'ctx post --to user WITHOUT --end must NOT abort coordinator');
      assert.equal(ranFollowUpDelegateTool, true, 'follow-up tool call after non-end ctx post MUST execute');
      assert.equal(res1.status, 'completed');
      assert.equal(res1.externalSessionId, 'coord-sid-1');

      // Part B: Coordinator sends `ctx post --to user --end` -> stops early cleanly
      const userMsg2 = await k.client.postInbox({
        targetActorId: 'agent1',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Quick status answer.' },
      });
      const acq2 = await k.client.acquireTurn('agent1', 'turn-coord-2', { inboxSeqs: [userMsg2.inboxSeq] });
      assert.equal(acq2.ok, true);
      let abortedOnExplicitEnd = false;
      let res2;
      try {
        res2 = await runAgyCliTurn({
          store: k.store,
          client: k.client,
          actor: k.store.actors.get('agent1')!,
          peekedInbox: k.store.inbox.peek('agent1', 10),
          tracesDir: k.tracesDir,
          sessionId: 'sess-coord-2',
          turnId: 'turn-coord-2',
          leaseEpoch: acq2.leaseEpoch,
          reserveCents: 0,
          committedSeq: res1.committedSeq,
          sealedCalls: 0,
          readTraceBodies: {},
          dbPath: k.dbPath,
          runtimeMode: 'agy-cli',
          live: new LiveEventPublisher(k.client, 'agent1', 'turn-coord-2'),
          env: { LEAF_STATE_DB: k.dbPath },
          getInterrupted: () => ({ interrupted: false }),
          turnAbort: new AbortController(),
          executor: async (req) => {
            req.onEvent({ type: 'session', sessionId: 'coord-sid-1' } as never);
            req.onEvent({
              type: 'usage',
              scope: 'step',
              usage: { inputTokens: 2000, outputTokens: 90, cacheReadTokens: 120_000, contextTokens: 122_000, usageKind: 'step' },
            } as never);
            req.onEvent({ type: 'tool_start', toolName: 'bash', callId: 'c-user-end', input: { command: 'ctx post --to user --end -m "一切正常"' } } as never);
            await k.client.postInbox({
              targetActorId: 'user',
              senderId: 'agent1',
              kind: 'message',
              payload: { body: '一切正常', end: true, turnId: 'turn-coord-2' },
            });
            assert.equal(req.signal?.aborted, false, 'must wait for active tool to end before aborting');
            req.onEvent({ type: 'tool_end', toolName: 'bash', callId: 'c-user-end', output: { stdout: 'posted' } } as never);
            abortedOnExplicitEnd = Boolean(req.signal?.aborted);
            return {
              exitCode: req.signal?.aborted ? null : 0,
              aborted: Boolean(req.signal?.aborted),
              stderr: req.signal?.aborted ? 'terminated by SIGTERM' : '',
            };
          },
        });
      } finally {
        await k.client.releaseTurn('agent1', 'turn-coord-2', acq2.leaseEpoch, { outcome: 'released' });
      }

      assert.equal(abortedOnExplicitEnd, true, 'explicit ctx post --to user --end must stop coordinator early');
      assert.equal(res2.status, 'completed');
      assert.equal(res2.reason, undefined);
      assert.equal(res2.externalSessionId, 'coord-sid-1', 'sessionId must be preserved');
      const coordAsst2 = k.store.messages.listByActor('agent1').filter((m) => m.role === 'assistant').at(-1);
      assert.equal((coordAsst2?.meta as Record<string, unknown> | undefined)?.endedByCtxPost, true);
      assert.equal((coordAsst2?.meta as Record<string, unknown> | undefined)?.zeroDeliveryGuard, undefined);
    } finally {
      await k.cleanup();
    }
  });

  it('Blocker 2: execd delegate.cancel with ctx_post_end_cutoff preserves background tasks, waits for child exit drain, and does not evict persistent home', async () => {
    const ac = new AbortController();
    let childExited = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => { resolveDone = r; });
    ac.signal.addEventListener('abort', () => {
      setTimeout(() => {
        childExited = true;
        resolveDone();
      }, 80);
    }, { once: true });

    let killedByOriginCallCount = 0;
    let killedByActorCount = 0;
    let closedSessionCount = 0;
    const activeEntry = {
      actorId: 'del-w-bg',
      controller: ac,
      done,
      evictHomeOnExit: false,
    };
    const activeDelegates = new Map([['run-post-end-1', activeEntry]]);
    const res = await cancelDaemonDelegateOrActor(
      {
        activeDelegates: activeDelegates as never,
        inFlightControllers: new Map(),
        backgroundTasks: {
          killByOriginCallId: async () => {
            killedByOriginCallCount += 1;
            return ['bg-1'];
          },
          killActorTasks: async () => {
            killedByActorCount += 1;
            return ['bg-1'];
          },
        } as never,
        delegateAdapter: {
          closeSession: async () => {
            closedSessionCount += 1;
            return 1;
          },
        } as never,
      },
      { runId: 'run-post-end-1', reason: CTX_POST_END_CUTOFF_REASON },
    );

    assert.equal(res.cancelled, true);
    assert.equal(childExited, true, 'delegate.cancel must wait for active delegate child exit (direct.done) before returning');
    assert.equal(killedByOriginCallCount, 0, 'ctx_post_end_cutoff must NOT kill origin-bound background tasks');
    assert.equal(killedByActorCount, 0, 'ctx_post_end_cutoff must NOT kill actor background tasks');
    assert.equal(closedSessionCount, 0, 'ctx_post_end_cutoff must not prematurely force-close persistentPool before drain');
    assert.equal(activeEntry.evictHomeOnExit, false, 'ctx_post_end_cutoff must NOT mark persistent home for eviction');
  });

  it('Blocker 3: driver capability gates cutoffOnCtxPostEnd (enabled only for AgyStreamJsonDriver; disabled by default for Codex & Claude, overridable explicitly)', async () => {
    assert.equal(new AgyStreamJsonDriver().capabilities().supportsPostEndEarlyCutoff, true);
    assert.equal(Boolean(new OarCodexDriver().capabilities().supportsPostEndEarlyCutoff), false);
    assert.equal(Boolean(new OarClaudeDriver().capabilities().supportsPostEndEarlyCutoff), false);
    assert.equal(Boolean(new MockHarnessDriver().capabilities().supportsPostEndEarlyCutoff), false);

    const k = await createTestKernel('leaf-i4334-cap-gate-');
    try {
      await k.client.upsertActor({
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'agy/gemini-4-neon',
        workDir: k.workDir,
      });
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I4334', title: 'Capability gating', createdBy: 'user', assigneeId: 'agent1' },
      });

      for (const cli of ['codex', 'claude'] as const) {
        const workerId = `del-w-${cli}`;
        await k.client.upsertActor({
          id: workerId,
          kind: 'worker',
          name: `Worker-${cli}`,
          parentId: 'agent1',
          issueId: 'I4334',
          status: 'idle',
          model: `delegate:${cli}`,
          workDir: k.workDir,
        });
        const post = await k.client.postInbox({
          targetActorId: workerId,
          senderId: 'agent1',
          kind: 'delegate',
          refId: 'I4334',
          payload: { goal: `Run on ${cli}`, issueId: 'I4334' },
        });
        const acq = await k.client.acquireTurn(workerId, `turn-${cli}-1`, { inboxSeqs: [post.inboxSeq] });
        assert.equal(acq.ok, true);
        let abortedOnToolEnd = false;
        let res;
        try {
          res = await runDelegateTurn({
            store: k.store,
            client: k.client,
            actor: k.store.actors.get(workerId)!,
            peekedInbox: k.store.inbox.peek(workerId, 10),
            tracesDir: k.tracesDir,
            sessionId: `sess-${cli}-1`,
            turnId: `turn-${cli}-1`,
            leaseEpoch: acq.leaseEpoch,
            reserveCents: 0,
            committedSeq: 0,
            sealedCalls: 0,
            readTraceBodies: {},
            dbPath: k.dbPath,
            env: { LEAF_STATE_DB: k.dbPath },
            requireSandboxedDelegate: true,
            getInterrupted: () => ({ interrupted: false }),
            turnAbort: new AbortController(),
            delegateExecutor: {
              async delegateRun(_req, onEvent, signal) {
                onEvent?.({ type: 'tool_started', toolName: 'bash', callId: 'c-end', input: { raw: { command: 'ctx post --to parent --end' } } });
                await k.client.postInbox({
                  targetActorId: 'agent1',
                  senderId: workerId,
                  kind: 'message',
                  payload: { text: `DONE_${cli}`, end: true, turnId: `turn-${cli}-1` },
                });
                onEvent?.({ type: 'tool_ended', toolName: 'bash', callId: 'c-end', output: { text: 'posted' } });
                abortedOnToolEnd = Boolean(signal?.aborted);
                return { exitCode: 0, text: `Finished ${cli}`, externalSessionId: `sid-${cli}-1` };
              },
            },
          });
        } finally {
          await k.client.releaseTurn(workerId, `turn-${cli}-1`, acq.leaseEpoch, { outcome: 'released' });
        }
        assert.equal(abortedOnToolEnd, false, `delegate:${cli} MUST NOT early-abort on ctx post --end without supportsPostEndEarlyCutoff`);
        assert.equal(res.status, 'completed');
      }

      // Explicit override cutoffOnCtxPostEnd: true works on non-agy drivers in tests
      const postOverride = await k.client.postInbox({
        targetActorId: 'del-w-codex',
        senderId: 'agent1',
        kind: 'delegate',
        refId: 'I4334',
        payload: { goal: 'Explicit override', issueId: 'I4334' },
      });
      const acqOv = await k.client.acquireTurn('del-w-codex', 'turn-codex-override', { inboxSeqs: [postOverride.inboxSeq] });
      assert.equal(acqOv.ok, true);
      let abortedWithOverride = false;
      let resOv;
      try {
        resOv = await runDelegateTurn({
          store: k.store,
          client: k.client,
          actor: k.store.actors.get('del-w-codex')!,
          peekedInbox: k.store.inbox.peek('del-w-codex', 10),
          tracesDir: k.tracesDir,
          sessionId: 'sess-codex-override',
          turnId: 'turn-codex-override',
          leaseEpoch: acqOv.leaseEpoch,
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          dbPath: k.dbPath,
          env: { LEAF_STATE_DB: k.dbPath },
          requireSandboxedDelegate: true,
          cutoffOnCtxPostEnd: true,
          getInterrupted: () => ({ interrupted: false }),
          turnAbort: new AbortController(),
          delegateExecutor: {
            async delegateRun(_req, onEvent, signal) {
              onEvent?.({ type: 'tool_started', toolName: 'bash', callId: 'c-ov', input: { raw: { command: 'ctx post --to parent --end' } } });
              await k.client.postInbox({
                targetActorId: 'agent1',
                senderId: 'del-w-codex',
                kind: 'message',
                payload: { text: 'DONE_OVERRIDE', end: true, turnId: 'turn-codex-override' },
              });
              onEvent?.({ type: 'tool_ended', toolName: 'bash', callId: 'c-ov', output: { text: 'posted' } });
              abortedWithOverride = Boolean(signal?.aborted);
              return { exitCode: signal?.aborted ? null : 0, aborted: Boolean(signal?.aborted), text: '', externalSessionId: 'sid-codex-ov' };
            },
          },
        });
      } finally {
        await k.client.releaseTurn('del-w-codex', 'turn-codex-override', acqOv.leaseEpoch, { outcome: 'released' });
      }
      assert.equal(abortedWithOverride, true, 'explicit cutoffOnCtxPostEnd: true override must trigger early cutoff');
      assert.equal(resOv.status, 'completed');
    } finally {
      await k.cleanup();
    }
  });

  it('Blocker 4 + bonus: late inbox_interrupt during ctx_post_end_cutoff SIGTERM teardown still settles as clean completed, and folds top-level usageKind/contextTokens', async () => {
    const k = await createTestKernel('leaf-i4334-late-preempt-');
    try {
      await k.client.upsertActor({
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'agy/gemini-4-neon',
        workDir: k.workDir,
      });
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I4334', title: 'Late preempt race', createdBy: 'user', assigneeId: 'agent1' },
      });
      await k.client.upsertActor({
        id: 'del-w-race',
        kind: 'worker',
        name: 'WorkerRace',
        parentId: 'agent1',
        issueId: 'I4334',
        status: 'idle',
        model: 'delegate:agy',
        workDir: k.workDir,
      });
      const post = await k.client.postInbox({
        targetActorId: 'del-w-race',
        senderId: 'agent1',
        kind: 'delegate',
        refId: 'I4334',
        payload: { goal: 'Finish and post --end.', issueId: 'I4334' },
      });

      const acq = await k.client.acquireTurn('del-w-race', 'turn-race-1', { inboxSeqs: [post.inboxSeq] });
      assert.equal(acq.ok, true);
      const turnAbort = new AbortController();
      let interruptedState: { interrupted: boolean; reason?: string } = { interrupted: false };
      let triggerStepInterrupt: ((reason: string) => void) | null = null;
      let res;
      try {
        res = await runDelegateTurn({
          store: k.store,
          client: k.client,
          actor: k.store.actors.get('del-w-race')!,
          peekedInbox: k.store.inbox.peek('del-w-race', 10),
          tracesDir: k.tracesDir,
          sessionId: 'sess-race-1',
          turnId: 'turn-race-1',
          leaseEpoch: acq.leaseEpoch,
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          dbPath: k.dbPath,
          env: { LEAF_STATE_DB: k.dbPath, LEAF_HARNESS_DRIVER: 'agy-stream-json' },
          requireSandboxedDelegate: true,
          turnAbort,
          getInterrupted: () => interruptedState,
          registerStepBoundaryInterrupt: (fn) => { triggerStepInterrupt = fn; },
          delegateExecutor: {
            async delegateRun(_req, onEvent, signal) {
              onEvent?.({ type: 'session_opened', externalSessionId: 'sid-race-1' });
              // Emit RuntimeEventBody-shaped usage_updated with top-level usageKind & contextTokens
              onEvent?.({
                type: 'usage_updated',
                usageKind: 'step',
                contextTokens: 90_000,
                usage: { inputTokens: 1100, outputTokens: 100, cacheReadTokens: 88_900 },
              });
              onEvent?.({
                type: 'usage_updated',
                usageKind: 'step',
                contextTokens: 95_000,
                usage: { inputTokens: 1400, outputTokens: 150, cacheReadTokens: 93_600 },
              });
              onEvent?.({ type: 'tool_started', toolName: 'bash', callId: 'c-end', input: { raw: { command: 'ctx post --to parent --end' } } });
              await k.client.postInbox({
                targetActorId: 'agent1',
                senderId: 'del-w-race',
                kind: 'message',
                payload: { text: 'RACE_FINAL_RESULT', end: true, turnId: 'turn-race-1' },
              });
              onEvent?.({ type: 'tool_ended', toolName: 'bash', callId: 'c-end', output: { text: 'posted' } });
              assert.equal(signal?.aborted, true, 'ctx_post_end_cutoff must fire on tool_ended');
              assert.equal(signal?.reason, CTX_POST_END_CUTOFF_REASON);

              // Simulate late inbox_interrupt arriving during SIGTERM teardown window!
              interruptedState = { interrupted: true, reason: 'inbox_interrupt' };
              triggerStepInterrupt?.('inbox_interrupt');
              if (!turnAbort.signal.aborted) turnAbort.abort('inbox_interrupt');

              const err = new Error('aborted during teardown') as Error & { code: string };
              err.code = 'ABORTED';
              throw err;
            },
          },
        });
      } finally {
        await k.client.releaseTurn('del-w-race', 'turn-race-1', acq.leaseEpoch, { outcome: 'released' });
      }

      assert.equal(res.status, 'completed', `late inbox_interrupt during post-end teardown must still complete cleanly, got: ${JSON.stringify(res)}`);
      assert.equal(res.reason, undefined, 'must not carry inbox_interrupt reason');
      assert.equal(res.externalSessionId, 'sid-race-1', 'sessionId must be preserved');
      assert.equal(res.usage?.inputTokens, 2500, 'top-level usageKind=step events must accumulate inputTokens');
      assert.equal(res.usage?.outputTokens, 250, 'top-level usageKind=step events must accumulate outputTokens');
      assert.equal(res.usage?.contextTokens, 95_000, 'top-level contextTokens must be preserved');
      const asst = k.store.messages.listByActor('del-w-race').filter((m) => m.role === 'assistant').at(-1);
      assert.equal((asst?.meta as Record<string, unknown> | undefined)?.endedByCtxPost, true);
      assert.equal((asst?.meta as Record<string, unknown> | undefined)?.zeroDeliveryGuard, undefined);
    } finally {
      await k.cleanup();
    }
  });
});

describe('settlement after ctx post --end never masks timeouts or missing-result-frame exits, and excludes --when timers', () => {
  for (const tail of ['watchdog', 'silent exit', 'missing result frame', 'executor timeout', 'progress only'] as const) {
    const progressOnly = tail === 'progress only';
    it(`fails and schedules retry instead of forging exitCode 0 after ${tail}`, async () => {
      const k = await createTestKernel('leaf-i5201-f5-');
      try {
        const actorId = 'worker-i5201';
        await k.client.upsertActor({ id: 'root', kind: 'root', name: 'root', status: 'idle', model: 'mock' });
        await k.client.request({
          op: 'issue.create', issue: { id: 'I5201', title: 'Delivery', createdBy: 'user', assigneeId: 'root' },
        });
        await k.client.upsertActor({
          id: actorId, kind: 'worker', name: actorId, parentId: 'root', status: 'idle',
          model: 'delegate:codex', workDir: k.workDir, issueId: 'I5201',
        });
        const { inboxSeq } = await k.client.postInbox({
          targetActorId: actorId, senderId: 'root', kind: 'delegate', refId: 'I5201', payload: { goal: 'Report' },
        });
        let postExitCode: number | undefined;
        const delegateExecutor: DelegateExecutor = {
          async runDelegate(req, _onEvent, signal) {
            const result = await runCtxMain(
              ['post', '--to', 'parent', '--read', 'soon', ...(progressOnly ? [] : ['--end']), '-m', 'report'],
              { env: req.runtimeEnv, cwd: req.cwd },
            );
            postExitCode = result.exitCode;
            if (tail === 'silent exit') return { exitCode: null, text: '' };
            if (tail === 'missing result frame') {
              const message = 'Stream-JSON process exited with code 0 without terminal result frame';
              return {
                exitCode: 1, text: '', error: message,
                structuredFailure: { kind: 'runtime_exited', code: 'missing_result_frame', message, retryable: true },
              };
            }
            if (tail === 'executor timeout') return { exitCode: 1, timedOut: true, text: '' };
            assert.ok(signal);
            if (!signal.aborted) await once(signal, 'abort');
            return { exitCode: null, aborted: true, text: '', stderr: 'SIGTERM' };
          },
        };
        const summary = await runTurnLoop({
          actorId, sessionId: 'sess-i5201', dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
          delegateExecutor, retryMaxAttempts: 3,
          timeoutPolicy: {
            setupTimeoutMs: 5000, idleNoOutputTimeoutMs: 700, activeToolGraceMs: 5000,
            hardTurnTimeoutMs: 10000, cancelGraceMs: 50,
          },
        });
        assert.equal(postExitCode, 0);
        const meta = k.store.messages.listByActor(actorId).find((m) => m.role === 'assistant')?.meta;
        assert.ok(meta);
        if (tail === 'watchdog' || progressOnly) {
          assert.equal((meta.timeoutSnapshot as { reason: string }).reason, 'turn_timeout:no_output');
        }
        assert.equal(summary.status, 'failed', `expected failed status for ${tail}, got ${summary.status}`);
        assert.equal(summary.retryAttempt, 1);
        assert.deepEqual(summary.drainedInboxSeqs, [], 'must NOT drain inboxSeq on timeout or abnormal missing-result-frame exit');
        if (tail === 'watchdog' || tail === 'executor timeout' || progressOnly) {
          assert.equal(meta.timedOut, true);
        }
        if (tail === 'missing result frame') {
          assert.equal(meta.exitCode, 1);
          assert.match(summary.reason ?? '', /without terminal result frame|missing_result_frame|delegate_exit_code:1/);
        }
        if (!progressOnly) {
          assert.equal(meta.endedByCtxPost, true);
        }
        const attempts = k.db.raw.prepare('SELECT status FROM turn_attempt_inbox WHERE inbox_seq = ?').all(inboxSeq) as Array<{ status: string }>;
        assert.deepEqual(attempts.map((a) => a.status), ['failed']);
      } finally {
        await k.cleanup();
      }
    });
  }

  it('excludes --when delayed/periodic scheduled messages and non-parent posts from endedByCtxPost and postEndCutoff', async () => {
    const k = await createTestKernel('leaf-i5201-when-');
    try {
      await k.client.upsertActor({ id: 'root', kind: 'root', name: 'root', status: 'idle', model: 'mock' });
      await k.client.upsertActor({ id: 'sibling-w', kind: 'worker', name: 'sibling-w', parentId: 'root', status: 'idle', model: 'mock' });
      await k.client.request({
        op: 'issue.create', issue: { id: 'I5201', title: 'Scheduled timer exclusion', createdBy: 'user', assigneeId: 'root' },
      });
      await k.client.upsertActor({
        id: 'w-when', kind: 'worker', name: 'w-when', parentId: 'root', status: 'idle',
        model: 'delegate:agy', workDir: k.workDir, issueId: 'I5201',
      });
      await k.client.postInbox({
        targetActorId: 'w-when', senderId: 'root', kind: 'delegate', refId: 'I5201', payload: { goal: 'Schedule reminder and continue work' },
      });

      let abortedDuringFollowupTool = false;
      const delegateExecutor: DelegateExecutor = {
        async runDelegate(req, onEvent, signal) {
          // 1. Delayed `--to parent --when 30m --end` and periodic `--to w-when --when 'every 2h' --end`
          // MUST NOT mark endedByCtxPost or trigger early postEndCutoff!
          onEvent?.({ type: 'tool_started', toolName: 'bash', callId: 'c-when-1', input: { raw: { command: 'ctx post --to parent --when 30m --end' } } });
          const timerRes = await runCtxMain(
            ['post', '--to', 'parent', '--when', '30m', '--end', '-m', 'delayed parent check'],
            { env: req.runtimeEnv, cwd: req.cwd },
          );
          assert.equal(timerRes.exitCode, 0);
          const periodicRes = await runCtxMain(
            ['post', '--to', 'w-when', '--when', 'every 2h', '--end', '-m', 'periodic self check'],
            { env: req.runtimeEnv, cwd: req.cwd },
          );
          assert.equal(periodicRes.exitCode, 0);
          const selfImmediateRes = await runCtxMain(
            ['post', '--to', 'w-when', '--end', '-m', 'immediate self note'],
            { env: req.runtimeEnv, cwd: req.cwd },
          );
          assert.equal(selfImmediateRes.exitCode, 0);
          onEvent?.({ type: 'tool_ended', toolName: 'bash', callId: 'c-when-1', output: { raw: 'scheduled' } });

          // 2. Non-parent post with `end: true` MUST NOT mark endedByCtxPost or trigger early cutoff for a worker!
          const kc = new KernelClient(k.sockPath);
          await kc.connect();
          await kc.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'sibling-w',
              senderId: 'w-when',
              kind: 'message',
              payload: { body: 'ping sibling', end: true, turnId: req.runtimeEnv?.LEAF_TURN_ID },
            },
          });
          await kc.close();
          onEvent?.({ type: 'tool_started', toolName: 'bash', callId: 'c-work-2', input: { raw: { command: 'git commit' } } });
          await new Promise((r) => setTimeout(r, 80));
          abortedDuringFollowupTool = Boolean(signal?.aborted);
          onEvent?.({ type: 'tool_ended', toolName: 'bash', callId: 'c-work-2', output: { raw: 'committed' } });
          return { exitCode: 0, text: 'Completed without premature post-end cutoff.' };
        },
      };

      const summary = await runTurnLoop({
        actorId: 'w-when',
        sessionId: 'sess-w-when',
        dbPath: k.dbPath,
        tracesDir: k.tracesDir,
        socketPath: k.sockPath,
        delegateExecutor,
        cutoffOnCtxPostEnd: true,
      });
      assert.equal(summary.status, 'completed', summary.reason);
      assert.equal(abortedDuringFollowupTool, false, '--when delayed timer or non-parent post must NEVER trigger postEndCutoff');
      const asstMeta = k.store.messages.listByActor('w-when').find((m) => m.role === 'assistant')?.meta;
      assert.ok(asstMeta);
      assert.equal(asstMeta.endedByCtxPost, undefined, 'endedByCtxPost must remain false/omitted when only --when or non-parent posts used --end');
    } finally {
      await k.cleanup();
    }
  });
});

describe('execd DelegateAdapter tool_updated events reset Runner turn watchdog liveness', () => {
  it('keeps a long-running sandboxed delegate tool alive past activeToolGraceMs when streaming tool_updated, while still killing a genuinely silent tool', async () => {
    const tmpDir = makeTempDir('leaf-i4285-wd-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const workDir = path.join(tmpDir, 'worktree');
    const kernelSock = path.join(tmpDir, 'kernel.sock');
    const execdSock = path.join(tmpDir, 'execd.sock');
    const mockAgy = path.join(tmpDir, 'mock-agy-long-tool.mjs');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    // Reads mode from prompt/env via LEAF_TEST_SILENT_TOOL:
    // - active mode: starts a tool, emits agy step_update tool_call RUNNING (which maps to tool_updated)
    //   every 120ms for 2200ms (> 2 watchdog ticks and > 5x activeToolGraceMs=400ms), then completes.
    // - silent mode: starts a tool and produces zero further events until terminated by watchdog.
    await fsp.writeFile(
      mockAgy,
      `#!/usr/bin/env node
const emit = (o) => console.log(JSON.stringify(o));
let stdin = "";
if (!process.stdin.isTTY) {
  for await (const chunk of process.stdin) stdin += chunk.toString("utf8");
}
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(path.join(tmpDir, 'prompt.txt'))}, stdin);
const silent = stdin.includes("SILENT_TOOL_MODE");
emit({ event: "step_update", step_update: { step_type: "tool_call", call_id: "long-cmd-1", tool_name: "run_command", input: { command: "npm test" }, state: "RUNNING" } });
if (silent) {
  for (let i = 0; i < 63; i++) {
    emit({ event: "step_update", step_update: { step_type: "tool_call", state: "RUNNING", step_index: i, name: "read_file" } });
    emit({ event: "step_update", step_update: { step_type: "tool_result", step_index: i, output: "ok" } });
  }
  emit({ event: "step_update", step_update: { step_type: "tool_result", step_index: 62, output: "late duplicate" } });
  emit({ event: "step_update", step_update: { step_type: "tool_call", state: "RUNNING", step_index: 70, name: "run_command", input: { command: "curl --token SECRET" } } });
  const hold = setInterval(() => {}, 10_000);
  process.on("SIGTERM", () => { clearInterval(hold); process.exit(0); });
} else {
  let ticks = 0;
  const interval = setInterval(() => {
    ticks += 1;
    emit({ event: "step_update", step_update: { step_type: "tool_call", call_id: "long-cmd-1", state: "RUNNING" } });
    if (ticks >= 18) {
      clearInterval(interval);
      emit({ event: "step_update", step_update: { step_type: "tool_result", call_id: "long-cmd-1", tool_name: "run_command", output: "all tests passed", is_error: false } });
      emit({ event: "result", result: { status: "SUCCESS", response: "long build completed cleanly" } });
    }
  }, 120);
  process.on("SIGTERM", () => { clearInterval(interval); process.exit(0); });
}
`,
      { mode: 0o755 },
    );

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: kernelSock, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();

    const daemon = createTestExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      env: {
        PATH: process.env.PATH,
        HOME: tmpDir,
        LEAF_DELEGATE_AGY_BIN: mockAgy,
        LEAF_HARNESS_DRIVER: 'agy-stream-json',
      },
      worktreeGc: false,
      log: () => {},
    });
    await daemon.start();

    const execdClient = createExecdClient({ socketPath: execdSock });
    const kClient = new KernelClient(kernelSock);
    const client = new BoundaryClient(kernelSock);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const timeoutPolicy = {
      setupTimeoutMs: 5_000,
      idleNoOutputTimeoutMs: 5_000,
      activeToolGraceMs: 400,
      hardTurnTimeoutMs: 15_000,
      cancelGraceMs: 100,
    };

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-i4285', kind: 'root', name: 'proj-i4285', status: 'idle', model: 'mock', workDir, budgetCents: 10_000 },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I4285', num: 4285, title: 'tool_updated watchdog liveness', status: 'doing', projectId: 'proj-i4285' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-progress', kind: 'worker', name: 'w-progress', parentId: 'proj-i4285', projectId: 'proj-i4285',
          status: 'idle', model: 'delegate:agy', workDir, budgetCents: 10_000, issueId: 'I4285',
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-progress', senderId: 'proj-i4285', kind: 'delegate', refId: 'I4285', payload: { goal: 'ACTIVE_TOOL_MODE' } },
      });

      const liveEvents: Array<{ kind: string; text?: string; meta?: Record<string, unknown> }> = [];
      let liveIssueId: string | null = 'I4285';
      let liveMainInputSeq: number | undefined;
      const live = {
        getIssueId: () => liveIssueId,
        setIssueId: (id: string | null) => { liveIssueId = id; },
        getMainInputSeq: () => liveMainInputSeq,
        setMainInputSeq: (seq: number | undefined) => { liveMainInputSeq = seq; },
        emit(ev: { kind: 'tool_start' | 'tool_end' | 'status'; toolName?: string; text?: string; exitCode?: number; meta?: Record<string, unknown> }) {
          liveEvents.push(ev);
        },
        emitDelta(kind: 'thinking' | 'token' | 'tool_stdout', text: string) {
          liveEvents.push({ kind, text });
        },
        flush() {},
        close() {},
      };

      const acqProgress = await client.acquireTurn('w-progress', 'turn-progress-1');
      const startedAt = Date.now();
      const progressSummary = await runDelegateTurn({
        actor: store.actors.get('w-progress')!,
        peekedInbox: store.inbox.peek('w-progress'),
        store,
        client,
        tracesDir,
        sessionId: 'sess-progress-1',
        turnId: 'turn-progress-1',
        leaseEpoch: acqProgress.ok ? acqProgress.leaseEpoch : undefined,
        reserveCents: 5,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: execdClient as unknown as DelegateExecutor,
        live,
        ephemeralHome: true,
        timeoutPolicy,
      });
      const elapsedMs = Date.now() - startedAt;

      assert.equal(progressSummary.status, 'completed', `expected completed turn, got ${progressSummary.status} (${progressSummary.reason ?? 'no reason'})`);
      assert.equal(progressSummary.finalReplyText, 'long build completed cleanly');
      assert.ok(elapsedMs >= 1_800, `expected long tool to run well past activeToolGraceMs=400ms, got ${elapsedMs}ms`);
      assert.equal(liveEvents.filter((e) => e.kind === 'tool_start').length, 1, 'tool_updated must not inflate tool_start events');
      assert.equal(liveEvents.filter((e) => e.kind === 'tool_end').length, 1, 'tool_updated must not inflate tool_end events');
      const statusUpdates = liveEvents.filter(
        (e) => e.kind === 'status' && e.text === 'running' && e.meta?.callId === 'long-cmd-1' && e.meta?.progress === 'running',
      );
      assert.ok(statusUpdates.length >= 10, `expected live status updates forwarded from tool_updated, got ${statusUpdates.length}`);

      const readMeta = (actorId: string) => JSON.parse((kdb.raw.prepare(
        "SELECT meta FROM messages_meta WHERE actor_id = ? AND role = 'assistant' ORDER BY rowid DESC LIMIT 1",
      ).get(actorId) as { meta: string }).meta);
      const completed = readMeta('w-progress');
      assert.equal(completed.timeoutSnapshot, undefined);
      assert.equal(completed.steps[0].status, 'done');
      assert.ok(completed.steps[0].endTs >= completed.steps[0].ts);

      // Control: identical timeoutPolicy with a genuinely silent tool MUST still fire turn_timeout:no_output.
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-silent', kind: 'worker', name: 'w-silent', parentId: 'proj-i4285', projectId: 'proj-i4285',
          status: 'idle', model: 'delegate:agy', workDir, budgetCents: 10_000, issueId: 'I4285',
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-silent', senderId: 'proj-i4285', kind: 'delegate', refId: 'I4285', payload: { goal: 'SILENT_TOOL_MODE' } },
      });

      const runSilent = async (turnId: string) => {
        const acqSilent = await client.acquireTurn('w-silent', turnId);
        assert.ok(acqSilent.ok);
        const retry = queryRunningRetries(kdb.raw, ['w-silent']).get('w-silent');
        if (turnId === 'turn-silent-1') assert.equal(retry, undefined);
        else {
          assert.equal(retry?.attempt, 2);
          assert.equal(retry?.lastError, 'turn_timeout:no_output');
        }
        const result = await runDelegateTurn({
          actor: store.actors.get('w-silent')!,
          peekedInbox: store.inbox.peek('w-silent'),
          store,
          client,
          tracesDir,
          sessionId: 'sess-' + turnId,
          turnId,
          leaseEpoch: acqSilent.leaseEpoch,
          reserveCents: 5,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          delegateExecutor: execdClient as unknown as DelegateExecutor,
          ephemeralHome: true,
          timeoutPolicy,
        });
        await client.releaseTurn('w-silent', turnId, acqSilent.leaseEpoch);
        return result;
      };
      const silentSummary = await runSilent('turn-silent-1');
      assert.equal(silentSummary.retryExhausted, false);
      assert.equal(silentSummary.status, 'failed');
      assert.equal(silentSummary.reason, 'turn_timeout:no_output');
      const { steps, timeoutSnapshot: snapshot } = readMeta('w-silent');
      assert.equal(steps.length, 65);
      assert.equal(steps[64].callId, 'step:70');
      assert.equal(steps[64].status, 'running');
      assert.equal(steps[64].endTs, undefined);
      assert.equal(steps[0].status, 'running');
      assert.equal(steps[0].endTs, undefined);
      assert.equal(snapshot.reason, silentSummary.reason);
      assert.equal(snapshot.thresholdMs, timeoutPolicy.activeToolGraceMs);
      assert.ok(snapshot.lastProgressAtMs >= startedAt);
      assert.ok(snapshot.lastRawFrameAtMs >= snapshot.lastProgressAtMs);
      assert.equal(snapshot.noFrameMs, snapshot.capturedAtMs - snapshot.lastRawFrameAtMs);
      assert.ok(snapshot.noFrameMs >= timeoutPolicy.activeToolGraceMs - 1);
      assert.deepEqual(snapshot.activeTools.map((t: { callId: string }) => t.callId), ['long-cmd-1', 'step:70']);
      assert.equal(snapshot.activeTools[1].toolName, 'run_command');
      assert.match(snapshot.activeTools[1].inputSummary, /curl/);
      assert.doesNotMatch(JSON.stringify(snapshot), /SECRET/);

      // Retryable failure atomically quarantines the actor in boundary.commit to prevent backoff TOCTOU.
      assert.equal(silentSummary.quarantinedAtCommit, true);
      const blockedRetry = await client.acquireTurn('w-silent', 'turn-silent-blocked');
      assert.equal(blockedRetry.ok, false);
      assert.equal(blockedRetry.reason, 'actor_quarantined');

      // Clear retry backoff quarantine via actor.resume so turn-silent-2 can run immediately without sleeping.
      await kClient.request({ op: 'actor.resume', actorId: 'w-silent' });

      // The kernel must preserve guidance across attempts and drain on recurrence.
      const retry = await runSilent('turn-silent-2');
      const prompt = fs.readFileSync(path.join(tmpDir, 'prompt.txt'), 'utf8');
      assert.match(prompt, /run_command curl .*0\.4s.*Split or time-box/);
      assert.doesNotMatch(prompt, /SECRET/);
      assert.equal(retry.retryExhausted, true);
      assert.equal(retry.retryAfterMs, undefined);
      assert.equal(store.inbox.peek('w-silent').length, 0);
      const alerts = store.inbox.peek('proj-i4285').filter(m => m.kind === 'alert' && m.senderId === 'w-silent');
      assert.equal(alerts.length, 1);
      assert.match(String(alerts[0]!.payload.detail), /run_command curl .*0\.4s/);
      assert.doesNotMatch(JSON.stringify(alerts), /SECRET/);
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await daemon.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('runApiHarnessTurn real timeoutMs, persistent effort, and TurnWatchdog enforcement', () => {
  it('aborts a hanging API provider (even when ignoring AbortSignal) at timeoutMs and releases Kernel turn lease', async () => {
    const env = await createRealKernelEnv('leaf-i4135-hang-prov-');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'api-hang-1', name: 'API Hang', kind: 'worker', status: 'idle', model: 'api:mock/test', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'api-hang-1', senderId: 'user', kind: 'message', payload: { text: 'hang forever' } },
      });

      let sawSignalAborted = false;
      const hangingProvider: ModelProvider = {
        kind: 'mock',
        generate: (_req, signal) =>
          new Promise((_resolve) => {
            signal?.addEventListener('abort', () => {
              sawSignalAborted = true;
              // Deliberately NEVER resolve/reject to verify raceWithAbort still interrupts the turn!
            });
          }),
      };

      const startedAt = Date.now();
      const summary = await runTurnLoop({
        actorId: 'api-hang-1',
        dbPath: env.dbPath,
        socketPath: env.socketPath,
        tracesDir: env.tracesDir,
        sessionId: 'sess-i4135-2a',
        runtimeMode: 'api',
        provider: hangingProvider,
        timeoutMs: 120,
        env: {},
      });
      const elapsedMs = Date.now() - startedAt;

      assert.equal(summary.status, 'interrupted');
      assert.match(summary.reason ?? '', /^turn_timeout:(hard_limit|setup_no_output|no_output)$/);
      assert.equal(sawSignalAborted, true, 'watchdog must abort turnAbort.signal');
      assert.ok(elapsedMs < 1_500, `hung API turn must terminate promptly near timeoutMs=120, took ${elapsedMs}ms`);

      // Verify Kernel lease was cleanly released (not held by heartbeat!)
      // Retryable timeout atomically quarantines the actor; clear quarantine first to confirm lease is free.
      await env.kClient.request({ op: 'actor.resume', actorId: 'api-hang-1' });
      const nextLock = await env.client.acquireTurn('api-hang-1', 't-verify-released');
      assert.equal(nextLock.ok, true, 'actor turn lease must be released after API watchdog timeout');
      if (nextLock.ok) {
        await env.client.releaseTurn('api-hang-1', 't-verify-released', nextLock.leaseEpoch);
      }
    } finally {
      await env.cleanup();
    }
  });

  it('aborts a hanging API tool call (even when ignoring AbortSignal) at timeoutMs and releases lease', async () => {
    const env = await createRealKernelEnv('leaf-i4135-hang-tool-');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'api-tool-hang', name: 'API Tool Hang', kind: 'worker', status: 'idle', model: 'api:mock/test', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'api-tool-hang', senderId: 'user', kind: 'message', payload: { text: 'run hung tool' } },
      });

      const toolProvider: ModelProvider = {
        kind: 'mock',
        generate: async () => ({
          text: 'calling bash',
          stopReason: 'tool_calls',
          toolCalls: [{ callId: 'call-hang-1', tool: 'bash', args: { command: 'sleep 999' } }],
          usage: { inputTokens: 10, outputTokens: 5, costCents: 0 },
        }),
      };

      let toolSignalAborted = false;
      const startedAt = Date.now();
      const summary = await runTurnLoop({
        actorId: 'api-tool-hang',
        dbPath: env.dbPath,
        socketPath: env.socketPath,
        tracesDir: env.tracesDir,
        sessionId: 'sess-i4135-2b',
        runtimeMode: 'api',
        provider: toolProvider,
        toolExecutor: {
          executeCall: (_batch, _tc, sig) =>
            new Promise((_resolve) => {
              sig?.addEventListener('abort', () => {
                toolSignalAborted = true;
                // Deliberately never resolve to test hard abort enforcement
              });
            }),
        },
        timeoutMs: 140,
        env: {},
      });
      const elapsedMs = Date.now() - startedAt;

      assert.equal(summary.status, 'interrupted');
      assert.match(summary.reason ?? '', /^turn_timeout:(hard_limit|no_output)$/);
      assert.equal(toolSignalAborted, true, 'tool signal must be aborted when watchdog fires');
      assert.ok(elapsedMs < 1_500, `hung API tool turn must abort promptly near timeoutMs=140, took ${elapsedMs}ms`);

      await env.kClient.request({ op: 'actor.resume', actorId: 'api-tool-hang' });
      const nextLock = await env.client.acquireTurn('api-tool-hang', 't-verify-tool-released');
      assert.equal(nextLock.ok, true);
      if (nextLock.ok) {
        await env.client.releaseTurn('api-tool-hang', 't-verify-tool-released', nextLock.leaseEpoch);
      }
    } finally {
      await env.cleanup();
    }
  });

  it('2C) honors persistent effort timeout relaxation and idleNoOutputTimeoutMs on real runApiHarnessTurn path', async () => {
    const env = await createRealKernelEnv('leaf-persistent-idle-');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'api-persistent-no', name: 'Ordinary', kind: 'worker', status: 'idle', model: 'api:mock/test', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'api-persistent-yes', name: 'Persistent', kind: 'worker', status: 'idle', model: 'api:mock/test', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'api-idle-stall', name: 'Idle Stall', kind: 'worker', status: 'idle', model: 'api:mock/test', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'issue.create',
        issue: { id: 'I101', num: 101, title: 'Persistent API timeout test', status: 'doing' },
      });
      for (const id of ['api-persistent-no', 'api-idle-stall']) {
        await env.kClient.request({
          op: 'inbox.post',
          message: { targetActorId: id, senderId: 'user', kind: 'message', payload: { text: 'test policy' } },
        });
      }
      await env.kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'api-persistent-yes', senderId: 'root', kind: 'delegate', refId: 'I101', payload: { goal: 'test persistent policy', effort: 'persistent' } },
      });

      const slowProvider = (delayMs: number): ModelProvider => ({
        kind: 'mock',
        generate: (_req, signal) =>
          new Promise((resolve, reject) => {
            const t = setTimeout(() => {
              resolve({
                text: 'finished after delay',
                stopReason: 'stop',
                toolCalls: [],
                usage: { inputTokens: 10, outputTokens: 5, costCents: 0 },
              });
            }, delayMs);
            signal?.addEventListener('abort', () => {
              clearTimeout(t);
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          }),
      });

      const sharedEnv: NodeJS.ProcessEnv = {
        LEAF_TURN_HARD_TIMEOUT_MS: '80',
        LEAF_TURN_SETUP_TIMEOUT_MS: '500',
        LEAF_TURN_IDLE_TIMEOUT_MS: '500',
      };

      // Ordinary turn is cut off at LEAF_TURN_HARD_TIMEOUT_MS=80ms
      const ordinaryRes = await runTurnLoop({
        actorId: 'api-persistent-no',
        dbPath: env.dbPath,
        socketPath: env.socketPath,
        tracesDir: env.tracesDir,
        sessionId: 'sess-ordinary',
        runtimeMode: 'api',
        provider: slowProvider(200),
        env: sharedEnv,
      });
      assert.equal(ordinaryRes.status, 'interrupted');
      assert.equal(ordinaryRes.reason, 'turn_timeout:hard_limit');

      // effort='persistent' relaxes hard timeout above LEAF_TURN_HARD_TIMEOUT_MS=80ms -> completes cleanly!
      const persistentRes = await runTurnLoop({
        actorId: 'api-persistent-yes',
        dbPath: env.dbPath,
        socketPath: env.socketPath,
        tracesDir: env.tracesDir,
        sessionId: 'sess-persistent',
        runtimeMode: 'api',
        provider: slowProvider(200),
        env: sharedEnv,
      });
      assert.equal(persistentRes.status, 'completed');
      assert.equal(persistentRes.finalReplyText, 'finished after delay');

      // Stream stalls after first text_delta -> triggers turn_timeout:no_output via idleNoOutputTimeoutMs
      const stallAfterFirstEventProvider: ModelProvider = {
        kind: 'mock',
        generate: (req, signal) =>
          new Promise((_resolve, reject) => {
            req.onEvent?.({ type: 'text_delta', text: 'partial...' });
            signal?.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          }),
      };
      const idleRes = await runTurnLoop({
        actorId: 'api-idle-stall',
        dbPath: env.dbPath,
        socketPath: env.socketPath,
        tracesDir: env.tracesDir,
        sessionId: 'sess-i4135-idle',
        runtimeMode: 'api',
        provider: stallAfterFirstEventProvider,
        timeoutPolicy: {
          setupTimeoutMs: 800,
          idleNoOutputTimeoutMs: 100,
          activeToolGraceMs: 800,
          hardTurnTimeoutMs: 3_000,
          cancelGraceMs: 200,
        },
        harnessRegistry: (() => {
          const reg = new HarnessDriverRegistry();
          reg.register(new ApiHarnessDriver());
          return reg;
        })(),
        env: {},
      });
      assert.equal(idleRes.status, 'interrupted');
      assert.equal(idleRes.reason, 'turn_timeout:no_output');
    } finally {
      await env.cleanup();
    }
  });
});

it('renews a short lease once per third, serializes requests and stops on ownership loss', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const lease = { actorId: 'a', turnId: 't', leaseEpoch: 4, leaseTtlMs: 900 };
  const client = new BoundaryClient('unused');
  const first = Promise.withResolvers<unknown>();
  let initial = true;
  const request = t.mock.method(client, 'request', () => {
    if (initial) { initial = false; return first.promise; }
    return Promise.resolve({ ok: false, reason: 'not_owned' });
  });
  const lost: string[] = [];
  const stop = startTurnHeartbeat(client, lease, reason => lost.push(reason));
  t.mock.timers.tick(299);
  assert.equal(request.mock.callCount(), 0);
  t.mock.timers.tick(901);
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(request.mock.calls[0].arguments[0], { op: 'turn.heartbeat', actorId: 'a', turnId: 't', leaseEpoch: 4 });
  first.resolve({ ok: true });
  await first.promise;
  t.mock.timers.tick(300);
  await Promise.resolve();
  assert.deepEqual(lost, ['turn_heartbeat:not_owned']);
  t.mock.timers.tick(1200);
  assert.equal(request.mock.callCount(), 2);
  stop();
});

it('keeps a turn alive across a transient heartbeat failure when renewal succeeds before the local deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100_000 });
  const lease = { actorId: 'a', turnId: 't', leaseEpoch: 4, leaseTtlMs: 900, leaseExpiresAt: 100_900 };
  const client = new BoundaryClient('unused');
  let calls = 0;
  const request = t.mock.method(client, 'request', () => {
    calls += 1;
    if (calls === 1) return Promise.reject(new Error('temporary socket timeout'));
    return Promise.resolve({ ok: true, leaseExpiresAt: 101_500, leaseTtlMs: 900 });
  });
  const lost: string[] = [];
  const stop = startTurnHeartbeat(client, lease, reason => lost.push(reason));

  t.mock.timers.tick(300);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(lost, []);

  t.mock.timers.tick(300);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(request.mock.callCount(), 2);
  assert.deepEqual(lost, []);

  t.mock.timers.tick(899);
  assert.deepEqual(lost, []);
  t.mock.timers.tick(1);
  assert.deepEqual(lost, ['turn_heartbeat:lease_expired']);
  stop();
});

it('hard-aborts at the unrenewed local lease deadline when heartbeat RPC hangs', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 200_000 });
  const lease = { actorId: 'a', turnId: 't', leaseEpoch: 5, leaseTtlMs: 900, leaseExpiresAt: 200_900 };
  const client = new BoundaryClient('unused');
  const request = t.mock.method(client, 'request', () => new Promise(() => {}));
  const lost: string[] = [];
  const stop = startTurnHeartbeat(client, lease, reason => lost.push(reason));

  t.mock.timers.tick(300);
  assert.equal(request.mock.callCount(), 1);
  t.mock.timers.tick(599);
  assert.deepEqual(lost, []);
  t.mock.timers.tick(1);
  assert.deepEqual(lost, ['turn_heartbeat:lease_expired']);
  t.mock.timers.tick(1_000);
  assert.equal(request.mock.callCount(), 1, 'a hung request must not permit another heartbeat after cutoff');
  stop();
});

it('survives a wall-clock sleep jump when monotonic awake time barely advances', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  let wallNow = 1_000;
  let monotonicNow = 0;
  const client = new BoundaryClient('unused');
  const request = t.mock.method(client, 'request', () =>
    Promise.resolve({ ok: true, leaseExpiresAt: wallNow + 900, leaseTtlMs: 900 }),
  );
  const lost: string[] = [];
  const stop = startTurnHeartbeat(
    client,
    { actorId: 'sleeping', turnId: 'turn', leaseEpoch: 1, leaseTtlMs: 900, leaseExpiresAt: 1_900 },
    reason => lost.push(reason),
    { wallNow: () => wallNow, monotonicNow: () => monotonicNow },
  );

  wallNow += 20 * 60_000;
  monotonicNow += 50;
  t.mock.timers.tick(900);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(request.mock.callCount() >= 1, true, 'the first post-wake heartbeat should be attempted');
  assert.deepEqual(lost, []);
  stop();
});

it('keeps the acquired Kernel lease alive during tool execution and stops before release', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3859-'));
  const dbPath = path.join(dir, 'state.db');
  const socketPath = path.join(dir, 'kernel.sock');
  const tracesDir = path.join(dir, 'traces');
  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, { socketPath, tracesDir });
  const client = new BoundaryClient(socketPath);
  const actorId = 'root';
  try {
    await server.start();
    await client.connect();
    await client.upsertActor({ id: actorId, kind: 'root', name: 'Master', status: 'idle', model: 'mock/v1' });
    await client.postInbox({ targetActorId: actorId, senderId: 'user', kind: 'input', payload: { text: 'long tool' } });
    t.mock.timers.enable({ apis: ['setInterval'] });
    const toolExecutor = {
      runtime: { env: {} },
      executeCall: async (batch, tc) => {
        startToolCall(batch, tc, 'long-tool');
        for (let i = 1; i <= 2; i++) {
          t.mock.timers.tick(180_000);
          // An ordered RPC on the same socket fences the timer's request.
          await client.request({ op: 'ping' });
          assert.equal(server.scheduler.getMetrics().totalTurnHeartbeats, i);
        }
        const record = finishToolCall(batch, tc.callId, { text: 'ok', isError: false, exitCode: 0 });
        return { record, outboundInbox: [], endTurn: true };
      },
    } satisfies Pick<ToolExecutorBridge, 'executeCall'> & { runtime: { env: NodeJS.ProcessEnv } };
    const result = await runTurnLoop({
      dbPath, socketPath, tracesDir, actorId, sessionId: 'long', existingClient: client, runtimeMode: 'api',
      provider: {
        kind: 'mock',
        generate: async () => ({
          text: 'working', toolCalls: [{ callId: 'long', tool: 'bash', args: { command: 'true' } }],
          usage: { inputTokens: 10, outputTokens: 10, costCents: 1 }, stopReason: 'tool_calls',
        }),
      },
      toolExecutor,
    });
    assert.equal(result.status, 'completed', result.reason);
    t.mock.timers.tick(360_000);
    assert.equal(client.sent.get('turn.heartbeat'), 2);
  } finally {
    await client.close();
    await server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
