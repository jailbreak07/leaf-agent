import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AgyStreamJsonDriver, createHarnessDriverRegistry } from '../../harness/src/index.ts';
import type { HarnessDriver, HarnessOpenOptions } from '../../harness/src/contracts/driver.ts';
import type { RawRecord, RuntimeEventBody } from '../../harness/src/contracts/records.ts';
import type { ControlOutcome, HarnessSessionSpi, ResolvedPromptInput } from '../../harness/src/contracts/session.ts';
import {
  backfillStepCollectorToolInput,
  executeNativeMode,
} from '../src/harness-turn-executors.ts';
import {
  createTurnStepCollector,
  forwardDelegateEventToLive,
  summarizeAgyToolInput,
  type DelegateExecutionResult,
  type DelegateExecutor,
} from '../src/harness-turn-helpers.ts';
import {
  classifyTurnErrorCode,
  createTurnTimingTracker,
  createTurnWatchdog,
  resolveTurnTimeoutPolicy,
  runDelegateTurn,
  runTurnLoop,
} from '../src/index.ts';
import {
  createActiveToolKeyTracker,
  createStepBoundaryInterruptController,
  type TurnTimeoutSnapshot,
} from '../src/turn-watchdog.ts';
import os from 'node:os';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { BoundaryClient, type LiveEventPublisher } from '../src/boundary-client.ts';
import { budgetInboxBatch, formatChannelEnvelope } from '../src/harness-inbox-format.ts';
import {
  buildAgyContinuityHistory,
  findPriorAgySession,
  findPriorDelegateSession,
} from '../src/harness-session-continuity.ts';
import { runHarnessTurn } from '../src/harness-turn-runner.ts';
import { buildHarnessTurnPrompts } from '../src/harness-turn-settlement.ts';
import { ReadOnlyLocalStore } from '../src/store-ro.ts';
import { shellTimeoutRecoveryReason } from '../src/turn-retry-policy.ts';
import { summarizeTimeoutInput } from '../src/turn-watchdog.ts';
import { createTestKernel } from './helpers/kernel.ts';

function writeExecutableScript(dir: string, name: string, source: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, source, { mode: 0o755 });
  return filePath;
}

function makeLiveSink(initialIssueId: string | null = null) {
  const events: Array<{ kind: string; text?: string; toolName?: string; meta?: Record<string, unknown> }> = [];
  let issueId = initialIssueId;
  let mainInputSeq: number | undefined;
  return {
    events,
    live: {
      getIssueId: () => issueId,
      setIssueId: (id: string | null) => {
        issueId = id;
      },
      getMainInputSeq: () => mainInputSeq,
      setMainInputSeq: (seq: number | undefined) => {
        mainInputSeq = seq;
      },
      emit(ev: { kind: 'tool_start' | 'tool_end' | 'status'; toolName?: string; text?: string; exitCode?: number; meta?: Record<string, unknown> }) {
        events.push(ev);
      },
      emitDelta(kind: 'thinking' | 'token' | 'tool_stdout', text: string) {
        events.push({ kind, text });
      },
      flush() {},
      close() {},
    },
  };
}

describe('Runner Turn Telemetry, Timing & Error Classification', () => {
  it('never stamps healthy turns as turn_already_active when assistant reply quotes "A turn is already active"', () => {
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        exitCode: 0,
        failed: false,
        text: 'Fixed the bug where "A turn is already active" was misclassified on healthy turns.',
      }),
      undefined,
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'claude',
        exitCode: null,
        text: 'Error string example: A turn is already active (turn_already_active).',
      }),
      undefined,
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'api',
        text: 'A turn is already active',
        stderr: 'debug log: saw "A turn is already active" in previous run',
        reason: 'completed',
      }),
      undefined,
    );
  });

  it('returns turn_already_active immediately for real promptRejectCode="busy" or diagnostic stderr', () => {
    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'agy', exitCode: 0, promptRejectCode: 'busy' }),
      'turn_already_active',
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        exitCode: 0,
        promptRejectCode: 'rejected',
        stderr: 'A turn is already active on this conversation',
      }),
      'turn_already_active',
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        exitCode: 0,
        failed: false,
        promptRejectCode: 'other_notice',
        text: 'Discussed "A turn is already active" in docs',
      }),
      undefined,
    );
  });

  it('prefers higher-specificity failure signals over quoted "A turn is already active" in assistant reply text', () => {
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        exitCode: 1,
        failed: true,
        httpStatus: 500,
        text: 'Working on "A turn is already active" fix...',
      }),
      'provider_5xx',
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        exitCode: 1,
        failed: true,
        stderr: 'Upstream returned HTTP 503 Service Unavailable',
        text: 'Investigating "A turn is already active"',
      }),
      'provider_5xx',
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'api',
        failed: true,
        reason: 'HTTP 401 Unauthorized: invalid api key',
        text: 'A turn is already active',
      }),
      'auth_error',
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        exitCode: 1,
        failed: true,
        accountFatal: { errorCode: 'HTTP_403' },
        text: 'A turn is already active',
      }),
      'account_fatal',
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        exitCode: 1,
        failed: true,
        isQuotaOrRateLimit: true,
        text: 'A turn is already active',
      }),
      'rate_limited',
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'api',
        failed: true,
        reason: 'provider_error: socket hang up',
        text: 'Quoted "A turn is already active" before connection dropped',
      }),
      'provider_error',
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'api',
        failed: true,
        reason: 'provider_error: upstream stream reset',
        text: 'We processed 500 items successfully before stopping.',
      }),
      'provider_error',
    );
  });

  it('still classifies genuine turn_already_active failures from reason, stderr, or failed turn text', () => {
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        exitCode: 1,
        failed: true,
        reason: 'A turn is already active',
        text: 'Earlier we mentioned HTTP 500 errors in passing',
      }),
      'turn_already_active',
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        exitCode: 1,
        stderr: 'Error: A turn is already active',
        text: 'HTTP 500 mentioned in unrelated output',
      }),
      'turn_already_active',
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        exitCode: 1,
        failed: true,
        text: 'Error: A turn is already active',
      }),
      'turn_already_active',
    );
  });

  it('TurnTimingTracker distinguishes measured readiness, prompt_accepted override, spawnReadyMeasured=false, and priorAttemptsWallMs across retries', () => {
    const measured = createTurnTimingTracker({ turnStartedAtMs: 10_000, earliestInboxCreatedAtMs: 9_900 });
    measured.markSpawnReady(11_600, { measured: true });
    measured.markPromptDispatched(11_600, { force: true });
    measured.markPromptDispatched(11_640, { force: true });
    measured.markFirstStreamEvent(15_640);
    const tMeasured = measured.finalize({ turnEndedAtMs: 15_800 });
    assert.equal(tMeasured.harnessSpawnMs, 1_600);
    assert.equal(tMeasured.llmTtftMs, 4_000);
    assert.equal(tMeasured.spawnReadyMeasured, undefined);
    assert.equal(tMeasured.harnessSpawnMs + tMeasured.thinkingMs + tMeasured.toolExecMs, tMeasured.turnWallMs);

    const unmeasured = createTurnTimingTracker({ turnStartedAtMs: 20_000, earliestInboxCreatedAtMs: null });
    unmeasured.markSpawnReady(20_040, { measured: false });
    unmeasured.markPromptDispatched(20_040, { force: true });
    unmeasured.markFirstStreamEvent(24_040);
    const tUnmeasured = unmeasured.finalize({ turnEndedAtMs: 24_200 });
    assert.equal(tUnmeasured.harnessSpawnMs, 40);
    assert.equal(tUnmeasured.llmTtftMs, 4_000);
    assert.equal(tUnmeasured.spawnReadyMeasured, false);
    assert.equal(tUnmeasured.harnessSpawnMs + tUnmeasured.thinkingMs + tUnmeasured.toolExecMs, tUnmeasured.turnWallMs);

    unmeasured.resetAttempt(25_000);
    unmeasured.markSpawnReady(25_500, { measured: true });
    unmeasured.markPromptDispatched(25_500, { force: true });
    unmeasured.markFirstStreamEvent(26_000);
    const tRetry = unmeasured.finalize({ turnEndedAtMs: 26_200 });
    assert.equal(tRetry.spawnReadyMeasured, undefined);
    assert.equal(tRetry.harnessSpawnMs, 500);
    assert.equal(tRetry.llmTtftMs, 500);

    // Single-attempt omits attemptCount & priorAttemptsWallMs
    const single = createTurnTimingTracker({ turnStartedAtMs: 1_000, earliestInboxCreatedAtMs: 900 });
    single.markSpawnReady(1_050);
    single.markPromptDispatched(1_060);
    single.markFirstStreamEvent(1_260);
    const singleTiming = single.finalize({ turnEndedAtMs: 1_600, durationMs: 600 });
    assert.equal(singleTiming.attemptCount, undefined);
    assert.equal(singleTiming.priorAttemptsWallMs, undefined);
    assert.equal(singleTiming.turnWallMs, 600);

    // Multi-attempt failover accumulates discarded attempt wall durations
    const multi = createTurnTimingTracker({ turnStartedAtMs: 10_000, earliestInboxCreatedAtMs: 9_500 });
    multi.markSpawnReady(10_200);
    multi.markPromptDispatched(10_250);
    multi.resetAttempt(17_200);
    multi.markSpawnReady(17_300);
    multi.resetAttempt(52_500);
    multi.markSpawnReady(52_600);
    multi.markPromptDispatched(52_650);
    multi.markFirstStreamEvent(52_950);
    multi.onToolStart('c1', 53_000);
    multi.onToolEnd('c1', 53_400);

    const multiTiming = multi.finalize({ turnEndedAtMs: 54_000, durationMs: 1_500 });
    assert.equal(multiTiming.attemptCount, 3);
    assert.equal(multiTiming.priorAttemptsWallMs, 42_500);
    assert.equal(multiTiming.inboxQueueWaitMs, 500);
    assert.equal(multiTiming.harnessSpawnMs, 100);
    assert.equal(multiTiming.llmTtftMs, 300);
    assert.equal(multiTiming.toolExecMs, 400);
    assert.equal(multiTiming.thinkingMs, 1_000);
    assert.equal(multiTiming.turnWallMs, 1_500);
    assert.equal(multiTiming.harnessSpawnMs + multiTiming.thinkingMs + multiTiming.toolExecMs, multiTiming.turnWallMs);
  });

  it('attributes real agy startup to harnessSpawnMs and post-user_input wait to llmTtftMs end-to-end', async () => {
    const k = await createTestKernel('leaf-ttft-e2e-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    try {
      const fakeAgyMeasured = writeExecutableScript(
        k.dir,
        'fake-agy-measured.mjs',
        `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', () => {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-ttft-ok', init: { cwd: process.cwd() } }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } }) + '\\n');
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'hello' } }) + '\\n');
        process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-ttft-ok', response: 'hello', usage: { input_tokens: 100, output_tokens: 10 } } }) + '\\n');
        process.exit(0);
      }, 220);
    }, 40);
  }, 240);
});
`,
      );
      const fakeAgyNoInit = writeExecutableScript(
        k.dir,
        'fake-agy-no-init.mjs',
        `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', () => {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: 'buffered' } }) + '\\n');
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-ttft-buf', response: 'buffered', usage: { input_tokens: 50, output_tokens: 5 } } }) + '\\n');
    process.exit(0);
  }, 180);
});
`,
      );

      await k.client.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: k.dir, budgetCents: 10_000 });
      for (const [id, name, model] of [
        ['agy-measured', 'Measured', 'agy/gemini-4-neon'],
        ['agy-noinit', 'NoInit', 'agy/gemini-4-neon'],
        ['del-rpc-agy', 'DelRpc', 'delegate:agy/gemini-4-neon'],
      ] as const) {
        await k.client.upsertActor({ id, kind: 'worker', name, parentId: 'root', projectId: 'root', status: 'idle', model, workDir: k.dir, budgetCents: 10_000 });
        await k.client.postInbox({ targetActorId: id, senderId: 'root', kind: 'message', payload: { text: 'ping' } });
      }

      const readTiming = (msgId: string) =>
        (JSON.parse((k.db.raw.prepare(`SELECT meta FROM messages_meta WHERE id = ?`).get(msgId) as { meta: string }).meta) as Record<string, any>).timing;

      // 1. Native AgyStreamJsonDriver with init (240ms) -> user_input (+40ms) -> agent_response (+220ms)
      const resMeasured = await runTurnLoop({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        actorId: 'agy-measured', sessionId: 'sess-ttft-measured', runtimeMode: 'agy-cli',
        harnessRegistry: createHarnessDriverRegistry({ agy: { bin: fakeAgyMeasured } }),
        env: { ...process.env, LEAF_AGY_SEED_HOME: k.dir, LEAF_HARNESS_DRIVER: 'agy-stream-json' },
      });
      assert.equal(resMeasured.status, 'completed', `expected completed, got ${resMeasured.status} (${resMeasured.reason})`);
      const tMeasured = readTiming('msg:sess-ttft-measured:a1');
      assert.ok(tMeasured.harnessSpawnMs >= 180, `expected harnessSpawnMs >= 180ms, got ${tMeasured.harnessSpawnMs}`);
      assert.ok(tMeasured.llmTtftMs >= 160, `expected llmTtftMs >= 160ms, got ${tMeasured.llmTtftMs}`);
      assert.ok(tMeasured.llmTtftMs <= tMeasured.turnWallMs - 180);
      assert.equal(tMeasured.spawnReadyMeasured, undefined);
      assert.equal(tMeasured.harnessSpawnMs + tMeasured.thinkingMs + tMeasured.toolExecMs, tMeasured.turnWallMs);

      // 2. Native AgyStreamJsonDriver without init (buffered output) -> spawnReadyMeasured: false
      const resNoInit = await runTurnLoop({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        actorId: 'agy-noinit', sessionId: 'sess-ttft-noinit', runtimeMode: 'agy-cli',
        harnessRegistry: createHarnessDriverRegistry({
          drivers: [{ driver: new AgyStreamJsonDriver({ bin: fakeAgyNoInit }), aliases: ['agy'] }],
          includeBuiltins: false,
          defaultDriverId: 'agy-stream-json',
        }),
        env: { ...process.env, LEAF_AGY_SEED_HOME: k.dir },
      });
      assert.equal(resNoInit.status, 'completed', `expected completed, got ${resNoInit.status} (${resNoInit.reason})`);
      const tNoInit = readTiming('msg:sess-ttft-noinit:a1');
      assert.equal(tNoInit.spawnReadyMeasured, false);
      assert.equal(tNoInit.harnessSpawnMs + tNoInit.thinkingMs + tNoInit.toolExecMs, tNoInit.turnWallMs);

      // 3. Delegate RPC path receiving session_ready + prompt_accepted
      const rpcExec: DelegateExecutor = {
        async runDelegate(_req, onEvent) {
          const t0 = Date.now();
          onEvent?.({ type: 'start', ts: t0 });
          await new Promise((r) => setTimeout(r, 160));
          const tInit = Date.now();
          onEvent?.({ type: 'session_ready', readyAtMs: tInit, measured: true, ts: tInit });
          onEvent?.({ type: 'session', conversationId: 'conv-del-rpc', sessionId: 'conv-del-rpc', ts: tInit });
          await new Promise((r) => setTimeout(r, 30));
          const tAcc = Date.now();
          onEvent?.({ type: 'prompt_accepted', acceptedAtMs: tAcc, ts: tAcc });
          await new Promise((r) => setTimeout(r, 160));
          const tOut = Date.now();
          onEvent?.({ type: 'text_delta', text: 'rpc reply', ts: tOut });
          onEvent?.({ type: 'exit', exitCode: 0, ts: tOut + 10 });
          return { exitCode: 0, text: 'rpc reply', stderr: '', externalSessionId: 'conv-del-rpc', durationMs: Date.now() - t0 };
        },
      };
      const resDelRpc = await runTurnLoop({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        actorId: 'del-rpc-agy', sessionId: 'sess-ttft-del-rpc',
        delegateExecutor: rpcExec,
        env: { ...process.env, LEAF_DELEGATE_AGY_SEED_HOME: k.dir },
      });
      assert.equal(resDelRpc.status, 'completed', `expected completed, got ${resDelRpc.status} (${resDelRpc.reason})`);
      const tDelRpc = readTiming('msg:sess-ttft-del-rpc:delegate1');
      assert.ok(tDelRpc.harnessSpawnMs >= 130, `delegate RPC harnessSpawnMs must reflect session_ready, got ${tDelRpc.harnessSpawnMs}`);
      assert.ok(tDelRpc.llmTtftMs >= 130, `delegate RPC llmTtftMs must reflect post-prompt_accepted wait, got ${tDelRpc.llmTtftMs}`);
      assert.ok(tDelRpc.llmTtftMs <= tDelRpc.turnWallMs - 130);
      assert.equal(tDelRpc.spawnReadyMeasured, undefined);
      assert.equal(tDelRpc.harnessSpawnMs + tDelRpc.thinkingMs + tDelRpc.toolExecMs, tDelRpc.turnWallMs);
    } finally {
      await k.cleanup();
    }
  });
});

describe('default watchdog windows with the production sampling cadence', () => {
  const minute = 60_000;
  const poll = 4 * minute;
  for (const persistent of [false, true]) {
    const policy = resolveTurnTimeoutPolicy({}, { persistent });
    const limit = policy.stalledToolTimeoutMs!;
    const mode = persistent ? 'persistent' : 'ordinary';
    it(`${mode}: requires a fresh idle comparison and a full window without frames`, t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
      t.mock.method(process.hrtime, 'bigint', () => BigInt(Date.now()) * 1_000_000n);
      const fired: TurnTimeoutSnapshot[] = [];
      const wd = createTurnWatchdog(policy, (_, snapshot) => fired.push(snapshot));
      t.after(() => wd.dispose());
      wd.onToolStart('test', 'run_command', 'node --test');
      const sample = (cpuIdleMs: number) => wd.onToolActivity!({
        descendants: 2, cpuAdvanced: false, cpuIdleMs, quietMs: Date.now(),
      });
      for (let idle = poll; idle <= limit; idle += poll) {
        t.mock.timers.tick(poll);
        assert.equal(fired.length, 0);
        sample(idle);
      }
      assert.equal(fired.length, 1);
      assert.equal(fired[0]?.reason, 'turn_timeout:no_output');
      assert.equal(fired[0]?.thresholdMs, limit);
      assert.equal(fired[0]?.noFrameMs, limit);
      assert.equal(fired[0]?.toolActivity?.cpuIdleMs, limit);
      assert.equal(fired[0]?.activeTools[0]?.callId, 'test');
      t.mock.timers.tick(policy.hardTurnTimeoutMs);
      assert.equal(fired.length, 1);
    });

    it(`${mode}: CPU ticks cannot extend active tool grace, streaming output still reaches the hard limit`, t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
      t.mock.method(process.hrtime, 'bigint', () => BigInt(Date.now()) * 1_000_000n);
      const fired: TurnTimeoutSnapshot[] = [];
      const busy = createTurnWatchdog(policy, (_, snapshot) => fired.push(snapshot));
      const stream = createTurnWatchdog(policy, (_, snapshot) => fired.push(snapshot));
      t.after(() => { busy.dispose(); stream.dispose(); });
      busy.onToolStart('build');
      stream.onToolStart('stream');
      for (let elapsed = poll; elapsed < policy.hardTurnTimeoutMs; elapsed += poll) {
        t.mock.timers.tick(poll);
        busy.onToolActivity!({ descendants: 1, cpuAdvanced: true, cpuIdleMs: 0, quietMs: elapsed });
        stream.onActivity();
        stream.onToolActivity!({ descendants: 1, cpuAdvanced: false, cpuIdleMs: elapsed, quietMs: elapsed });
      }
      assert.equal(fired.length, 1);
      t.mock.timers.tick(poll);
      assert.deepEqual(fired.map(s => s.reason), ['turn_timeout:no_output', 'turn_timeout:hard_limit']);
      assert.equal(fired[0]?.thresholdMs, policy.activeToolGraceMs);
      assert.ok(fired[0]!.noFrameMs >= policy.activeToolGraceMs);
      assert.equal(fired[1]?.noFrameMs, poll);
    });
  }

  it('treats unavailable, empty, legacy and replaced trees as unconfirmed and separates model silence', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
    t.mock.method(process.hrtime, 'bigint', () => BigInt(Date.now()) * 1_000_000n);
    const policy = resolveTurnTimeoutPolicy({});
    const fired: TurnTimeoutSnapshot[] = [];
    const wd = createTurnWatchdog(policy, (_, snapshot) => fired.push(snapshot));
    const model = createTurnWatchdog(policy, (_, snapshot) => fired.push(snapshot));
    t.after(() => { wd.dispose(); model.dispose(); });
    wd.onToolStart('remote');
    model.onActivity();
    const quietMs = policy.stalledToolTimeoutMs! + poll;
    t.mock.timers.tick(quietMs);
    for (const tree of [{ descendants: null }, { descendants: 0 }, { descendants: 1 }, { descendants: 2, cpuIdleMs: 0 }]) {
      wd.onToolActivity!({ ...tree, cpuAdvanced: false, quietMs });
    }
    t.mock.timers.tick(policy.idleNoOutputTimeoutMs - quietMs);
    assert.deepEqual(fired.map(s => s.thresholdMs), [policy.idleNoOutputTimeoutMs]);
    t.mock.timers.tick(policy.activeToolGraceMs - policy.idleNoOutputTimeoutMs);
    assert.equal(fired[1]?.thresholdMs, policy.activeToolGraceMs);
  });
});

describe('Runner Turn Watchdog Enforcement & Delegate Liveness', () => {
  const advanceMockClock = (t: { mock: { timers: { tick: (ms: number) => void } } }, totalMs: number, stepMs = 5) => {
    for (let remaining = totalMs; remaining > 0; remaining -= stepMs) {
      t.mock.timers.tick(Math.min(stepMs, remaining));
    }
  };

  it('fires turn_timeout:setup_no_output on 0-step silent hang without waiting idleNoOutputTimeoutMs', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
    t.mock.method(process.hrtime, 'bigint', () => BigInt(Date.now()) * 1_000_000n);
    const fired: string[] = [];
    const startedAt = Date.now();
    const wd = createTurnWatchdog(
      { setupTimeoutMs: 100, idleNoOutputTimeoutMs: 800, activeToolGraceMs: 1_000, hardTurnTimeoutMs: 2_000, cancelGraceMs: 50 },
      (reason) => fired.push(reason),
      { checkIntervalMs: 25 },
    );
    try {
      advanceMockClock(t, 220);
      const elapsed = Date.now() - startedAt;
      assert.deepEqual(fired, ['turn_timeout:setup_no_output']);
      assert.equal(wd.getTimedOutReason(), 'turn_timeout:setup_no_output');
      assert.ok(elapsed < 600, `expected setup timeout well below idleNoOutputTimeoutMs=800ms, got ${elapsed}ms`);
    } finally {
      wd.dispose();
    }
  });

  it('still fires turn_timeout:setup_no_output when only setupOnly bootstrap/stderr activity arrives', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
    t.mock.method(process.hrtime, 'bigint', () => BigInt(Date.now()) * 1_000_000n);
    const fired: string[] = [];
    const wd = createTurnWatchdog(
      { setupTimeoutMs: 120, idleNoOutputTimeoutMs: 800, activeToolGraceMs: 1_000, hardTurnTimeoutMs: 2_000, cancelGraceMs: 50 },
      (reason) => fired.push(reason),
      { checkIntervalMs: 25 },
    );
    const heartbeat = setInterval(() => wd.onActivity({ setupOnly: true }), 30);
    try {
      advanceMockClock(t, 240);
      assert.deepEqual(fired, ['turn_timeout:setup_no_output']);
    } finally {
      clearInterval(heartbeat);
      wd.dispose();
    }
  });

  it('does NOT false-kill active turns after first real output or tool start; falls back to idleNoOutputTimeoutMs', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
    t.mock.method(process.hrtime, 'bigint', () => BigInt(Date.now()) * 1_000_000n);
    const fired: string[] = [];
    const wd = createTurnWatchdog(
      { setupTimeoutMs: 100, idleNoOutputTimeoutMs: 320, activeToolGraceMs: 600, hardTurnTimeoutMs: 2_000, cancelGraceMs: 50 },
      (reason) => fired.push(reason),
      { checkIntervalMs: 25 },
    );
    try {
      advanceMockClock(t, 40);
      wd.onActivity();
      advanceMockClock(t, 180);
      assert.equal(fired.length, 0);
      advanceMockClock(t, 220);
      assert.deepEqual(fired, ['turn_timeout:no_output']);
    } finally {
      wd.dispose();
    }
  });

  it('resetSetup() grants a fresh setupTimeoutMs window without extending hardTurnTimeoutMs', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
    t.mock.method(process.hrtime, 'bigint', () => BigInt(Date.now()) * 1_000_000n);
    const fired: string[] = [];
    const wd = createTurnWatchdog(
      { setupTimeoutMs: 140, idleNoOutputTimeoutMs: 800, activeToolGraceMs: 1_000, hardTurnTimeoutMs: 2_000, cancelGraceMs: 50 },
      (reason) => fired.push(reason),
      { checkIntervalMs: 25 },
    );
    try {
      advanceMockClock(t, 80);
      assert.equal(fired.length, 0);
      wd.resetSetup?.();
      advanceMockClock(t, 90);
      assert.equal(fired.length, 0);
      advanceMockClock(t, 120);
      assert.deepEqual(fired, ['turn_timeout:setup_no_output']);
    } finally {
      wd.dispose();
    }
  });

  it('resolveTurnTimeoutPolicy honors explicit setupTimeoutMs and classifies setup_no_output as ttft_timeout', () => {
    const pol = resolveTurnTimeoutPolicy({}, { setupTimeoutMs: 45_000, hardTurnTimeoutMs: 300_000 });
    assert.equal(pol.setupTimeoutMs, 45_000);
    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', timedOut: true, watchdogReason: 'turn_timeout:setup_no_output' }),
      'ttft_timeout',
    );
  });

  it('warns once during a subscription CLI turn without stopping it or warning on deliberate long runs', async () => {
    const k = await createTestKernel('leaf-sub-steps-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    try {
      await k.client.upsertActor({ id: 'root', kind: 'root', name: 'root', status: 'idle', model: 'mock', workDir: k.dir });
      await k.client.request({ op: 'issue.create', issue: { id: 'I4713', num: 4713, title: 'Long subscription turn', status: 'doing' } });
      for (const [id, options] of [
        ['ordinary', {}], ['persistent', { effort: 'persistent' }], ['mock', {}],
      ] as const) {
        const model = id === 'mock' ? 'delegate:mock' : 'delegate:codex';
        await k.client.upsertActor({ id, kind: 'worker', name: id, parentId: 'root', issueId: 'I4713', status: 'idle', model, workDir: k.dir, budgetCents: 10_000 });
        await k.client.postInbox({ targetActorId: id, senderId: 'root', kind: 'delegate', refId: 'I4713', payload: { goal: 'check progress' } });
        const { live, events } = makeLiveSink();
        const warnings = () => events.filter(e => e.kind === 'status' && e.text?.includes('订阅额度'));
        const turnId = 'turn-' + id;
        const acq = await k.client.acquireTurn(id, turnId);
        assert.ok(acq.ok);
        const result = await runDelegateTurn({
          actor: k.store.actors.get(id)!, peekedInbox: k.store.inbox.peek(id), ...options,
          store: k.store, client: k.client, tracesDir: k.tracesDir, live: live as unknown as LiveEventPublisher,
          sessionId: 'session-' + id, turnId, leaseEpoch: acq.leaseEpoch,
          reserveCents: 5, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
          turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
          delegateExecutor: {
            async runDelegate(_req, onEvent) {
              for (let i = 1; i <= 110; i++) {
                onEvent?.({ type: 'thinking', text: 'checking' });
                onEvent?.({ type: 'tool_use', name: 'read', id: String(i) });
                onEvent?.({ type: 'tool_result', name: 'read', id: String(i), output: 'ok' });
                if (i === 49) assert.equal(warnings().length, 0);
                if (i === 50) assert.equal(warnings().length, id === 'ordinary' ? 1 : 0);
              }
              return { exitCode: 0, text: 'done', durationMs: 100 };
            },
          },
        });
        assert.equal(result.status, 'completed', result.reason);
        assert.equal(warnings().length, id === 'ordinary' ? 1 : 0);
      }
    } finally {
      await k.cleanup();
    }
  });

  it('runDelegateTurn stops 0-step hung delegate at setupTimeoutMs while preserving slow-TTFT turns with first output', async () => {
    const k = await createTestKernel('leaf-wd-del-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    try {
      await k.client.upsertActor({ id: 'proj-2a', kind: 'root', name: 'proj-2a', status: 'idle', model: 'mock', workDir: k.dir, budgetCents: 10_000 });
      await k.client.request({ op: 'issue.create', issue: { id: 'I3760', num: 3760, title: 'Slice 2A setup timeout', status: 'doing', projectId: 'proj-2a' } });
      await k.client.upsertActor({
        id: 'w-hang', kind: 'worker', name: 'w-hang', parentId: 'proj-2a', projectId: 'proj-2a',
        status: 'idle', model: 'delegate:agy', workDir: k.dir, budgetCents: 10_000, issueId: 'I3760',
      });
      await k.client.postInbox({ targetActorId: 'w-hang', senderId: 'proj-2a', kind: 'delegate', refId: 'I3760', payload: { goal: 'hung worker' } });

      const hungExec: DelegateExecutor = {
        async runDelegate(_req, onEvent, signal): Promise<DelegateExecutionResult> {
          onEvent?.({ type: 'start', provider: 'agy', ts: Date.now() });
          onEvent?.({ type: 'session', sessionId: 'sess-hung-0', ts: Date.now() });
          onEvent?.({ type: 'stderr', text: 'initializing...', ts: Date.now() });
          return await new Promise<DelegateExecutionResult>((_resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error('aborted by setup watchdog'), { code: 'ABORTED' }));
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
          });
        },
      };

      const timeoutPolicy = { setupTimeoutMs: 120, idleNoOutputTimeoutMs: 1_500, activeToolGraceMs: 2_000, hardTurnTimeoutMs: 4_000, cancelGraceMs: 50 };
      const hangStart = Date.now();
      const acqHang = await k.client.acquireTurn('w-hang', 'turn-hang-1');
      const hangSummary = await runDelegateTurn({
        actor: k.store.actors.get('w-hang')!, peekedInbox: k.store.inbox.peek('w-hang'),
        store: k.store, client: k.client, tracesDir: k.tracesDir,
        sessionId: 'sess-hang-1', turnId: 'turn-hang-1', leaseEpoch: acqHang.ok ? acqHang.leaseEpoch : undefined,
        reserveCents: 5, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: hungExec, timeoutPolicy,
      });
      const hangElapsed = Date.now() - hangStart;
      assert.equal(hangSummary.status, 'failed');
      assert.equal(hangSummary.reason, 'turn_timeout:setup_no_output');
      assert.ok(hangElapsed < 1_300);
      const hangMsg = k.store.messages.listByActor('w-hang').at(-1);
      assert.equal(hangMsg?.meta?.timedOut, true);
      assert.equal(hangMsg?.meta?.errorCode, 'ttft_timeout');
      const snapshot = hangMsg?.meta?.timeoutSnapshot as TurnTimeoutSnapshot;
      assert.equal(snapshot.thresholdMs, 120);
      assert.equal(snapshot.reason, hangSummary.reason);
      assert.deepEqual(snapshot.activeTools, []);
      assert.equal(snapshot.lastProgressAtMs, null);
      assert.ok(snapshot.lastRawFrameAtMs && snapshot.lastRawFrameAtMs >= hangStart);

      // Active slow thinker emitting thinking event before setupTimeoutMs completes cleanly
      await k.client.upsertActor({
        id: 'w-active', kind: 'worker', name: 'w-active', parentId: 'proj-2a', projectId: 'proj-2a',
        status: 'idle', model: 'delegate:agy', workDir: k.dir, budgetCents: 10_000, issueId: 'I3760',
      });
      await k.client.postInbox({ targetActorId: 'w-active', senderId: 'proj-2a', kind: 'delegate', refId: 'I3760', payload: { goal: 'active slow thinker' } });

      const activeExec: DelegateExecutor = {
        async runDelegate(_req, onEvent): Promise<DelegateExecutionResult> {
          onEvent?.({ type: 'start', provider: 'agy', ts: Date.now() });
          await new Promise((r) => setTimeout(r, 40));
          onEvent?.({ type: 'thinking', text: 'deep analysis...', ts: Date.now() });
          await new Promise((r) => setTimeout(r, 220));
          onEvent?.({ type: 'final_text', text: 'analysis complete', ts: Date.now() });
          return { exitCode: 0, text: 'analysis complete', durationMs: 265 };
        },
      };

      const acqActive = await k.client.acquireTurn('w-active', 'turn-active-1');
      const activeSummary = await runDelegateTurn({
        actor: k.store.actors.get('w-active')!, peekedInbox: k.store.inbox.peek('w-active'),
        store: k.store, client: k.client, tracesDir: k.tracesDir,
        sessionId: 'sess-active-1', turnId: 'turn-active-1', leaseEpoch: acqActive.ok ? acqActive.leaseEpoch : undefined,
        reserveCents: 5, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: activeExec, timeoutPolicy,
      });
      assert.equal(activeSummary.status, 'completed');
      assert.equal(activeSummary.finalReplyText, 'analysis complete');
    } finally {
      await k.cleanup();
    }
  });

  it('admissionQueued heartbeats prevent setup_no_output false-kill, admissionAcquired arms fresh setupTimeoutMs, and admissionQueueTimeoutMs caps infinite queueing', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
    t.mock.method(process.hrtime, 'bigint', () => BigInt(Date.now()) * 1_000_000n);
    // 1. Queued beyond setupTimeoutMs, then admitted, then hangs during harness startup -> fires setup_no_output after post-acquire setupTimeoutMs
    const fired1: string[] = [];
    const wd1 = createTurnWatchdog(
      {
        setupTimeoutMs: 120,
        admissionQueueTimeoutMs: 600,
        idleNoOutputTimeoutMs: 1_500,
        activeToolGraceMs: 1_500,
        hardTurnTimeoutMs: 3_000,
        cancelGraceMs: 50,
      },
      (reason) => fired1.push(reason),
      { checkIntervalMs: 25 },
    );
    const hb1 = setInterval(() => wd1.onActivity({ admissionQueued: true }), 30);
    try {
      advanceMockClock(t, 220);
      assert.deepEqual(fired1, [], 'admissionQueued heartbeats must prevent setup_no_output while waiting in admission');
      clearInterval(hb1);
      wd1.onActivity({ admissionAcquired: true });
      advanceMockClock(t, 60);
      assert.deepEqual(fired1, [], 'admissionAcquired must grant a fresh setupTimeoutMs window');
      advanceMockClock(t, 140);
      assert.deepEqual(fired1, ['turn_timeout:setup_no_output'], 'post-acquire silent harness hang must still time out at setupTimeoutMs');
    } finally {
      clearInterval(hb1);
      wd1.dispose();
    }

    // 2. Infinite admissionQueued heartbeats must still fail closed at admissionQueueTimeoutMs
    const fired2: string[] = [];
    const wd2 = createTurnWatchdog(
      {
        setupTimeoutMs: 100,
        admissionQueueTimeoutMs: 180,
        idleNoOutputTimeoutMs: 1_500,
        activeToolGraceMs: 1_500,
        hardTurnTimeoutMs: 3_000,
        cancelGraceMs: 50,
      },
      (reason) => fired2.push(reason),
      { checkIntervalMs: 25 },
    );
    const hb2 = setInterval(() => wd2.onActivity({ admissionQueued: true }), 25);
    try {
      advanceMockClock(t, 280);
      assert.deepEqual(fired2, ['turn_timeout:admission_queue_timeout']);
    } finally {
      clearInterval(hb2);
      wd2.dispose();
    }
  });

  describe('runDelegateTurn watchdog integration', { concurrency: 2 }, () => {
  it('child CPU advances defer the stalled-tool cutoff only until active tool grace', async () => {
    const k = await createTestKernel('leaf-wd-i4612-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    try {
      await k.client.upsertActor({ id: 'root', kind: 'root', name: 'root', status: 'idle', model: 'mock', workDir: k.dir });
      await k.client.request({ op: 'issue.create', issue: { id: 'I4612', num: 4612, title: 'Silent shell', status: 'doing', projectId: 'root' } });
      for (const cpuAdvanced of [true, false]) {
        const id = cpuAdvanced ? 'w-building' : 'w-sleeping';
        await k.client.upsertActor({
          id, kind: 'worker', name: id, parentId: 'root', projectId: 'root',
          status: 'idle', model: 'delegate:agy', workDir: k.dir, budgetCents: 10_000, issueId: 'I4612',
        });
        await k.client.postInbox({ targetActorId: id, senderId: 'root', kind: 'delegate', refId: 'I4612', payload: { goal: 'silent tool' } });
        const turnId = 'turn-' + id;
        const acq = await k.client.acquireTurn(id, turnId);
        assert.ok(acq.ok);
        const summary = await runDelegateTurn({
          actor: k.store.actors.get(id)!, peekedInbox: k.store.inbox.peek(id),
          store: k.store, client: k.client, tracesDir: k.tracesDir,
          sessionId: 'sess-' + id, turnId, leaseEpoch: acq.leaseEpoch,
          reserveCents: 5, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
          turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
          timeoutPolicy: { setupTimeoutMs: 500, idleNoOutputTimeoutMs: 800, activeToolGraceMs: 900, stalledToolTimeoutMs: 500, hardTurnTimeoutMs: 1600, cancelGraceMs: 50 },
          delegateExecutor: {
            async runDelegate(_req, onEvent, signal): Promise<DelegateExecutionResult> {
              const start = Date.now();
              onEvent?.({ type: 'tool_use', name: 'bash', callId: 'build', input: { command: 'npm run build' }, ts: start });
              const timer = setInterval(() => {
                const quietMs = Date.now() - start;
                onEvent?.({ type: 'tool_activity', descendants: 1, cpuAdvanced, cpuIdleMs: cpuAdvanced ? 0 : quietMs, quietMs, ts: Date.now() });
              }, 80);
              try {
                return await new Promise((_resolve, reject) => {
                  signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true });
                });
              } finally {
                clearInterval(timer);
              }
            },
          },
        });
        assert.equal(summary.reason, 'turn_timeout:no_output');
        const meta = k.store.messages.listByActor(id).at(-1)!.meta!;
        const snap = meta.timeoutSnapshot as TurnTimeoutSnapshot;
        assert.equal(snap.toolActivity?.cpuAdvanced, cpuAdvanced);
        assert.equal(snap.thresholdMs, cpuAdvanced ? 900 : 500);
        assert.ok(snap.noFrameMs >= 500);
        assert.equal(snap.activeTools.length, 1);
        assert.match((meta.turnRetry as {reason: string}).reason, /\[shell\] bash/);
      }
    } finally {
      await k.cleanup();
    }
  });

  it('runDelegateTurn survives admission queue longer than setupTimeoutMs, still times out hung harness post-acquire, and caps stuck admission queue', async () => {
    const k = await createTestKernel('leaf-wd-i4648-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    try {
      await k.client.upsertActor({ id: 'proj-i4648', kind: 'root', name: 'proj-i4648', status: 'idle', model: 'mock', workDir: k.dir, budgetCents: 10_000 });
      await k.client.request({ op: 'issue.create', issue: { id: 'I4648', num: 4648, title: 'Admission queue heartbeat', status: 'doing', projectId: 'proj-i4648' } });

      const timeoutPolicy = {
        setupTimeoutMs: 120,
        admissionQueueTimeoutMs: 420,
        idleNoOutputTimeoutMs: 1_500,
        activeToolGraceMs: 2_000,
        hardTurnTimeoutMs: 4_000,
        cancelGraceMs: 50,
      };

      // A. Queued 220ms (> setupTimeoutMs=120ms) with admission_queued heartbeats, then admitted & completes cleanly
      await k.client.upsertActor({
        id: 'w-queued-ok', kind: 'worker', name: 'w-queued-ok', parentId: 'proj-i4648', projectId: 'proj-i4648',
        status: 'idle', model: 'delegate:agy', workDir: k.dir, budgetCents: 10_000, issueId: 'I4648',
      });
      await k.client.postInbox({ targetActorId: 'w-queued-ok', senderId: 'proj-i4648', kind: 'delegate', refId: 'I4648', payload: { goal: 'queued then ok' } });

      const queuedOkExec: DelegateExecutor = {
        async runDelegate(_req, onEvent, signal): Promise<DelegateExecutionResult> {
          const started = Date.now();
          const hb = setInterval(() => {
            onEvent?.({ type: 'admission_queued', waitedMs: Date.now() - started, activeCount: 24, queuedCount: 3, maxConcurrency: 24, ts: Date.now() });
          }, 30);
          try {
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(resolve, 220);
              const onAbort = () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })); };
              if (signal?.aborted) onAbort();
              else signal?.addEventListener('abort', onAbort, { once: true });
            });
          } finally {
            clearInterval(hb);
          }
          onEvent?.({ type: 'admission_acquired', waitedMs: Date.now() - started, ts: Date.now() });
          onEvent?.({ type: 'start', provider: 'agy', ts: Date.now() });
          await new Promise((r) => setTimeout(r, 40));
          onEvent?.({ type: 'thinking', text: 'working after admission', ts: Date.now() });
          onEvent?.({ type: 'final_text', text: 'admitted and done', ts: Date.now() });
          return { exitCode: 0, text: 'admitted and done', durationMs: Date.now() - started };
        },
      };

      const acqOk = await k.client.acquireTurn('w-queued-ok', 'turn-q-ok-1');
      const okSummary = await runDelegateTurn({
        actor: k.store.actors.get('w-queued-ok')!, peekedInbox: k.store.inbox.peek('w-queued-ok'),
        store: k.store, client: k.client, tracesDir: k.tracesDir,
        sessionId: 'sess-q-ok-1', turnId: 'turn-q-ok-1', leaseEpoch: acqOk.ok ? acqOk.leaseEpoch : undefined,
        reserveCents: 5, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: queuedOkExec, timeoutPolicy,
      });
      assert.equal(okSummary.status, 'completed');
      assert.equal(okSummary.finalReplyText, 'admitted and done');

      // B. Queued then admitted, but real harness hangs after admission_acquired -> still fails with setup_no_output
      await k.client.upsertActor({
        id: 'w-post-adm-hang', kind: 'worker', name: 'w-post-adm-hang', parentId: 'proj-i4648', projectId: 'proj-i4648',
        status: 'idle', model: 'delegate:agy', workDir: k.dir, budgetCents: 10_000, issueId: 'I4648',
      });
      await k.client.postInbox({ targetActorId: 'w-post-adm-hang', senderId: 'proj-i4648', kind: 'delegate', refId: 'I4648', payload: { goal: 'hang after admission' } });

      const postAdmHangExec: DelegateExecutor = {
        async runDelegate(_req, onEvent, signal): Promise<DelegateExecutionResult> {
          const started = Date.now();
          onEvent?.({ type: 'admission_queued', waitedMs: 30, ts: Date.now() });
          await new Promise((r) => setTimeout(r, 60));
          onEvent?.({ type: 'admission_acquired', waitedMs: Date.now() - started, ts: Date.now() });
          onEvent?.({ type: 'start', provider: 'agy', ts: Date.now() });
          onEvent?.({ type: 'stderr', text: 'booting...', ts: Date.now() });
          return await new Promise<DelegateExecutionResult>((_resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error('aborted by setup watchdog'), { code: 'ABORTED' }));
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
          });
        },
      };

      const acqHang = await k.client.acquireTurn('w-post-adm-hang', 'turn-q-hang-1');
      const hangSummary = await runDelegateTurn({
        actor: k.store.actors.get('w-post-adm-hang')!, peekedInbox: k.store.inbox.peek('w-post-adm-hang'),
        store: k.store, client: k.client, tracesDir: k.tracesDir,
        sessionId: 'sess-q-hang-1', turnId: 'turn-q-hang-1', leaseEpoch: acqHang.ok ? acqHang.leaseEpoch : undefined,
        reserveCents: 5, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: postAdmHangExec, timeoutPolicy,
      });
      assert.equal(hangSummary.status, 'failed');
      assert.equal(hangSummary.reason, 'turn_timeout:setup_no_output');

      // C. Stuck forever in admission_queued -> capped by admissionQueueTimeoutMs
      await k.client.upsertActor({
        id: 'w-adm-stuck', kind: 'worker', name: 'w-adm-stuck', parentId: 'proj-i4648', projectId: 'proj-i4648',
        status: 'idle', model: 'delegate:agy', workDir: k.dir, budgetCents: 10_000, issueId: 'I4648',
      });
      await k.client.postInbox({ targetActorId: 'w-adm-stuck', senderId: 'proj-i4648', kind: 'delegate', refId: 'I4648', payload: { goal: 'stuck in admission' } });

      const stuckAdmExec: DelegateExecutor = {
        async runDelegate(_req, onEvent, signal): Promise<DelegateExecutionResult> {
          const started = Date.now();
          const hb = setInterval(() => {
            onEvent?.({ type: 'admission_queued', waitedMs: Date.now() - started, activeCount: 24, queuedCount: 10, maxConcurrency: 24, ts: Date.now() });
          }, 25);
          try {
            return await new Promise<DelegateExecutionResult>((_resolve, reject) => {
              const onAbort = () => reject(Object.assign(new Error('aborted by admission queue cap'), { code: 'ABORTED' }));
              if (signal?.aborted) onAbort();
              else signal?.addEventListener('abort', onAbort, { once: true });
            });
          } finally {
            clearInterval(hb);
          }
        },
      };

      const acqStuck = await k.client.acquireTurn('w-adm-stuck', 'turn-q-stuck-1');
      const stuckSummary = await runDelegateTurn({
        actor: k.store.actors.get('w-adm-stuck')!, peekedInbox: k.store.inbox.peek('w-adm-stuck'),
        store: k.store, client: k.client, tracesDir: k.tracesDir,
        sessionId: 'sess-q-stuck-1', turnId: 'turn-q-stuck-1', leaseEpoch: acqStuck.ok ? acqStuck.leaseEpoch : undefined,
        reserveCents: 5, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: stuckAdmExec, timeoutPolicy: { ...timeoutPolicy, admissionQueueTimeoutMs: 180 },
      });
      assert.equal(stuckSummary.status, 'failed');
      assert.equal(stuckSummary.reason, 'turn_timeout:admission_queue_timeout');
    } finally {
      await k.cleanup();
    }
  });
  });
});

describe('Runner Live Streaming, Tool Summary & Step Collector', () => {
  it('prioritizes toolSummary over CommandLine in summarizeAgyToolInput and persists summary + endTs in TurnStepCollector', () => {
    assert.equal(
      summarizeAgyToolInput('run_command', { toolSummary: 'Check git status', CommandLine: 'git status --porcelain --branch' }),
      'Check git status',
    );

    const collector = createTurnStepCollector();
    const sink = makeLiveSink();

    forwardDelegateEventToLive({ type: 'thinking_delta', text: '', ts: 1000 }, sink.live, collector);
    forwardDelegateEventToLive({ type: 'tool_updated', callId: 'c0', progress: 'generating', ts: 1050 }, sink.live, collector);
    assert.equal(collector.getSteps().length, 0);
    assert.equal(sink.events.filter((e) => e.kind === 'status' && e.text === 'running').length, 2);

    forwardDelegateEventToLive({ type: 'thinking_delta', text: 'Inspecting repo', ts: 1100 }, sink.live, collector);
    forwardDelegateEventToLive(
      {
        type: 'tool_started',
        callId: 'c1',
        toolName: 'run_command',
        input: { raw: { CommandLine: 'git status', toolSummary: 'Check git status' }, command: 'git status', summary: 'Check git status' },
        ts: 2000,
      },
      sink.live,
      collector,
    );
    forwardDelegateEventToLive(
      { type: 'tool_ended', callId: 'c1', toolName: 'run_command', output: { raw: 'clean', stdout: 'clean', isError: false }, ts: 3200 },
      sink.live,
      collector,
    );

    const toolStartEv = sink.events.find((e) => e.kind === 'tool_start');
    assert.equal(toolStartEv?.meta?.summary, 'Check git status');
    assert.equal(toolStartEv?.text, 'git status');

    const steps = collector.getSteps();
    assert.equal(steps.length, 2);
    assert.equal(steps[0]?.kind, 'thinking');
    assert.equal(steps[0]?.ts, 1100);
    assert.equal(steps[0]?.endTs, 2000);
    assert.equal(steps[1]?.kind, 'tool');
    assert.equal(steps[1]?.summary, 'Check git status');
    assert.equal(steps[1]?.detail, 'git status');
    assert.equal(steps[1]?.ts, 2000);
    assert.equal(steps[1]?.endTs, 3200);
  });

  it('streams live token deltas in executeNativeMode for both HarnessDriver and injected executor paths', async () => {
    const sink = makeLiveSink();
    const makeBaseParams = (extra: Record<string, unknown> = {}) => ({
      actor: { id: 'root', kind: 'root', name: 'Leaf', model: 'agy-cli/test', workDir: process.cwd() },
      peekedInbox: [],
      store: {} as never,
      client: {} as never,
      tracesDir: '/tmp',
      sessionId: 'sess-1',
      turnId: 'turn-live-tok',
      turnAbort: new AbortController(),
      getInterrupted: () => ({ interrupted: false }),
      live: sink.live,
      ...extra,
    });

    const baseNativeArgs = () => ({
      cwd: process.cwd(),
      env: process.env,
      localRuntime: null,
      prompt: 'hi',
      buildFreshNativePrompt: () => 'hi',
      timeoutMs: 5_000,
      watchdog: createTurnWatchdog({ setupTimeoutMs: 5000, idleNoOutputTimeoutMs: 5000, activeToolGraceMs: 5000, hardTurnTimeoutMs: 5000, cancelGraceMs: 100 }, () => {}),
      stepInterrupt: createStepBoundaryInterruptController(100, () => {}),
      toolKeys: createActiveToolKeyTracker(),
      toolNameByCallId: new Map<string, string>(),
      watchdogTimedOutReason: () => null,
    });

    // 1. Injected executor path
    const res1 = await executeNativeMode({
      ...baseNativeArgs(),
      params: makeBaseParams({
        executor: async (req: { onEvent: (ev: unknown) => void }) => {
          req.onEvent({ type: 'text_delta', text: 'Hello ' });
          req.onEvent({ type: 'text_delta', text: 'world!' });
          req.onEvent({ type: 'result', text: 'Hello world!' });
          return { exitCode: 0, stderr: '', durationMs: 20 };
        },
      }) as never,
      resolvedModelRaw: 'agy-cli/test',
      stepCollector: createTurnStepCollector(),
    });
    assert.equal(res1.primaryText, 'Hello world!');
    assert.deepEqual(sink.events.filter((e) => e.kind === 'token').map((e) => e.text), ['Hello ', 'world!']);

    // 2. Production HarnessDriver path
    sink.events.length = 0;
    const fakeDriver: HarnessDriver = {
      id: 'fake-agy',
      transport: 'stdio',
      continuationKey: 'agy',
      matchesModel: (m) => m.startsWith('fake-agy'),
      async probe() { return { driverId: 'fake-agy', transport: 'stdio', available: true }; },
      capabilities() {
        return {
          transport: 'stdio', supportsResume: true, supportsFork: false, supportsSteer: 'cancel_resend',
          supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: false,
          supportsLiveModelSwitch: false, supportsLiveEffortSwitch: false, supportsLivePermissionSwitch: false,
          supportsNativeSandbox: false, attribution: 'none', queue: { durable: false },
          refusedOptions: {}, resumeSemantics: { model: 'next_turn', cwdEnforced: true },
        };
      },
      async open(_opts: HarnessOpenOptions): Promise<HarnessSessionSpi> {
        let seq = 0;
        const observers = new Set<(rec: RawRecord) => void>();
        const emitFrame = (events: RuntimeEventBody[]) => {
          const rec: RawRecord = {
            kind: 'frame', sessionId: 'fake-s1', agentPath: [], seq: ++seq,
            receivedAt: Date.now(), frameType: 'fake/frame', native: null, events,
          };
          for (const o of observers) o(rec);
        };
        return {
          queue: async ({ inputId }) => ({ ok: false, requestId: inputId }),
          driverId: 'fake-agy',
          capabilities: fakeDriver.capabilities({ driverId: 'fake-agy', transport: 'stdio', available: true }),
          externalSessionId: 'fake-ext-1',
          records: () => [],
          subscribeRaw(observer) { observers.add(observer); return () => observers.delete(observer); },
          setInteractionHandler() {},
          async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
            setImmediate(() => {
              emitFrame([{ type: 'turn_started', inputId: input.inputId }]);
              emitFrame([{ type: 'thinking_delta', text: '' }]);
              emitFrame([{ type: 'tool_started', callId: 'tc1', toolName: 'run_command', input: { raw: { CommandLine: 'ls', toolSummary: 'List files' }, command: 'ls', summary: 'List files' } }]);
              emitFrame([{ type: 'tool_ended', callId: 'tc1', toolName: 'run_command', output: { raw: 'a.txt', stdout: 'a.txt', isError: false } }]);
              emitFrame([{ type: 'text_delta', text: 'draft', provisional: true }]);
              emitFrame([{ type: 'text_delta', text: 'Final ' }]);
              emitFrame([{ type: 'text_delta', text: 'answer.' }]);
              emitFrame([{ type: 'turn_ended', outcome: 'completed', finalText: 'Final answer.' }]);
            });
            return { ok: true, requestId: input.inputId };
          },
          async abort() { return { ok: true, requestId: 'control' }; },
          async stopTask() { return { ok: true, requestId: 'control' }; },
          async setPermissionMode() { return { ok: true, requestId: 'control' }; },
          async dispose() {},
        };
      },
    };
    const registry = createHarnessDriverRegistry({ drivers: [{ driver: fakeDriver }] });
    const stepCollector2 = createTurnStepCollector();
    const res2 = await executeNativeMode({
      ...baseNativeArgs(),
      params: makeBaseParams({ harnessRegistry: registry, harnessDriverId: 'fake-agy' }) as never,
      resolvedModelRaw: 'fake-agy/m1',
      stepCollector: stepCollector2,
    });
    assert.equal(res2.primaryText, 'Final answer.');
    assert.deepEqual(sink.events.filter((e) => e.kind === 'token').map((e) => e.text), ['Final ', 'answer.']);
    assert.ok(sink.events.some((e) => e.kind === 'status' && e.text === 'running'));
    assert.equal(sink.events.find((e) => e.kind === 'tool_start')?.meta?.summary, 'List files');
    assert.equal(stepCollector2.getSteps()[0]?.summary, 'List files');
    assert.ok(typeof stepCollector2.getSteps()[0]?.endTs === 'number');
  });
});

function createTempStore() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r75-test-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  const kdb = openKernelDb(dbPath);
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  return {
    tmpDir,
    dbPath,
    tracesDir,
    kdb,
    store,
    cleanup() {
      store.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('cross-runner preemptedUnaddressedSeqs continuity', () => {
  it('findPriorAgySession and findPriorDelegateSession preserve preemptedUnaddressedSeqs across incompatible continuation/workDir and failed cross-runtime retries, but clear across compact', (t) => {
    const { kdb, store, cleanup } = createTempStore();
    t.after(cleanup);

    kdb.raw.prepare(
      `INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'Master', 'idle', '/repo/b', 1)`,
    ).run();
    kdb.raw.prepare(
      `INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('w1', 'worker', 'Worker', 'idle', '/repo/w', 1)`,
    ).run();

    // Native actor: preempted on agy with workDir /repo/a
    kdb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, created_at)
       VALUES ('m-asst-1', 'root', 't1', 'assistant', 'assistant', 'partial', ?, 100)`,
    ).run(JSON.stringify({
      agySessionId: 'sid-agy-1',
      runtimeId: 'runner-2',
      continuationKey: 'agy',
      workDir: '/repo/a',
      preemptedUnaddressedSeqs: [101, 102],
      preemptedHasOwnerInput: true,
    }));

    // Cross-engine (codex) + different workDir (/repo/b) -> compatible === false, sessionId === null,
    // but preemptedUnaddressedSeqs + preemptedHasOwnerInput MUST still be preserved!
    const priorCrossEngine = findPriorAgySession(store, 'root', 'codex', '/repo/b');
    assert.ok(priorCrossEngine);
    assert.equal(priorCrossEngine.sessionId, null);
    assert.equal(priorCrossEngine.incompatibleContinuation, true);
    assert.deepEqual(priorCrossEngine.preemptedUnaddressedSeqs, [101, 102]);
    assert.equal(priorCrossEngine.preemptedHasOwnerInput, true);

    // Failed retry on runner-3 without sessionId MUST NOT drop preemptedUnaddressedSeqs
    kdb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, created_at)
       VALUES ('m-fail-2', 'root', 't2', 'assistant', 'assistant', 'failed', ?, 200)`,
    ).run(JSON.stringify({
      runtimeId: 'runner-3',
      failed: true,
      preemptedUnaddressedSeqs: [101, 102],
      preemptedHasOwnerInput: true,
    }));
    const priorAfterCrossRunnerFail = findPriorAgySession(store, 'root', 'agy', '/repo/a');
    assert.ok(priorAfterCrossRunnerFail);
    assert.equal(priorAfterCrossRunnerFail.sessionId, null);
    assert.deepEqual(priorAfterCrossRunnerFail.preemptedUnaddressedSeqs, [101, 102]);
    assert.equal(priorAfterCrossRunnerFail.preemptedHasOwnerInput, true);

    // A retry can send the outstanding replies before failing without a session id.
    kdb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, created_at)
       VALUES ('m-fail-cleared', 'root', 't2b', 'assistant', 'assistant', 'failed', ?, 250)`,
    ).run(JSON.stringify({ runtimeId: 'runner-3', failed: true, preemptedUnaddressedSeqs: [] }));
    const cleared = findPriorAgySession(store, 'root', 'agy', '/repo/a');
    assert.ok(cleared);
    assert.equal(cleared.preemptedUnaddressedSeqs, undefined);
    assert.equal(cleared.preemptedHasOwnerInput, undefined);

    // Delegate actor: preempted on agy, then switched continuationKey to codex
    kdb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, created_at)
       VALUES ('m-del-1', 'w1', 'dt1', 'assistant', 'delegate', 'partial', ?, 100)`,
    ).run(JSON.stringify({
      externalSessionId: 'ext-sid-1',
      runtimeId: 'runner-1',
      continuationKey: 'agy',
      preemptedUnaddressedSeqs: [201],
      preemptedHasOwnerInput: false,
    }));
    const priorDel = findPriorDelegateSession(store, 'w1', 'codex', '/repo/w');
    assert.ok(priorDel);
    assert.equal(priorDel.sessionId, null);
    assert.deepEqual(priorDel.preemptedUnaddressedSeqs, [201]);

    // Compact boundary MUST clear preemptedUnaddressedSeqs
    kdb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, created_at)
       VALUES ('cmp-1', 'root', 't3', 'system', 'compact', 'handoff', ?, 300)`,
    ).run(JSON.stringify({ content: 'handoff summary' }));
    const priorAfterCompact = findPriorAgySession(store, 'root', 'agy', '/repo/a');
    assert.ok(priorAfterCompact);
    assert.equal(priorAfterCompact.preemptedUnaddressedSeqs, undefined);
  });

  it('buildHarnessTurnPrompts injects <sys kind="preempt_resume"> in fresh/cross-runner prompts and prioritizes those seqs in continuity history', (t) => {
    const { kdb, store, cleanup } = createTempStore();
    t.after(cleanup);

    kdb.raw.prepare(
      `INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'Master', 'idle', '/repo', 1)`,
    ).run();

    // Seed an older preempted message (seq 7) followed by 8 newer messages so seq 7 is outside the last-6 hot tail.
    const longPreemptBody = 'PREEMPT_HEAD_' + 'A'.repeat(3000) + '_PREEMPT_TAIL';
    kdb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, created_at)
       VALUES ('inbox:root:7', 'root', 't1', 'user', 'user', ?, ?, 100)`,
    ).run(longPreemptBody, JSON.stringify({ senderId: 'user', inboxKind: 'user_message', inboxSeq: 7 }));
    for (let i = 8; i <= 15; i += 1) {
      kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, created_at)
         VALUES (?, 'root', ?, 'assistant', 'assistant', ?, ?, ?)`,
      ).run(`m-${i}`, `t-${i}`, `reply ${i}`, JSON.stringify({}), 100 + i);
    }

    // With priorityInboxSeqs=[7], seq 7 gets hot-tail 8KB budget instead of 2KB warm-middle clipping
    const histWithPriority = buildAgyContinuityHistory(store, 'root', {
      priorityInboxSeqs: [7],
      maxBytes: 40_000,
    });
    assert.ok(histWithPriority);
    assert.ok(histWithPriority.includes(longPreemptBody), 'priority seq should not be clipped to 2KB warm-middle cap');

    const actor = store.actors.get('root')!;
    const built = buildHarnessTurnPrompts({
      isDelegate: false,
      actor,
      resolvedModelRaw: 'agy/default',
      effectiveNativeRuntimeMode: 'agy-cli',
      targetContinuationKey: 'agy',
      store,
      env: {},
      compactBoundary: 'genesis',
      priorNative: {
        sessionId: 'sid-old',
        runtimeId: 'runner-2',
        continuationKey: 'agy',
        lastTurnAt: 100,
        compactHandoff: null,
        compactBoundary: 'genesis',
        compactSeq: 0,
        lastInputTokens: 1000,
        lastCumulativeInputTokens: 1000,
        preemptedUnaddressedSeqs: [7],
      },
      priorDelegateRuntimeId: null,
      priorDelegateContinuationKey: null,
      priorHadSession: true,
      nativeRuntimeChanged: true,
      delegateRuntimeChanged: false,
      resumeSessionId: null, // cross-runner switch -> fresh prompt!
      localRuntime: { id: 'runner-3', seedHomeDir: '' },
      pendingInboxIds: new Set(['inbox:root:16']),
      retryRecoveryBanner: null,
      preemptedUnaddressedSeqs: [7],
      userMessageBlock: '<ch:owner id="inbox:root:16">new message</ch:owner>',
      suggestCompactHint: false,
      nativeOpts: {},
    });

    assert.match(built.prompt, /<sys kind="preempt_resume" prev_seqs="7"/);
    assert.ok(built.prompt.includes(longPreemptBody));
    // Fallback buildFreshNativePrompt(false) also includes <sys kind="preempt_resume">
    const fallbackPrompt = built.buildFreshNativePrompt(false);
    assert.match(fallbackPrompt, /<sys kind="preempt_resume" prev_seqs="7"/);
  });

  it('runHarnessTurn preserves and injects <sys kind="preempt_resume"> when switching runners after preemption, and clears on completion', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r75-e2e-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const workDir = path.join(tmpDir, 'work');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    t.after(async () => {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    await kClient.connect();
    await client.connect();
    await kClient.request({
      op: 'actor.upsert',
      actor: {
        id: 'root', kind: 'root', name: 'Master', status: 'idle',
        model: 'agy/default', workDir, budgetCents: 10_000,
      },
    });

    // Seed Turn 1 (runner-2, preempted State A -> drained inbox seq 1)
    const msg1 = await kClient.request({
      op: 'inbox.post',
      message: { targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text: 'first question' } },
    }) as { inboxSeq: number };
    assert.ok(msg1.inboxSeq > 0);

    // Pre-seed messages_meta as if Turn 1 on runner-2 was preempted after draining msg1
    kdb.raw.prepare(`UPDATE inbox SET drained_at = 100 WHERE seq = ?`).run(msg1.inboxSeq);
    kdb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, created_at)
       VALUES (?, 'root', 't1', 'user', 'user', 'first question', ?, 100)`,
    ).run(`inbox:root:${msg1.inboxSeq}`, JSON.stringify({ senderId: 'user', inboxKind: 'user_message', inboxSeq: msg1.inboxSeq }));
    kdb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, created_at)
       VALUES ('m-t1-asst', 'root', 't1', 'assistant', 'assistant', 'interrupted', ?, 101)`,
    ).run(JSON.stringify({
      agySessionId: 'sid-runner-2',
      runtimeId: 'runner-2',
      continuationKey: 'agy',
      workDir,
      preemptedUnaddressedSeqs: [msg1.inboxSeq],
      preemptedHasOwnerInput: true,
    }));

    // Enqueue Turn 2 message
    await kClient.request({
      op: 'inbox.post',
      message: { targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text: 'follow up' } },
    });

    const capturedPrompts: string[] = [];
    // Turn 2: transient failure on runner-3 (cross-runner switch, no --resume) -> MUST preserve preemptedUnaddressedSeqs
    const acqFail = await client.acquireTurn('root', 't2-cross-runner-fail');
    assert.ok(acqFail.ok);
    const failSummary = await runHarnessTurn('native', {
      actor: store.actors.get('root')!,
      peekedInbox: store.inbox.peek('root'),
      store,
      client,
      tracesDir,
      sessionId: 'sess-t2-fail',
      turnId: 't2-cross-runner-fail',
      leaseEpoch: acqFail.leaseEpoch,
      reserveCents: 5,
      committedSeq: 0,
      sealedCalls: 0,
      readTraceBodies: {},
      turnAbort: new AbortController(),
      getInterrupted: () => ({ interrupted: false }),
      retryMaxAttempts: 3,
      retryBackoffMs: [0, 0, 0],
      env: { LEAF_RUNTIME_ID: 'runner-3' },
      executor: async (req) => {
        const parsed = JSON.parse(req.stdin ?? '{}') as { message?: { content?: string } };
        capturedPrompts.push(parsed.message?.content ?? req.stdin ?? '');
        assert.ok(!req.args.includes('--resume'), 'cross-runner switch must not pass --resume');
        return { exitCode: 1, signal: null, timedOut: false, aborted: false, stderr: '502 bad gateway', durationMs: 10 };
      },
    });
    await client.releaseTurn('root', 't2-cross-runner-fail', acqFail.leaseEpoch);
    assert.equal(failSummary.status, 'failed');
    assert.equal(capturedPrompts.length, 1);
    assert.match(capturedPrompts[0]!, new RegExp(`<sys kind="preempt_resume" prev_seqs="${msg1.inboxSeq}"`));
    assert.ok(capturedPrompts[0]!.includes('first question'));

    // Clear quarantine so Turn 3 can run immediately, and verify preemptedUnaddressedSeqs survived Turn 2's failure
    await kClient.request({ op: 'actor.resume', actorId: 'root' });
    const priorMid = findPriorAgySession(store, 'root', 'agy', workDir);
    assert.ok(priorMid);
    assert.deepEqual(priorMid.preemptedUnaddressedSeqs, [msg1.inboxSeq]);
    assert.equal(priorMid.preemptedHasOwnerInput, true);

    // Turn 3: completes on runner-3 -> still receives <sys kind="preempt_resume"> and clears it on success
    const acqOk = await client.acquireTurn('root', 't3-cross-runner-ok');
    assert.ok(acqOk.ok);
    const okSummary = await runHarnessTurn('native', {
      actor: store.actors.get('root')!,
      peekedInbox: store.inbox.peek('root'),
      store,
      client,
      tracesDir,
      sessionId: 'sess-t3-ok',
      turnId: 't3-cross-runner-ok',
      leaseEpoch: acqOk.leaseEpoch,
      reserveCents: 5,
      committedSeq: failSummary.committedSeq,
      sealedCalls: 0,
      readTraceBodies: {},
      turnAbort: new AbortController(),
      getInterrupted: () => ({ interrupted: false }),
      env: { LEAF_RUNTIME_ID: 'runner-3' },
      executor: async (req) => {
        const parsed = JSON.parse(req.stdin ?? '{}') as { message?: { content?: string } };
        capturedPrompts.push(parsed.message?.content ?? req.stdin ?? '');
        req.onEvent({
          type: 'result',
          sessionId: 'sid-runner-3',
          text: 'addressed both questions',
          ts: Date.now(),
        });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
      },
    });
    await client.releaseTurn('root', 't3-cross-runner-ok', acqOk.leaseEpoch);

    assert.equal(okSummary.status, 'completed', `expected completed, got ${okSummary.status}: ${okSummary.reason}`);
    assert.equal(capturedPrompts.length, 2);
    assert.match(capturedPrompts[1]!, new RegExp(`<sys kind="preempt_resume" prev_seqs="${msg1.inboxSeq}"`));
    assert.ok(capturedPrompts[1]!.includes('first question'));

    // After Turn 3 succeeds, preemptedUnaddressedSeqs is cleared
    const priorAfter = findPriorAgySession(store, 'root', 'agy', workDir);
    assert.ok(priorAfter);
    assert.equal(priorAfter.preemptedUnaddressedSeqs, undefined);
  });
});

describe('summarizeTimeoutInput preserves command skeleton & test paths while redacting secrets', () => {
  it('preserves node --test, env -i, cd &&, npx skeletons and repo-relative test filenames', () => {
    assert.equal(
      summarizeTimeoutInput('node --test packages/gateway/test/r63-node-dispatch-routing.test.ts'),
      'node --test packages/gateway/test/r63-node-dispatch-routing.test.ts',
    );
    assert.equal(
      summarizeTimeoutInput(
        'env -i PATH="/usr/bin:/bin" HOME=/tmp/clean API_KEY=sk-secret1234567890 node --test packages/runner/test/foo.test.ts',
      ),
      'env -i PATH=[redacted] HOME=[redacted] API_KEY=[redacted] node --test packages/runner/test/foo.test.ts',
    );
    assert.equal(
      summarizeTimeoutInput(
        'cd /tmp/worktrees/leaf-vnext/del-sim-123 && npx tsx --test packages/runner/test/turn-settlement-and-watchdog.test.ts',
      ),
      'cd [path] && npx tsx --test packages/runner/test/turn-settlement-and-watchdog.test.ts',
    );
    assert.equal(
      summarizeTimeoutInput('cd packages/runner && npm run build:dist'),
      'cd packages/runner && npm run build:dist',
    );
  });

  it('redacts tokens, auth headers, URL credentials/queries, inline scripts, and multiline heredocs', () => {
    const curlOut = summarizeTimeoutInput(
      'curl --token SECRET -H "Authorization: Bearer sk-1234567890abcdef" https://admin:TOPSECRET@api.example.com/v1/run?api_key=SECRET',
    );
    assert.equal(
      curlOut,
      'curl --token [redacted] -H [redacted] https://[redacted]@api.example.com/v1/run?[redacted]',
    );
    assert.doesNotMatch(curlOut, /SECRET|TOPSECRET|sk-1234567890abcdef/);

    const inlineNode = summarizeTimeoutInput(`node -e "const key = 'SUPER_SECRET'; while (true) {}"`);
    assert.match(inlineNode, /^node -e \[redacted, \d+ chars\]$/);
    assert.doesNotMatch(inlineNode, /SUPER_SECRET/);

    const inlineBash = summarizeTimeoutInput(`bash -c 'TOKEN=MY_SECRET sleep 999'`);
    assert.match(inlineBash, /^bash -c \[redacted, \d+ chars\]$/);
    assert.doesNotMatch(inlineBash, /MY_SECRET/);

    const heredoc = summarizeTimeoutInput("ctx post --to parent --file - <<'EOF'\nsecret payload line\nEOF");
    assert.match(heredoc, /^ctx post --to parent --file - <<'EOF' \[multiline, \d+ chars\]$/);
    assert.doesNotMatch(heredoc, /secret payload/);
  });

  it('surfaces actionable test filename in shellTimeoutRecoveryReason via createTurnWatchdog', async () => {
    let captured: TurnTimeoutSnapshot | undefined;
    const wd = createTurnWatchdog(
      {
        setupTimeoutMs: 5_000,
        idleNoOutputTimeoutMs: 5_000,
        activeToolGraceMs: 60,
        hardTurnTimeoutMs: 5_000,
        cancelGraceMs: 50,
      },
      (_reason, snapshot) => {
        captured = snapshot;
      },
      { checkIntervalMs: 25 },
    );
    try {
      wd.onToolStart(
        'call-1',
        'run_command',
        'env -i PATH=/usr/bin node --test packages/gateway/test/r63-node-dispatch-routing.test.ts',
      );
      await new Promise((r) => setTimeout(r, 140));
    } finally {
      wd.dispose();
    }
    assert.ok(captured);
    const reason = shellTimeoutRecoveryReason(captured);
    assert.ok(reason);
    assert.ok(reason.includes('env -i PATH=[redacted] node --test packages/gateway/test/r63-node-dispatch-routing.test.ts'));
    assert.doesNotMatch(reason, /\/usr\/bin/);
  });
});

describe('budgetInboxBatch guards short ordinary worker bodies (<= 84 chars)', () => {
  it('does not splice short bodies into duplicated head … tail receipts', () => {
    const items = [
      { seq: 1, targetActorId: 'root', senderId: 'w-short', kind: 'message', readUrgency: 'normal', createdAt: 1, payload: { text: 'ok' } },
      { seq: 2, targetActorId: 'root', senderId: 'w-exact84', kind: 'message', readUrgency: 'normal', createdAt: 1, payload: { text: 'a'.repeat(84) } },
      { seq: 3, targetActorId: 'root', senderId: 'w-long85', kind: 'message', readUrgency: 'normal', createdAt: 1, payload: { text: 'S' + 'm'.repeat(200) + 'E' } },
      // Force total batch > 24,000 chars with a protected owner message
      { seq: 4, targetActorId: 'root', senderId: 'user', kind: 'user_message', readUrgency: 'now', createdAt: 1, payload: { text: 'X'.repeat(24_500) } },
    ];
    const parts = items.map((item) =>
      formatChannelEnvelope(item, String(item.payload.text), {
        actor: { id: 'root', kind: 'root', parentId: null, projectId: null },
        workerCtx: '1k/100k',
      }),
    );

    const budgeted = budgetInboxBatch(items, parts);
    assert.equal(budgeted.length, 4);

    // Short body ("ok", len 2) MUST NOT become "ok … ok [ctx show ...]"
    assert.equal(budgeted[0], parts[0]);
    assert.doesNotMatch(budgeted[0]!, /ok … ok/);

    // Boundary body (len 84) MUST NOT be spliced
    assert.equal(budgeted[1], parts[1]);
    assert.doesNotMatch(budgeted[1]!, / … /);

    // Long body (len 202 > 84) IS compacted into head … tail [ctx show inbox:root:3]
    assert.match(budgeted[2]!, /S.* … .*E \[ctx show inbox:root:3\]<\/ch:worker>/);
    assert.ok(budgeted[2]!.length < parts[2]!.length);
  });
});

describe('backfillStepCollectorToolInput updates streaming tool_updated.input summaries & details', () => {
  it('replaces empty/{} tool_started placeholders across incremental tool_updated chunks, ignores progress-only updates, and masks ctx post --to user', () => {
    const collector = createTurnStepCollector();
    const sink = makeLiveSink();
    const names = new Map<string, string>();

    // 1. Streaming tool starts with `{}` placeholder input (as in Claude --include-partial-messages / Kimi KAP)
    forwardDelegateEventToLive(
      {
        type: 'tool_started',
        callId: 'c-stream-1',
        toolName: 'Bash',
        input: { raw: {} },
        ts: 1_000,
      },
      sink.live,
      collector,
      names,
    );
    assert.equal(collector.getSteps().length, 1);
    assert.equal(collector.getSteps()[0]?.kind === 'tool' ? collector.getSteps()[0]?.detail : undefined, '{}');
    assert.equal(collector.getSteps()[0]?.kind === 'tool' ? collector.getSteps()[0]?.summary : undefined, undefined);

    // Partial chunk 1, then complete chunk 2 (unwrapped raw RPC input object)
    assert.equal(backfillStepCollectorToolInput(collector, names, 'c-stream-1', { raw: '{"command":"npm' }), true);
    assert.equal(
      backfillStepCollectorToolInput(collector, names, 'c-stream-1', {
        command: 'npm run check:arch',
        toolSummary: 'Run architecture ratchets',
      }),
      true,
    );
    // Progress-only empty update MUST NOT clobber backfilled summary/detail
    assert.equal(backfillStepCollectorToolInput(collector, names, 'c-stream-1', { raw: {} }), false);

    const step1 = collector.getSteps()[0]!;
    assert.equal(step1.kind, 'tool');
    if (step1.kind === 'tool') {
      assert.equal(step1.summary, 'Run architecture ratchets');
      assert.equal(step1.detail, 'npm run check:arch');
    }

    // 2. Streaming `ctx post --to user` command arriving via tool_updated is masked consistently
    forwardDelegateEventToLive(
      { type: 'tool_started', callId: 'c-post-1', toolName: 'Bash', input: { raw: {} }, ts: 2_000 },
      sink.live,
      collector,
      names,
    );
    assert.equal(
      backfillStepCollectorToolInput(collector, names, 'c-post-1', {
        command: `ctx post --to user -m "${'secret '.repeat(1500)}"`,
      }),
      true,
    );
    const step2 = collector.getSteps()[1]!;
    assert.equal(step2.kind, 'tool');
    if (step2.kind === 'tool') {
      assert.equal(step2.summary, 'ctx post --to user');
    }
  });

  it('aborts post-first-frame silent turns at tightened idleNoOutputTimeoutMs (30m default / 60m persistent) while keeping active streaming turns alive', (t) => {
    const defPolicy = resolveTurnTimeoutPolicy({});
    const persistentPolicy = resolveTurnTimeoutPolicy({}, { persistent: true });
    assert.equal(defPolicy.idleNoOutputTimeoutMs, 30 * 60_000);
    assert.equal(persistentPolicy.idleNoOutputTimeoutMs, 60 * 60_000);

    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
    const timedOut: Array<{ reason: string; snapshot: TurnTimeoutSnapshot }> = [];
    const watchdog = createTurnWatchdog(
      defPolicy,
      (reason, snapshot) => {
        timedOut.push({ reason, snapshot });
      },
      { standbyClock: { nowMs: () => Date.now(), cpuMs: () => Date.now() } },
    );
    try {
      // Receive first real frame -> setup phase ends; silence is now guarded by 30m idleNoOutputTimeoutMs.
      watchdog.onActivity();
      // Negative control: emitting frames every 20m keeps the turn alive well past 30m total wall time.
      t.mock.timers.tick(20 * 60_000);
      assert.equal(timedOut.length, 0);
      watchdog.onActivity();
      t.mock.timers.tick(20 * 60_000);
      assert.equal(timedOut.length, 0);
      watchdog.onActivity();

      // Positive: going completely silent after a frame aborts at 30m (not 2h/3h!).
      t.mock.timers.tick(29 * 60_000);
      assert.equal(timedOut.length, 0);
      t.mock.timers.tick(61_000);
      assert.equal(timedOut.length, 1);
      assert.equal(timedOut[0]!.reason, 'turn_timeout:no_output');
      assert.ok(timedOut[0]!.snapshot.lastRawFrameAtMs !== null);
      assert.equal(timedOut[0]!.snapshot.activeTools.length, 0);
    } finally {
      watchdog.dispose();
    }
  });
});
