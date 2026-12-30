import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { createSandboxDriver } from '../../execd/src/index.ts';
import {
  AgyStreamJsonDriver,
  HarnessDriverRegistry,
  type DriverInstallation,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type ProcessSpawner,
  type RawRecord,
  type RuntimeEventBody,
  type SpawnedProcessHandle,
} from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, putTrace } from '../../kernel/src/index.ts';
import { evaluateConservationInvariants } from '../../kernel/src/protocol/handlers/diagnostics-invariants.ts';
import { ApiHarnessDriver } from '../src/api-harness-driver.ts';
import { ProtocolError } from '../src/boundary-client.ts';
import { executeDelegateMode } from '../src/harness-delegate-executor.ts';
import { buildAgyContinuityHistory } from '../src/harness-session-continuity.ts';
import {
  executeNativeMode,
  getDiscardedAttemptUsagesFromError,
  runDirectHarnessDelegateAttempt,
  type DiscardedAttemptUsage,
} from '../src/harness-turn-executors.ts';
import { startRunnerCtxProxy } from '../src/runner-ctx-proxy.ts';
import { buildHarnessAssistantMeta } from '../src/turn-telemetry.ts';
import {
  inspectUnconfirmedSpendLedger,
  recordUnconfirmedSpendLedger,
  replayUnconfirmedSpendLedger,
} from '../src/unconfirmed-spend-ledger.ts';
import { extractSessionIdFromEvent } from '../src/worker-lifecycle-helpers.ts';
import { finalizeHarnessTurnExecution } from '../src/harness-turn-finalize.ts';
import { createTurnStepCollector, type DelegateExecutor } from '../src/harness-turn-helpers.ts';
import type { AgyCliProcessExecutor } from '../src/harness-turn-runner.ts';
import { computeHarnessTurnContextTokens } from '../src/harness-turn-settlement.ts';
import {
  BoundaryClient,
  buildHarnessTurnAssistantPayload,
  createModelProvider,
  createTurnTimingTracker,
  DEFAULT_MAX_INLINE_TOOL_BYTES,
  findPriorAgySession,
  findPriorDelegateSession,
  PersistentWorkerLifecycleManager,
  ProviderHttpError,
  ReadOnlyLocalStore,
  runAgyCliTurn,
  runDelegateTurn,
  runTurnLoop,
  ToolExecutorBridge,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type PiAiRuntime,
} from '../src/index.ts';
import { finishToolCall, startToolCall } from '../src/pi-core/calls.ts';
import {
  estimateCostCents,
  estimateCostDetail,
  estimateExactCostCents,
  isLoopbackBaseUrl,
} from '../src/pi-core/pi-ai-loader.ts';
import { sanitizeGeminiPayloadContents } from '../src/pi-core/provider.ts';
import { buildPiStreamResponse, buildPiUsage } from '../src/pi-core/provider-adapter.ts';
import { hydrateTurnContext } from '../src/runner-loop.ts';
import { resolveTurnRetryPolicy } from '../src/turn-retry-policy.ts';
import { createActiveToolKeyTracker, createStepBoundaryInterruptController, createTurnWatchdog } from '../src/turn-watchdog.ts';
import { findPriorSessionCumulativeUsage, reconcileCumulativeSessionUsage, reconcileUsageAndCost } from '../src/usage-accounting.ts';
import { sleep } from './helpers/async.ts';
import { makeTmpDir } from './helpers/tmp.ts';

it('preserves explicit cache semantics over CLI family defaults during pricing', () => {
  const run = (rawCli: string, inputTokensIncludesCache?: boolean) => reconcileUsageAndCost({
    rawUsage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 800_000, inputTokensIncludesCache },
    rawCli, model: 'custom', targetContinuationKey: rawCli, ownerSessionId: null,
    env: { LEAF_MODEL_PRICING_JSON: JSON.stringify({ custom: { inputPerMillionCents: 100, cacheReadPerMillionCents: 10 } }) },
    turnSucceeded: true, sawStepUsage: false, lookupPriorWatermark: () => null, runningWatermarks: new Map(),
  });
  const gemini = run('gemini', true);
  assert.equal(gemini.usage.inputTokensIncludesCache, true);
  assert.equal(gemini.subscriptionEstimatedCents, 28);
  assert.equal(gemini.costCents, 0);
  assert.equal(run('codex', false).subscriptionEstimatedCents, 108);
  assert.equal(run('codex').subscriptionEstimatedCents, 28);
  assert.equal(run('claude').subscriptionEstimatedCents, 108);
});

function sha256Json(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

/**
 * Deterministic offline PiAiRuntime stub mimicking `@earendil-works/pi-ai`'s
 * `google-generative-ai` wire payload builder so we exercise the REAL
 * `PiAiModelProvider` -> `toPiMessages` -> `onPayload` -> `sanitizeGeminiPayloadContents` path.
 */
function buildMockGeminiContents(ctx: {
  systemPrompt?: string;
  messages?: Array<Record<string, unknown>>;
}): { systemInstruction: string; contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> } {
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
  for (const m of ctx.messages ?? []) {
    if (m.role === 'user') {
      const blocks = Array.isArray(m.content) ? m.content : [];
      const parts = blocks
        .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
        .map((b: any) => ({ text: b.text }));
      if (parts.length > 0) contents.push({ role: 'user', parts });
    } else if (m.role === 'assistant') {
      const blocks = Array.isArray(m.content) ? m.content : [];
      const parts: Array<Record<string, unknown>> = [];
      for (const b of blocks as Array<Record<string, unknown>>) {
        if (b.type === 'text' && typeof b.text === 'string') {
          parts.push({ text: b.text });
        } else if (b.type === 'toolCall') {
          parts.push({
            functionCall: { id: b.id, name: b.name, args: b.arguments ?? {} },
            ...(typeof b.thoughtSignature === 'string' ? { thoughtSignature: b.thoughtSignature } : {}),
          });
        }
      }
      if (parts.length > 0) contents.push({ role: 'model', parts });
    } else if (m.role === 'toolResult') {
      const text = Array.isArray(m.content)
        ? (m.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('')
        : '';
      const part = {
        functionResponse: {
          id: m.toolCallId,
          name: m.toolName ?? 'tool',
          response: { output: text },
        },
      };
      const prev = contents.at(-1);
      if (prev && prev.role === 'user' && prev.parts.every((p) => 'functionResponse' in p)) {
        prev.parts.push(part);
      } else {
        contents.push({ role: 'user', parts: [part] });
      }
    }
  }
  return { systemInstruction: ctx.systemPrompt ?? '', contents };
}

function makeFakeChild(pid: number) {
  const ee = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(ee, {
    pid,
    stdin,
    stdout,
    stderr,
    killed: false,
    kill: () => true,
  }) as unknown as ChildProcess;
  return { ee, stdin, stdout, stderr, child };
}

function makeAgySpawner(
  scriptedTurns: ReadonlyArray<readonly Record<string, unknown>[]>,
  onSpawn?: (args: readonly string[], turnIdx: number) => void,
): ProcessSpawner {
  let idx = 0;
  return {
    kind: 'local',
    async spawn(req): Promise<SpawnedProcessHandle> {
      const turnIdx = idx++;
      onSpawn?.(req.args, turnIdx);
      const frames = scriptedTurns[turnIdx] ?? [];
      const f = makeFakeChild(51_000 + turnIdx);
      f.stdin.on('data', () => {
        for (const frame of frames) f.stdout.write(`${JSON.stringify(frame)}\n`);
        f.stdout.end();
        f.stderr.end();
        f.ee.emit('exit', 0, null);
        f.ee.emit('close', 0, null);
      });
      return {
        child: f.child,
        pid: 51_000 + turnIdx,
        effectiveCwd: req.cwd,
        async killTree() { f.ee.emit('close', null, 'SIGTERM'); },
        async cleanup() {},
      };
    },
  };
}

function createFakePiAiRuntime(
  responses: Array<{
    text: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  }>,
): PiAiRuntime {
  let idx = 0;
  return {
    normalizeContext: (ctx) => ctx,
    loadApi: async () => ({
      stream: () => {
        const spec = responses[Math.min(idx++, responses.length - 1)]!;
        const content: Array<Record<string, unknown>> = [];
        if (spec.text) content.push({ type: 'text', text: spec.text });
        for (const tc of spec.toolCalls ?? []) {
          content.push({ type: 'toolCall', id: tc.id, name: tc.name, arguments: tc.arguments });
        }
        const msg = {
          content,
          usage: {
            input: spec.usage.input,
            output: spec.usage.output,
            cacheRead: spec.usage.cacheRead ?? 0,
            cacheWrite: spec.usage.cacheWrite ?? 0,
          },
          stopReason: spec.toolCalls && spec.toolCalls.length > 0 ? 'toolUse' : 'stop',
        };
        return {
          async *[Symbol.asyncIterator]() {
            if (spec.text) yield { type: 'text_delta', delta: spec.text };
          },
          result: async () => msg,
        };
      },
    }),
  };
}

describe('pi-core KV Prefix Cache invariance', () => {
  it('preserves byte-for-byte SHA-256 prefix across Turn N -> Turn N+1 with >16KB CAS overflow, parallel Gemini thoughtSignature, recovery banner, and compact hint', async () => {
    const dir = makeTmpDir('leaf-i3537-w2-a5-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await admin.upsertActor({
        id: 'worker-kv',
        kind: 'worker',
        name: 'KV Worker',
        status: 'idle',
        model: 'gemini-3-pro',
        workDir: dir,
        budgetCents: 10_000,
      });

      // Create an oversized >16 KB fixture file (~36 KB) that bash tool will read
      const largeFile = path.join(dir, 'oversized.log');
      const half = '0123456789abcdef_line_payload_\n'.repeat(600);
      const largePayload = `OVERFLOW_HEADER\n${half}OVERFLOW_MIDDLE\n${half}OVERFLOW_FOOTER\n`;
      assert.ok(Buffer.byteLength(largePayload, 'utf8') > DEFAULT_MAX_INLINE_TOOL_BYTES * 2);
      fs.writeFileSync(largeFile, largePayload, 'utf8');

      // Turn N inbox message
      await admin.postInbox({
        targetActorId: 'worker-kv',
        senderId: 'user',
        kind: 'input',
        payload: { text: `Inspect oversized log and summarize. ${'X'.repeat(2400)}` },
      });

      // Attempt 1 of Turn N fails with transient HTTP 503 -> triggers apiRecoveryBanner on Attempt 2
      const attempt1Systems: string[] = [];
      const failOnceProvider: ModelProvider = {
        kind: 'gemini',
        generate: async (req) => {
          attempt1Systems.push(req.system);
          throw new ProviderHttpError({ provider: 'gemini', status: 503, body: 'transient upstream error' });
        },
      };
      const failedAttempt = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-kv',
        sessionId: 'sess-kv-fail1',
        runtimeMode: 'api',
        provider: failOnceProvider,
        retryBackoffMs: [10, 20, 40],
      });
      assert.equal(failedAttempt.status, 'failed');
      assert.equal(failedAttempt.retryAttempt, 1);

      await sleep(20);
      // Prepare real PiAiModelProvider (google-generative-ai) backed by offline mock PiAiRuntime
      // so every step captures the exact post-onPayload Gemini wire request AND ModelRequest.
      const capturedWirePayloads: Array<{
        systemInstruction: string;
        contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      }> = [];
      const capturedModelRequests: ModelRequest[] = [];

      let geminiStep = 0;
      const scriptedReplies: Array<Array<Record<string, unknown>>> = [
        // Turn N, Step 1: parallel 2-tool-call Gemini turn — ONLY the 1st functionCall carries thoughtSignature!
        [
          { type: 'text', text: 'Running two parallel inspection commands.' },
          {
            type: 'toolCall',
            id: 'call_overflow_1',
            name: 'bash',
            arguments: { command: `cat ${JSON.stringify(largeFile)}` },
            thoughtSignature: 'gemini_sig_parallel_turn_1',
          },
          {
            type: 'toolCall',
            id: 'call_small_2',
            name: 'bash',
            arguments: { command: 'printf SMALL_PARALLEL_OK' },
            // Intentionally NO thoughtSignature on 2nd parallel call per Gemini 3/4 spec!
          },
        ],
        // Turn N, Step 2: finishes Turn N cleanly
        [{ type: 'text', text: 'Turn N complete: both parallel calls inspected.' }],
        // Turn N+1, Step 1: receives hydrated Turn N history + new user message
        [{ type: 'text', text: 'Turn N+1 complete with intact KV prefix.' }],
      ];

      const mockPiAiRuntime: PiAiRuntime = {
        normalizeContext: (ctx) => ctx,
        loadApi: async () => ({
          stream: (model, ctx, opts) => {
            const wirePayload = buildMockGeminiContents(ctx as any);
            const blocks = scriptedReplies[geminiStep++] ?? [{ type: 'text', text: 'ok' }];
            const runPayloadHook = async () => {
              const onPayload = opts?.onPayload as
                | ((p: Record<string, unknown>, m: Record<string, unknown>) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void)
                | undefined;
              let finalPayload: any = wirePayload;
              if (onPayload) {
                const returned = await onPayload(wirePayload as unknown as Record<string, unknown>, model);
                if (returned !== undefined) finalPayload = returned;
              }
              capturedWirePayloads.push(structuredClone(finalPayload));
            };
            const ready = runPayloadHook();
            return {
              async *[Symbol.asyncIterator]() {
                await ready;
                yield { type: 'start' };
              },
              async result() {
                await ready;
                return {
                  content: blocks,
                  usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
                  stopReason: blocks.some((b) => b.type === 'toolCall') ? 'toolUse' : 'stop',
                };
              },
            };
          },
        }),
      };

      const innerGeminiProvider = createModelProvider({
        kind: 'gemini',
        apiKey: 'test-key',
        contextWindow: 100_000,
        retry: false,
        piAiRuntime: mockPiAiRuntime,
      });

      const recordingProvider: ModelProvider = {
        kind: 'gemini',
        async generate(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
          capturedModelRequests.push({
            ...req,
            messages: req.messages.map((m) => ({
              ...m,
              ...(m.toolCalls ? { toolCalls: m.toolCalls.map((tc) => ({ ...tc })) } : {}),
            })),
          });
          return innerGeminiProvider.generate(req, signal);
        },
      };

      const sandbox = createSandboxDriver({ mode: 'local' });
      const toolExecutor = new ToolExecutorBridge({
        tracesDir,
        maxInlineBytes: DEFAULT_MAX_INLINE_TOOL_BYTES,
        runtime: { worktreeRoot: dir, writeScope: ['.'], sandbox, actorId: 'worker-kv' },
      });

      // Run Turn N (Attempt 2 -> apiRecoveryBanner active on step 1; contextWindowTokens sized to emit warn_65/urgent_85 on step 2 without crossing 90%)
      const kvSysTokens = Math.ceil((attempt1Systems[0]?.length ?? 0) / 4);
      const kvContextWindow = Math.max(8_000, kvSysTokens + 7_200);
      const turnNSummary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-kv',
        sessionId: 'sess-kv-turn-n',
        runtimeMode: 'api',
        provider: recordingProvider,
        toolExecutor,
        contextWindowTokens: kvContextWindow,
      });

      assert.equal(turnNSummary.status, 'completed', `Turn N failed: ${turnNSummary.reason}`);
      assert.equal(turnNSummary.stepsCompleted, 2);
      assert.ok((turnNSummary.spilledTraceIds?.length ?? 0) >= 1, 'oversized >16KB tool output must spill to CAS');
      assert.ok(
        turnNSummary.compactHintsEmitted?.includes('hint_65') ||
          turnNSummary.compactHintsEmitted?.includes('hint_80') ||
          turnNSummary.compactHintsEmitted?.includes('hint_90'),
        `expected compact hint to trigger on Turn N step 2, got: ${JSON.stringify(turnNSummary.compactHintsEmitted)}`,
      );

      // Verify CAS holds the FULL untruncated >16 KB raw payload
      const spilledTraceId = turnNSummary.spilledTraceIds![0]!;
      const casBody = ro.traces.readBody(spilledTraceId);
      assert.equal(casBody.text, largePayload.trimEnd(), 'CAS must retain full untruncated >16KB tool output');

      // Run Turn N+1 with a fresh follow-up inbox message
      await admin.postInbox({
        targetActorId: 'worker-kv',
        senderId: 'user',
        kind: 'input',
        payload: { text: 'Follow-up question on Turn N+1' },
      });
      const turnNPlus1Summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-kv',
        sessionId: 'sess-kv-turn-n-plus-1',
        runtimeMode: 'api',
        provider: recordingProvider,
        toolExecutor,
        contextWindowTokens: 100_000,
      });
      assert.equal(turnNPlus1Summary.status, 'completed', `Turn N+1 failed: ${turnNPlus1Summary.reason}`);
      assert.equal(capturedModelRequests.length, 3);
      assert.equal(capturedWirePayloads.length, 3);

      const reqNStep1 = capturedModelRequests[0]!;
      const reqNStep2 = capturedModelRequests[1]!;
      const reqNPlus1 = capturedModelRequests[2]!;

      // 1. frozen.system MUST be 100% byte-identical across attempt 1, Turn N step 1 (with recovery banner),
      //    Turn N step 2 (with compact hint), and Turn N+1!
      assert.equal(reqNStep1.system, attempt1Systems[0]!, 'frozen.system must NOT change when apiRecoveryBanner is active');
      assert.equal(reqNStep2.system, reqNStep1.system, 'frozen.system must stay byte-identical between step 1 and step 2');
      assert.equal(reqNPlus1.system, reqNStep1.system, 'frozen.system must stay byte-identical across Turn N -> Turn N+1');
      assert.ok(!reqNStep1.system.includes('<interrupted-turn-recovery>'), 'apiRecoveryBanner must NEVER mutate frozen.system');
      assert.ok(!reqNStep2.system.includes('<sys kind="compact_hint"'), 'compact hint must NEVER mutate frozen.system');

      // 2. apiRecoveryBanner must be injected ONLY as a trailing transient user message on Turn N step 1
      assert.equal(reqNStep1.messages.at(-1)?.role, 'user');
      assert.match(reqNStep1.messages.at(-1)!.content, /<interrupted-turn-recovery>/);
      assert.ok(!reqNStep2.messages.some((m) => m.content.includes('<interrupted-turn-recovery>')));
      assert.ok(!reqNPlus1.messages.some((m) => m.content.includes('<interrupted-turn-recovery>')));

      // 3. <sys kind="compact_hint"> must be injected ONLY as a trailing transient user message on Turn N step 2
      assert.equal(reqNStep2.messages.at(-1)?.role, 'user');
      assert.match(reqNStep2.messages.at(-1)!.content, /<sys kind="compact_hint"/);
      assert.ok(!reqNPlus1.messages.some((m) => m.content.includes('<sys kind="compact_hint"')));

      // 4. Overflow tool result in Turn N+1 must stay <= 16 KB (truncated summary, NEVER expanded CAS body)
      const turnNToolMsg = reqNStep2.messages.find((m) => m.role === 'tool' && m.toolCallId === 'call_overflow_1')!;
      const turnNPlus1ToolMsg = reqNPlus1.messages.find((m) => m.role === 'tool' && m.toolCallId === 'call_overflow_1')!;
      assert.ok(turnNToolMsg && turnNPlus1ToolMsg);
      assert.ok(Buffer.byteLength(turnNPlus1ToolMsg.content, 'utf8') <= DEFAULT_MAX_INLINE_TOOL_BYTES);
      assert.match(turnNPlus1ToolMsg.content, /OVERFLOW_HEADER[\s\S]*output truncated[\s\S]*OVERFLOW_FOOTER/);
      assert.ok(!turnNPlus1ToolMsg.content.includes('OVERFLOW_MIDDLE'), 'Turn N+1 must NOT re-expand spilled CAS output');
      assert.equal(turnNPlus1ToolMsg.content, turnNToolMsg.content, 'Turn N+1 tool output must be byte-identical to Turn N');

      // 5. SHA-256 BYTE-FOR-BYTE EQUALITY of ModelRequest prefix:
      //    Turn N Step 2 prefix (excluding trailing transient compact hint) === Turn N+1 prefix (first 4 messages: user, assistant, tool1, tool2)
      const turnNModelPrefix: { system: string; messages: ModelMessage[] } = {
        system: reqNStep2.system,
        messages: reqNStep2.messages.slice(0, -1), // strip trailing transient <harness-compact-hint>
      };
      const turnNPlus1ModelPrefix: { system: string; messages: ModelMessage[] } = {
        system: reqNPlus1.system,
        messages: reqNPlus1.messages.slice(0, turnNModelPrefix.messages.length),
      };
      assert.equal(turnNModelPrefix.messages.length, 4, 'expected [user, assistant(2 parallel calls), tool1, tool2]');
      assert.equal(
        sha256Json(turnNPlus1ModelPrefix),
        sha256Json(turnNModelPrefix),
        'Turn N+1 hydrated ModelRequest prefix SHA-256 MUST equal Turn N prefix byte-for-byte',
      );

      // 6. SHA-256 BYTE-FOR-BYTE EQUALITY of Gemini wire payload prefix (systemInstruction + contents)!
      const wireNStep2 = capturedWirePayloads[1]!;
      const wireNPlus1 = capturedWirePayloads[2]!;
      // wireNStep2.contents = [user, model(fc1+fc2), user(fr1+fr2), user(transient compact hint)]
      const turnNWirePrefix = {
        systemInstruction: wireNStep2.systemInstruction,
        contents: wireNStep2.contents.slice(0, -1),
      };
      const turnNPlus1WirePrefix = {
        systemInstruction: wireNPlus1.systemInstruction,
        contents: wireNPlus1.contents.slice(0, turnNWirePrefix.contents.length),
      };
      assert.equal(turnNWirePrefix.contents.length, 3, 'expected [user, model(2 parallel calls), user(2 parallel responses)]');
      assert.equal(
        sha256Json(turnNPlus1WirePrefix),
        sha256Json(turnNWirePrefix),
        'Turn N+1 Gemini wire prefix SHA-256 MUST equal Turn N wire prefix byte-for-byte',
      );

      // 7. Parallel Gemini functionCalls & functionResponses MUST stay native structured parts (NOT downgraded to text!)
      for (const label of ['Turn N Step 2', 'Turn N+1'] as const) {
        const wire = label === 'Turn N Step 2' ? wireNStep2 : wireNPlus1;
        const modelTurn = wire.contents[1]!;
        const fnCalls = modelTurn.parts.filter((p) => 'functionCall' in p);
        assert.equal(fnCalls.length, 2, `${label}: both parallel functionCalls must remain native structured parts`);
        assert.equal((fnCalls[0]!.functionCall as any).id, 'call_overflow_1');
        assert.equal(fnCalls[0]!.thoughtSignature, 'gemini_sig_parallel_turn_1');
        assert.equal((fnCalls[1]!.functionCall as any).id, 'call_small_2');
        assert.equal(fnCalls[1]!.thoughtSignature, undefined);
        assert.ok(
          !modelTurn.parts.some((p) => typeof p.text === 'string' && p.text.includes('[tool_call')),
          `${label}: must NOT falsely downgrade 2nd parallel functionCall to plain text`,
        );

        const toolRespTurn = wire.contents[2]!;
        const fnResps = toolRespTurn.parts.filter((p) => 'functionResponse' in p);
        assert.equal(fnResps.length, 2, `${label}: both parallel functionResponses must remain native structured parts`);
        assert.equal((fnResps[0]!.functionResponse as any).id, 'call_overflow_1');
        assert.equal((fnResps[1]!.functionResponse as any).id, 'call_small_2');
        assert.ok(
          !toolRespTurn.parts.some((p) => typeof p.text === 'string' && p.text.includes('[tool_result')),
          `${label}: must NOT falsely downgrade 2nd parallel functionResponse to plain text`,
        );
      }
    } finally {
      ro.close();
      await admin.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sanitizeGeminiPayloadContents preserves signed parallel turns while downgrading turns whose FIRST functionCall lacks thoughtSignature', () => {
    const contents = [
      // Turn 1: valid Gemini parallel multi-tool-call turn (1st has thoughtSignature, 2nd & 3rd omit it)
      {
        role: 'model',
        parts: [
          { text: 'Checking three files in parallel.' },
          { functionCall: { id: 'p1', name: 'read', args: { path: 'a.ts' } }, thoughtSignature: 'sig_parallel_ok' },
          { functionCall: { id: 'p2', name: 'read', args: { path: 'b.ts' } } },
          { functionCall: { id: 'p3', name: 'read', args: { path: 'c.ts' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'p1', name: 'tool', response: { output: 'A' } } },
          { functionResponse: { id: 'p2', name: 'tool', response: { output: 'B' } } },
          { functionResponse: { id: 'p3', name: 'tool', response: { output: 'C' } } },
        ],
      },
      // Turn 2: legacy / cross-provider turn where FIRST functionCall lacks thoughtSignature
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'u1', name: 'bash', args: { command: 'echo 1' } } },
          { functionCall: { id: 'u2', name: 'bash', args: { command: 'echo 2' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'u1', name: 'bash', response: { output: '1' } } },
          { functionResponse: { id: 'u2', name: 'bash', response: { output: '2' } } },
        ],
      },
      // Turn 3: malformed turn where 1st functionCall lacks thoughtSignature even though 2nd has one -> must downgrade whole turn
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'm1', name: 'bash', args: { command: 'bad1' } } },
          { functionCall: { id: 'm2', name: 'bash', args: { command: 'bad2' } }, thoughtSignature: 'stray_sig' },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'm1', name: 'bash', response: { output: 'r1' } } },
          { functionResponse: { id: 'm2', name: 'bash', response: { output: 'r2' } } },
        ],
      },
    ];

    sanitizeGeminiPayloadContents(contents);

    // Turn 1: all 3 parallel functionCalls and all 3 functionResponses stay native structured parts,
    // and generic "tool" response names are remapped to "read".
    assert.equal(contents[0]!.parts.filter((p: any) => p.functionCall).length, 3);
    assert.equal(contents[1]!.parts.filter((p: any) => p.functionResponse).length, 3);
    assert.deepEqual(
      contents[1]!.parts.map((p: any) => p.functionResponse?.name),
      ['read', 'read', 'read'],
    );

    // Turn 2: both unsigned functionCalls and responses are downgraded to plain text
    assert.equal(contents[2]!.parts.filter((p: any) => p.functionCall).length, 0);
    assert.match((contents[2]!.parts[0] as any).text, /^\[tool_call id=u1 name=bash\]/);
    assert.match((contents[2]!.parts[1] as any).text, /^\[tool_call id=u2 name=bash\]/);
    assert.equal(contents[3]!.parts.filter((p: any) => p.functionResponse).length, 0);
    assert.match((contents[3]!.parts[0] as any).text, /^\[tool_result id=u1 name=bash\]/);
    assert.match((contents[3]!.parts[1] as any).text, /^\[tool_result id=u2 name=bash\]/);

    // Turn 3: first functionCall lacks signature -> whole turn and its responses safely downgraded
    assert.equal(contents[4]!.parts.filter((p: any) => p.functionCall).length, 0);
    assert.equal(contents[5]!.parts.filter((p: any) => p.functionResponse).length, 0);
    assert.match((contents[4]!.parts[0] as any).text, /^\[tool_call id=m1 name=bash\]/);
    assert.match((contents[4]!.parts[1] as any).text, /^\[tool_call id=m2 name=bash\]/);
    assert.match((contents[5]!.parts[0] as any).text, /^\[tool_result id=m1 name=bash\]/);
    assert.match((contents[5]!.parts[1] as any).text, /^\[tool_result id=m2 name=bash\]/);
  });

  it('hydrateTurnContext falls back to CAS for tool entries only when summary is empty, while keeping CAS hydration for non-tool notes', () => {
    const dir = makeTmpDir('leaf-i3537-w2-a5-fallback-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    try {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, model, budget_cents, spent_cents, updated_at)
           VALUES ('a1', 'worker', 'A1', 'idle', 'gemini-3-pro', 1000, 0, ?)`,
        )
        .run(now);

      putTrace(db, tracesDir, 'trace-note', 'FULL_NOTE_BODY_FROM_CAS', { now, pinned: true });
      putTrace(db, tracesDir, 'trace-legacy-tool', 'LEGACY_EMPTY_SUMMARY_TOOL_TRACE', { now, pinned: true });
      putTrace(db, tracesDir, 'trace-spilled-tool', 'HUGE_RAW_OUTPUT_SHOULD_NOT_REPLACE_SUMMARY', { now, pinned: true });

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, 'a1', ?, ?, ?, ?, 10, 0, ?, ?)`,
      );
      const insView = db.raw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
         VALUES ('a1', ?, ?, ?, 1, 10, ?, ?, ?)`,
      );

      // 1. Non-tool note with short summary + full CAS trace -> MUST still hydrate full CAS body
      insMsg.run('note-1', 'system', 'note', 'short preview', 'trace-note', now, '{}');
      insView.run('note-1', 'note', 1, 'trace-note', now, now);

      // 2. Assistant requesting two tools
      insMsg.run(
        'asst-1',
        'assistant',
        'assistant',
        'calling tools',
        null,
        now + 1,
        JSON.stringify({
          toolCalls: [
            { callId: 'c_spilled', tool: 'bash', args: { command: 'big' } },
            { callId: 'c_legacy', tool: 'bash', args: { command: 'legacy' } },
          ],
        }),
      );
      insView.run('asst-1', 'assistant', 2, null, now + 1, now + 1);

      // 3. Tool with non-empty truncated summary + CAS trace -> MUST prefer summary
      insMsg.run(
        'tool-spilled',
        'tool',
        'tool',
        'TRUNCATED_16KB_SUMMARY',
        'trace-spilled-tool',
        now + 2,
        JSON.stringify({ callId: 'c_spilled', tool: 'bash' }),
      );
      insView.run('tool-spilled', 'tool', 3, 'trace-spilled-tool', now + 2, now + 2);

      // 4. Legacy tool with EMPTY summary + CAS trace -> MUST fall back to CAS trace
      insMsg.run(
        'tool-legacy',
        'tool',
        'tool',
        '',
        'trace-legacy-tool',
        now + 3,
        JSON.stringify({ callId: 'c_legacy', tool: 'bash' }),
      );
      insView.run('tool-legacy', 'tool', 4, 'trace-legacy-tool', now + 3, now + 3);

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const hydrated = hydrateTurnContext({
          store: ro,
          actorId: 'a1',
          peekedInbox: [],
          readTraceBodies: {},
        });
        assert.match(hydrated.modelMessages[0]!.content, /^<sys kind="note" id="note-1" ts="\d{2}-\d{2} \d{2}:\d{2}Z">\nFULL_NOTE_BODY_FROM_CAS\n<\/sys>$/);
        assert.equal(hydrated.modelMessages[2]!.content, 'TRUNCATED_16KB_SUMMARY');
        assert.equal(hydrated.modelMessages[3]!.content, 'LEGACY_EMPTY_SUMMARY_TOOL_TRACE');
      } finally {
        ro.close();
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('aborted resumed cumulative_session token double-counting & telemetry_conservation', () => {
  it('differences unchanged cumulative usage to 0 on aborted resumed agy turn before session_opened (no double-count, no conservation violation)', async () => {
    const tmpDir = makeTmpDir('leaf-i3599-abort-zero-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    let callIdx = 0;
    const fakeExec: AgyCliProcessExecutor = async (req) => {
      callIdx += 1;
      if (callIdx === 1) {
        req.onEvent({ type: 'session', sessionId: 'sess-abort-1', ts: Date.now() });
        req.onEvent({
          type: 'result',
          sessionId: 'sess-abort-1',
          text: 'Turn 1 completed',
          usage: {
            inputTokens: 254_601,
            outputTokens: 41_413,
            cacheReadTokens: 1_966_968,
            totalTokens: 2_262_982,
            contextTokens: 220_000,
            usageKind: 'cumulative_session',
            costCents: 35,
          },
          ts: Date.now(),
        });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 100 };
      }

      // Turn 2: resumed session aborts BEFORE `session` event arrives (capturedSessionId === null),
      // while fallback reads unchanged cumulative totals from conversation_summaries.db without contextTokens.
      assert.ok(req.args.includes('sess-abort-1'), `expected --resume sess-abort-1 in args: ${req.args.join(' ')}`);
      req.onEvent({
        type: 'result',
        text: '',
        usage: {
          inputTokens: 254_601,
          outputTokens: 41_413,
          cacheReadTokens: 1_966_968,
          totalTokens: 2_262_982,
          usageKind: 'cumulative_session',
          costCents: 35,
        },
        ts: Date.now(),
      });
      return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: 'aborted', durationMs: 5400 };
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-abort-zero',
          kind: 'root',
          name: 'AbortZero',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-abort-zero', senderId: 'user', kind: 'input', payload: { text: 'turn 1' } },
      });
      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent-abort-zero',
        sessionId: 'abort-zero-1',
        settingsPath,
        agyCliExecutor: fakeExec,
      });
      assert.equal(r1.status, 'completed');

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-abort-zero', senderId: 'user', kind: 'input', payload: { text: 'turn 2' } },
      });
      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent-abort-zero',
        sessionId: 'abort-zero-2',
        settingsPath,
        agyCliExecutor: fakeExec,
        retryMaxAttempts: 1,
      });
      assert.equal(r2.status, 'interrupted');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('agent-abort-zero').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 2);

        const abortedMsg = asst[1]!;
        assert.equal(abortedMsg.meta?.aborted, true);
        assert.equal(abortedMsg.meta?.inputTokens, 0, 'unchanged cumulative inputTokens must difference to 0');
        assert.equal(abortedMsg.meta?.outputTokens, 0, 'unchanged cumulative outputTokens must difference to 0');
        assert.equal(abortedMsg.meta?.cacheReadTokens, 0, 'unchanged cumulative cacheReadTokens must difference to 0');
        const usage = abortedMsg.meta?.usage as { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } | undefined;
        assert.equal(usage?.inputTokens, 0);
        assert.equal(usage?.outputTokens, 0);
        assert.equal(usage?.cacheReadTokens, 0);
        assert.equal(abortedMsg.costCents, 0, 'aborted zero-delta turn must not re-bill prior cost');
        assert.equal(ro.actors.get('agent-abort-zero')?.spentCents, 35);
      } finally {
        ro.close();
      }

      const report = evaluateConservationInvariants(
        kdb.raw,
        { actorId: 'agent-abort-zero', actorKind: 'root' },
        Date.now(),
      );
      const tel = report.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(tel.status, 'ok', `expected telemetry_conservation ok, got: ${tel.summary}`);
      assert.equal(tel.count, 0);
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists exact delta tokens and non-zero contextTokens on partial-progress aborted resumed agy turn', async () => {
    const tmpDir = makeTmpDir('leaf-i3599-abort-partial-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    let callIdx = 0;
    const fakeExec: AgyCliProcessExecutor = async (req) => {
      callIdx += 1;
      if (callIdx === 1) {
        req.onEvent({ type: 'session', sessionId: 'sess-abort-p1', ts: Date.now() });
        req.onEvent({
          type: 'result',
          sessionId: 'sess-abort-p1',
          text: 'Turn 1 completed',
          usage: {
            inputTokens: 100_000,
            outputTokens: 10_000,
            cacheReadTokens: 500_000,
            totalTokens: 610_000,
            contextTokens: 180_000,
            usageKind: 'cumulative_session',
            costCents: 20,
          },
          ts: Date.now(),
        });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 100 };
      }

      // Turn 2: resumed turn aborts before `session` event, after making partial progress (rawUsage > prior)
      assert.ok(req.args.includes('sess-abort-p1'), `expected --resume sess-abort-p1 in args: ${req.args.join(' ')}`);
      req.onEvent({
        type: 'result',
        text: 'partial text',
        usage: {
          inputTokens: 125_000,
          outputTokens: 12_500,
          cacheReadTokens: 620_000,
          totalTokens: 757_500,
          usageKind: 'cumulative_session',
          costCents: 26,
        },
        ts: Date.now(),
      });
      return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: 'aborted', durationMs: 4200 };
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-abort-partial',
          kind: 'root',
          name: 'AbortPartial',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-abort-partial', senderId: 'user', kind: 'input', payload: { text: 'turn 1' } },
      });
      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent-abort-partial',
        sessionId: 'abort-part-1',
        settingsPath,
        agyCliExecutor: fakeExec,
      });
      assert.equal(r1.status, 'completed');

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-abort-partial', senderId: 'user', kind: 'input', payload: { text: 'turn 2' } },
      });
      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent-abort-partial',
        sessionId: 'abort-part-2',
        settingsPath,
        agyCliExecutor: fakeExec,
        retryMaxAttempts: 1,
      });
      assert.equal(r2.status, 'interrupted');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('agent-abort-partial').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 2);

        const partialMsg = asst[1]!;
        assert.equal(partialMsg.meta?.inputTokens, 25_000, 'partial input delta must be 25,000');
        assert.equal(partialMsg.meta?.outputTokens, 2_500, 'partial output delta must be 2,500');
        assert.equal(partialMsg.meta?.cacheReadTokens, 120_000, 'partial cacheRead delta must be 120,000');
        assert.equal(partialMsg.costCents, 6, 'partial cost delta must be 6 cents');

        // When Turn 2 emits cumulative_session without per-step or explicit contextTokens,
        // do NOT fabricate contextTokens from multi-step turn deltas (leave undefined; prior session context stays 180k).
        assert.equal(partialMsg.meta?.contextTokens, undefined);
        assert.equal((partialMsg.meta?.usage as { contextTokens?: number } | undefined)?.contextTokens, undefined);
        const prior = findPriorAgySession(ro, 'agent-abort-partial', 'agy');
        assert.equal(prior?.lastInputTokens, 180_000, 'must fall back to Turn 1 last-known-accurate contextTokens');

        // 0-step user_abort cumulative-fallback turn must NOT trigger telemetry_conservation VIOLATION
        const inv = evaluateConservationInvariants(kdb.raw, { actorId: 'agent-abort-partial', actorKind: 'root' });
        const tel = inv.checks.find((c) => c.law === 'telemetry_conservation')!;
        assert.equal(tel.status, 'ok', `expected telemetry_conservation ok on 0-step user_abort, got: ${tel.summary}`);
      } finally {
        ro.close();
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces no-fabrication in computeHarnessTurnContextTokens and boundary.commit normalizeMessageMeta', async () => {
    // 1. computeHarnessTurnContextTokens returns 0 when no per-step or explicit contextTokens was reported
    const ctxFallback = computeHarnessTurnContextTokens({
      sawStepUsage: false,
      lastStepContextTokens: 0,
      usageTelemetry: {
        inputTokens: 42_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 0,
        inputTokensIncludesCache: false,
      },
      isDelegate: false,
      resumeSessionId: 'sess-eq-prior',
      priorCumulativeInputTokens: 50_000,
      deltaAlreadyApplied: false,
    });
    assert.equal(ctxFallback, 0);

    // 2. boundary.commit normalizeMessageMeta does NOT fabricate contextTokens from cumulative inputTokens,
    //    while preserving positive explicit contextTokens
    const tmpDir = makeTmpDir('leaf-i3599-norm-');
    const dbPath = path.join(tmpDir, 'state.db');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);
    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-norm',
          kind: 'root',
          name: 'Norm',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
        },
      });
      await kClient.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent-norm',
          messages: [
            {
              id: 'msg:norm:1',
              role: 'assistant',
              kind: 'assistant',
              summary: 'missing contextTokens',
              meta: { usage: { inputTokens: 1_234, outputTokens: 56, contextTokens: 0 } },
            },
            {
              id: 'msg:norm:2',
              role: 'assistant',
              kind: 'assistant',
              summary: 'top-level inputTokens only',
              meta: { inputTokens: 2_345, outputTokens: 78 },
            },
            {
              id: 'msg:norm:3',
              role: 'assistant',
              kind: 'assistant',
              summary: 'explicit contextTokens preserved',
              meta: { usage: { inputTokens: 60_000, outputTokens: 200, contextTokens: 12_000 } },
            },
          ],
        },
      });

      const rows = kdb.raw
        .prepare(`SELECT id, meta FROM messages_meta WHERE actor_id = 'agent-norm' ORDER BY id ASC`)
        .all() as Array<{ id: string; meta: string }>;
      assert.equal(rows.length, 3);
      const m1 = JSON.parse(rows[0]!.meta) as { contextTokens?: number; usage?: { contextTokens?: number } };
      assert.equal(m1.contextTokens, undefined);
      assert.equal(m1.usage?.contextTokens, undefined);

      const m2 = JSON.parse(rows[1]!.meta) as { contextTokens?: number; usage?: { contextTokens?: number } };
      assert.equal(m2.contextTokens, undefined);
      assert.equal(m2.usage?.contextTokens, undefined);

      const m3 = JSON.parse(rows[2]!.meta) as { contextTokens?: number; usage?: { contextTokens?: number } };
      assert.equal(m3.contextTokens, 12_000);
      assert.equal(m3.usage?.contextTokens, 12_000);
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reconciles resumed delegate:agy aborted turn with capturedSessionId=null (both unchanged cumulative=0 delta and partial progress>prior)', async () => {
    const tmpDir = makeTmpDir('leaf-i3599-del-abort-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    let callIdx = 0;
    const delegateExecutor = {
      async runDelegate(req: { externalSessionId?: string | null; signal?: AbortSignal }) {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            exitCode: 0,
            text: 'turn 1 ok',
            conversationId: 'del-sess-1',
            usage: {
              inputTokens: 254_601,
              outputTokens: 41_413,
              cacheReadTokens: 1_966_968,
              totalTokens: 2_262_982,
              contextTokens: 220_000,
              usageKind: 'cumulative_session' as const,
              costCents: 35,
            },
            events: [],
            durationMs: 120,
          };
        }
        // Trigger a real non-retryable kernel interrupt (user_input_interrupt) so retryableFailure=false,
        // persistedSessionId=null, and capturedSessionId=null — exact production double-count trigger!
        const waitForAbort = new Promise<void>((resolve) => {
          if (req.signal?.aborted) { resolve(); return; }
          const t = setTimeout(resolve, 2000);
          t.unref?.();
          req.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
        });
        await kClient.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'worker-del-abort',
            senderId: 'user',
            kind: 'user_message',
            readUrgency: 'interrupt',
            payload: { text: 'interrupt now', reason: 'user_input_interrupt' },
          },
        });
        await waitForAbort;
        assert.equal(req.externalSessionId, 'del-sess-1');
        if (callIdx === 2) {
          // Aborted resumed turn BEFORE session_opened: conversationId=undefined (capturedSessionId=null),
          // rawUsage returns unchanged cumulative session totals from conversation_summaries.db.
          return {
            exitCode: null,
            aborted: true,
            text: '',
            stderr: 'aborted before session_opened',
            usage: {
              inputTokens: 254_601,
              outputTokens: 41_413,
              cacheReadTokens: 1_966_968,
              totalTokens: 2_262_982,
              usageKind: 'cumulative_session' as const,
              costCents: 35,
            },
            events: [],
            durationMs: 5400,
          };
        }
        // Turn 3: Aborted resumed turn BEFORE session_opened with partial progress (rawUsage > prior)
        return {
          exitCode: null,
          aborted: true,
          text: 'partial',
          stderr: 'aborted after partial progress',
          usage: {
            inputTokens: 274_601,
            outputTokens: 43_413,
            cacheReadTokens: 2_066_968,
            totalTokens: 2_384_982,
            usageKind: 'cumulative_session' as const,
            costCents: 40,
          },
          events: [],
          durationMs: 6100,
        };
      },
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-del-abort',
          kind: 'worker',
          name: 'DelAbort',
          status: 'idle',
          model: 'delegate:agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      for (let i = 1; i <= 3; i += 1) {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'worker-del-abort', senderId: 'root', kind: 'task', payload: { text: `task ${i}` } },
        });
        const res = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'worker-del-abort',
          sessionId: `del-abort-${i}`,
          delegateExecutor,
          retryMaxAttempts: 1,
        });
        assert.equal(res.status, i === 1 ? 'completed' : 'interrupted');
      }

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('worker-del-abort').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 3);

        // Turn 2: non-terminal user_input_interrupt preserves externalSessionId (B4) and differences unchanged cumulative to 0!
        const m2 = asst[1]!;
        assert.equal(m2.meta?.externalSessionId, 'del-sess-1', 'non-terminal interrupted resumed turn must preserve externalSessionId');
        assert.equal(m2.meta?.inputTokens, 0);
        assert.equal(m2.meta?.outputTokens, 0);
        assert.equal(m2.meta?.cacheReadTokens, 0);
        assert.equal(m2.costCents, 0);

        // Turn 3: partial progress (rawUsage > prior) -> exact delta (20k in, 2k out, 100k cacheRead, 5c cost)
        // Without per-step or explicit contextTokens, do NOT fabricate contextTokens from turn deltas!
        const m3 = asst[2]!;
        assert.equal(m3.meta?.externalSessionId, 'del-sess-1');
        assert.equal(m3.meta?.inputTokens, 20_000);
        assert.equal(m3.meta?.outputTokens, 2_000);
        assert.equal(m3.meta?.cacheReadTokens, 100_000);
        assert.equal(m3.costCents, 5);
        assert.equal(m3.meta?.contextTokens, undefined);
        assert.equal((m3.meta?.usage as { contextTokens?: number } | undefined)?.contextTokens, undefined);
      } finally {
        ro.close();
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B4: preserves session continuity and exact partial-progress delta across 3 turns with runtimeId=rt-1 on non-retryable user_input_interrupt abort', async () => {
    const tmpDir = makeTmpDir('leaf-i3599-b4-3turn-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const seedDir = path.join(tmpDir, 'seed-rt1');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(seedDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    const seenResumeIds: Array<string | null | undefined> = [];
    let callIdx = 0;
    const delegateExecutor = {
      async runDelegate(req: { externalSessionId?: string | null; runtimeId?: string; signal?: AbortSignal }) {
        callIdx += 1;
        seenResumeIds.push(req.externalSessionId);
        assert.equal(req.runtimeId, 'rt-1');
        if (callIdx === 1) {
          return {
            exitCode: 0,
            text: 'turn 1 done',
            conversationId: 'S1',
            usage: {
              inputTokens: 250_000,
              outputTokens: 40_000,
              cacheReadTokens: 1_000_000,
              totalTokens: 1_290_000,
              contextTokens: 200_000,
              usageKind: 'cumulative_session' as const,
              costCents: 25,
            },
            events: [],
            durationMs: 100,
          };
        }
        if (callIdx === 2) {
          // Turn 2: resumed S1, non-retryable user_input_interrupt abort with capturedSessionId=null & partial progress 250k -> 255k
          const waitForAbort = new Promise<void>((resolve) => {
            if (req.signal?.aborted) { resolve(); return; }
            const t = setTimeout(resolve, 2000);
            t.unref?.();
            req.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
          });
          await kClient.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'worker-b4',
              senderId: 'user',
              kind: 'user_message',
              readUrgency: 'interrupt',
              payload: { text: 'stop now', reason: 'user_input_interrupt' },
            },
          });
          await waitForAbort;
          return {
            exitCode: null,
            aborted: true,
            text: 'partial',
            stderr: 'user_input_interrupt',
            usage: {
              inputTokens: 255_000,
              outputTokens: 41_000,
              cacheReadTokens: 1_020_000,
              totalTokens: 1_316_000,
              usageKind: 'cumulative_session' as const,
              costCents: 26,
            },
            events: [],
            durationMs: 2500,
          };
        }
        // Turn 3: resumes S1 after Turn 2 abort and completes at cumulative 260k/42k
        return {
          exitCode: 0,
          text: 'turn 3 done',
          conversationId: 'S1',
          usage: {
            inputTokens: 260_000,
            outputTokens: 42_000,
            cacheReadTokens: 1_040_000,
            totalTokens: 1_342_000,
            contextTokens: 210_000,
            usageKind: 'cumulative_session' as const,
            costCents: 27,
          },
          events: [],
          durationMs: 150,
        };
      },
    };

    const runEnv = {
      ...process.env,
      LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'rt-1', seedHomeDir: seedDir }]),
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-b4',
          kind: 'worker',
          name: 'WorkerB4',
          status: 'idle',
          model: 'delegate:agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      for (let i = 1; i <= 3; i += 1) {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'worker-b4', senderId: 'root', kind: 'task', payload: { text: `step ${i}` } },
        });
        const res = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'worker-b4',
          sessionId: `b4-turn-${i}`,
          delegateExecutor,
          env: runEnv,
          retryMaxAttempts: 1,
          compactAtTokens: 400_000,
        });
        assert.equal(res.status, i === 2 ? 'interrupted' : 'completed');
      }

      // Turn 3 MUST resume S1 (not reset to null!)
      assert.deepEqual(seenResumeIds, [null, 'S1', 'S1']);

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('worker-b4').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 3);

        // Turn 1: 250k
        assert.equal(asst[0]?.meta?.inputTokens, 250_000);
        assert.equal(asst[0]?.meta?.runtimeId, 'rt-1');

        // Turn 2 (aborted partial progress): 5k delta, preserves externalSessionId=S1 & sessionCumulativeUsage=255k
        assert.equal(asst[1]?.meta?.inputTokens, 5_000);
        assert.equal(asst[1]?.meta?.outputTokens, 1_000);
        assert.equal(asst[1]?.meta?.externalSessionId, 'S1');
        assert.equal(asst[1]?.meta?.runtimeId, 'rt-1');
        assert.equal((asst[1]?.meta?.sessionCumulativeUsage as { inputTokens?: number } | undefined)?.inputTokens, 255_000);
        assert.equal(asst[1]?.meta?.contextTokens, undefined, 'I3692: must not fabricate contextTokens from turn delta when unreported');

        // Turn 3: exact 5k delta (260k - 255k), NOT 10k or 260k!
        assert.equal(asst[2]?.meta?.inputTokens, 5_000, 'Turn 3 must diff against Turn 2 watermark (255k), not Turn 1 (250k)');
        assert.equal(asst[2]?.meta?.outputTokens, 1_000);
        assert.equal(asst[2]?.costCents, 1);
        assert.equal(ro.actors.get('worker-b4')?.spentCents, 27);

        // Defense-in-depth check on harness-session-continuity: even if a legacy aborted row lacks sid on same runtimeId,
        // findPriorAgySession & findPriorDelegateSession still recover S1!
        kdb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
             VALUES ('msg-legacy-aborted-nosid', 'worker-b4', 't-legacy-ab', 'assistant', 'delegate', 'aborted', 1, 0, ?, ?)`,
          )
          .run(Date.now() + 1000, JSON.stringify({ runtimeId: 'rt-1', aborted: true, continuationKey: 'agy' }));
        const priorDel = findPriorDelegateSession(ro, 'worker-b4', 'agy');
        assert.equal(priorDel?.sessionId, 'S1', 'aborted row without sid must not clobber S1 on same runtimeId');
        const priorAgy = findPriorAgySession(ro, 'worker-b4', 'agy');
        assert.equal(priorAgy?.sessionId, 'S1', 'aborted row without sid must not clobber S1 in findPriorAgySession');
      } finally {
        ro.close();
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Runner accounting physics, cross-runner compact isolation, dark-compute billing & safety', () => {
  it('1a. Warm multi-turn agy-cli produces exact linear deltas (1.0x, zero 6.35x inflation), 0-step abort yields 0/undefined ctx, and dark-compute estimates non-zero int cents', async () => {
    const tmpDir = makeTmpDir('leaf-i3692-warm-linear-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 400_000 }), 'utf8');

    const spawner = makeAgySpawner([
      // Turn 1: +10k in, +100k cr, +200 out (ctx=110k), NO cost_usd (dark compute!)
      [
        { event: 'init', session_id: 'agy-s-linear' },
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'T1', usage: { input_tokens: 10_000, cache_read_tokens: 100_000, output_tokens: 200 } } },
        { event: 'result', result: { conversation_id: 'agy-s-linear', response: 'T1', usage: { input_tokens: 10_000, cache_read_tokens: 100_000, output_tokens: 200 } } },
      ],
      // Turn 2 (warm): +20k in, +200k cr, +300 out (ctx=220k), cum=(30k, 300k, 500)
      [
        { event: 'init', session_id: 'agy-s-linear', resumed: true },
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'T2', usage: { input_tokens: 20_000, cache_read_tokens: 200_000, output_tokens: 300 } } },
        { event: 'result', result: { conversation_id: 'agy-s-linear', response: 'T2', usage: { input_tokens: 30_000, cache_read_tokens: 300_000, output_tokens: 500 } } },
      ],
      // Turn 3 (warm): +15k in, +150k cr, +250 out (ctx=165k), cum=(45k, 450k, 750)
      [
        { event: 'init', session_id: 'agy-s-linear', resumed: true },
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'T3', usage: { input_tokens: 15_000, cache_read_tokens: 150_000, output_tokens: 250 } } },
        { event: 'result', result: { conversation_id: 'agy-s-linear', response: 'T3', usage: { input_tokens: 45_000, cache_read_tokens: 450_000, output_tokens: 750 } } },
      ],
      // Turn 4 (warm 0-step user_abort): echoes cum=(45k, 450k, 750), NO step_update
      [
        { event: 'init', session_id: 'agy-s-linear', resumed: true },
        { event: 'result', result: { conversation_id: 'agy-s-linear', cancelled: true, usage: { input_tokens: 45_000, cache_read_tokens: 450_000, output_tokens: 750 } } },
      ],
      // Turn 5 (warm): +5k in, +50k cr, +100 out (ctx=55k), cum=(50k, 500k, 850)
      [
        { event: 'init', session_id: 'agy-s-linear', resumed: true },
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'T5', usage: { input_tokens: 5_000, cache_read_tokens: 50_000, output_tokens: 100 } } },
        { event: 'result', result: { conversation_id: 'agy-s-linear', response: 'T5', usage: { input_tokens: 50_000, cache_read_tokens: 500_000, output_tokens: 850 } } },
      ],
    ]);

    const registry = new HarnessDriverRegistry();
    registry.register(new AgyStreamJsonDriver({ id: 'agy', bin: 'agy', spawner }));
    const workerLifecycle = new PersistentWorkerLifecycleManager();

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-linear',
          kind: 'root',
          name: 'Linear',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 100_000,
        },
      });

      const runOne = async (sid: string, text: string) => {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent-linear', senderId: 'user', kind: 'input', payload: { text } },
        });
        return runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent-linear',
          sessionId: sid,
          settingsPath,
          harnessRegistry: registry,
          workerLifecycle,
          retryMaxAttempts: 1,
          env: { ...process.env, LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1' },
        });
      };

      assert.equal((await runOne('wl-1', 't1')).status, 'completed');
      assert.equal((await runOne('wl-2', 't2')).status, 'completed');
      assert.equal((await runOne('wl-3', 't3')).status, 'completed');
      assert.equal((await runOne('wl-4', 't4')).status, 'interrupted');
      assert.equal((await runOne('wl-5', 't5')).status, 'completed');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('agent-linear').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 5);

        // Exact physical per-turn input deltas (sum === 50_000, zero O(N^2) inflation!)
        assert.deepEqual(
          asst.map((m) => m.meta?.inputTokens),
          [10_000, 20_000, 15_000, 0, 5_000],
        );
        assert.deepEqual(
          asst.map((m) => m.meta?.cacheReadTokens),
          [100_000, 200_000, 150_000, 0, 50_000],
        );
        assert.deepEqual(
          asst.map((m) => m.meta?.outputTokens),
          [200, 300, 250, 0, 100],
        );
        // Point-in-time contextTokens: Turn 4 (0-step abort) MUST be undefined!
        assert.deepEqual(
          asst.map((m) => m.meta?.contextTokens),
          [110_000, 220_000, 165_000, undefined, 55_000],
        );

        // Subscription CLI (agy-cli with no explicit cost_cents) MUST NOT pollute billed
        // `cost_cents` / `actors.spent_cents` with virtual dollar estimates; instead it records
        // `billingMode: 'subscription_estimated'` and positive `subscriptionEstimatedCents` in meta,
        // while 0-step aborted turn records 0 cents and no subscription estimate.
        const costs = asst.map((m) => m.costCents);
        assert.deepEqual(costs, [0, 0, 0, 0, 0]);
        assert.equal(ro.actors.get('agent-linear')?.spentCents, 0);
        for (const idx of [0, 1, 2, 4]) {
          assert.equal(asst[idx]?.meta?.billingMode, 'subscription_estimated');
          const est = asst[idx]?.meta?.subscriptionEstimatedCents;
          assert.ok(typeof est === 'number' && Number.isSafeInteger(est) && est > 0, `turn ${idx} must record positive subscriptionEstimatedCents, got ${String(est)}`);
        }
        assert.equal(asst[3]?.meta?.billingMode, undefined, '0-step aborted turn must not fabricate subscription billingMode');
        assert.equal(asst[3]?.meta?.subscriptionEstimatedCents, undefined, '0-step aborted turn must not fabricate subscriptionEstimatedCents');
      } finally {
        ro.close();
      }
    } finally {
      await workerLifecycle.shutdown();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('1b. Hardens NaN, Infinity, negative, and float token values across usage-accounting, turn-telemetry, provider-adapter & estimateCostCents', () => {
    // usage-accounting: rawUsage.thinkingTokens = NaN MUST NOT produce NaN thinkingTokens or NaN totalTokens
    const recNaN = reconcileCumulativeSessionUsage(
      {
        inputTokens: 1500.7,
        outputTokens: 200.9,
        thinkingTokens: Number.NaN,
        cacheReadTokens: Number.POSITIVE_INFINITY,
        cacheWriteTokens: -10,
        contextTokens: 1500.6,
        usageKind: 'cumulative_session',
      },
      {
        inputTokens: 1000,
        outputTokens: 100,
        thinkingTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 1150,
      },
      true,
    );
    assert.equal(recNaN.persistedUsage.inputTokens, 500);
    assert.equal(recNaN.persistedUsage.outputTokens, 100);
    assert.equal(recNaN.persistedUsage.thinkingTokens, undefined);
    assert.equal(Number.isSafeInteger(recNaN.persistedUsage.totalTokens), true);
    assert.equal(Number.isSafeInteger(recNaN.persistedUsage.contextTokens), true);

    // Non-cumulative float/NaN/Infinity sanitization
    const nonCum = reconcileCumulativeSessionUsage(
      {
        inputTokens: Number.NaN,
        outputTokens: Number.POSITIVE_INFINITY,
        thinkingTokens: -5,
        cacheReadTokens: 12.9,
        contextTokens: Number.NaN,
        costCents: Number.NaN,
      },
      null,
      false,
    );
    assert.equal(nonCum.persistedUsage.inputTokens, 0);
    assert.equal(nonCum.persistedUsage.outputTokens, 0);
    assert.equal(nonCum.persistedUsage.thinkingTokens, undefined);
    assert.equal(nonCum.persistedUsage.cacheReadTokens, 12);
    assert.equal(nonCum.persistedUsage.contextTokens, undefined);
    assert.equal(nonCum.persistedUsage.costCents, 0);

    // turn-telemetry: delegate tokenCount & contextTokens always finite non-negative safe integers
    const payload = buildHarnessTurnAssistantPayload({
      isDelegate: true,
      rawCli: 'agy',
      engine: 'delegate:agy',
      effectiveNativeRuntimeMode: 'agy-cli',
      targetContinuationKey: 'agy',
      turnId: 't-nan',
      exitCode: 0,
      effectiveDurationMs: 100,
      turnIssueId: null,
      effectiveTimedOut: false,
      effectiveInterrupted: false,
      replyText: 'ok',
      stderr: '',
      streamEventsCount: 1,
      toolCallDuringHandshake: false,
      isQuotaOrRateLimit: false,
      persistedSteps: [],
      compactedInTurn: false,
      postTurnCompactId: 'genesis',
      persistedSessionId: null,
      isFailedExit: false,
      accountFatal: null,
      endedByCtxPost: false,
      usage: { inputTokens: Number.NaN, outputTokens: 12.7, cacheReadTokens: Number.POSITIVE_INFINITY, contextTokens: 99.8 },
      sawStepUsage: false,
      lastStepContextTokens: Number.NaN,
      resumeSessionId: null,
      deltaAlreadyApplied: false,
      timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() - 100 }),
      promptTruncations: [],
    });
    assert.equal(payload.tokenCount, 12);
    assert.equal(Number.isSafeInteger(payload.tokenCount), true);
    assert.equal(payload.meta.contextTokens, undefined, '0-prompt-token non-step turn must strip contextTokens');
    assert.equal(payload.meta.inputTokens, 0);

    // Positive fractional input + contextTokens must floor cleanly to safe integers
    const payloadPos = buildHarnessTurnAssistantPayload({
      isDelegate: true,
      rawCli: 'agy',
      engine: 'delegate:agy',
      effectiveNativeRuntimeMode: 'agy-cli',
      targetContinuationKey: 'agy',
      turnId: 't-float',
      exitCode: 0,
      effectiveDurationMs: 100,
      turnIssueId: null,
      effectiveTimedOut: false,
      effectiveInterrupted: false,
      replyText: 'ok',
      stderr: '',
      streamEventsCount: 1,
      toolCallDuringHandshake: false,
      isQuotaOrRateLimit: false,
      persistedSteps: [],
      compactedInTurn: false,
      postTurnCompactId: 'genesis',
      persistedSessionId: null,
      isFailedExit: false,
      accountFatal: null,
      endedByCtxPost: false,
      usage: { inputTokens: 50.8, outputTokens: 12.7, cacheReadTokens: 49.4, contextTokens: 99.8 },
      sawStepUsage: true,
      lastStepContextTokens: 99.8,
      resumeSessionId: null,
      deltaAlreadyApplied: false,
      timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() - 100 }),
      promptTruncations: [],
    });
    assert.equal(payloadPos.tokenCount, 12);
    assert.equal(payloadPos.meta.inputTokens, 50);
    assert.equal(payloadPos.meta.contextTokens, 99);

    // provider-adapter & estimateCostCents: NaN/Infinity/float msg.usage never produces NaN
    const resp = buildPiStreamResponse({
      kind: 'gemini',
      reqModel: 'gemini-4-neon',
      req: { model: 'gemini-4-neon', system: 's', messages: [], tools: [] },
      msg: {
        content: [{ type: 'text', text: 'hi' }],
        usage: { input: Number.NaN, output: 15.9, cacheRead: Number.POSITIVE_INFINITY, cacheWrite: -3 },
        stopReason: 'stop',
      },
      env: {},
      requestDispatchedAtMs: 100,
      firstEventAtMs: 120,
    });
    assert.equal(resp.usage.inputTokens, 0);
    assert.equal(resp.usage.outputTokens, 15);
    assert.equal(Number.isSafeInteger(resp.usage.costCents), true);
    assert.equal(estimateCostCents('gemini', 'gemini-4-neon', Number.NaN, Number.POSITIVE_INFINITY), 0);
  });

  it('2. Cross-runner-process compact prevents resurrecting pre-compact zombie CLI session 419f8039', async () => {
    const tmpDir = makeTmpDir('leaf-i3692-cross-runner-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 400_000 }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    // Model separate runner processes with independent lifecycle managers and driver registries.
    const runner1Args: Array<readonly string[]> = [];
    const runner2Args: Array<readonly string[]> = [];
    const lifecycleRunner1 = new PersistentWorkerLifecycleManager();
    const lifecycleRunner2 = new PersistentWorkerLifecycleManager();
    const wl = new PersistentWorkerLifecycleManager();

    const spawnerRunner1 = makeAgySpawner(
      [
        // Turn 1 on runner-1: creates pre-compact session 419f8039
        [
          { event: 'init', session_id: '419f8039' },
          { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Turn 1 on runner-1', usage: { input_tokens: 1_000, output_tokens: 50 } } },
          { event: 'result', result: { conversation_id: '419f8039', response: 'Turn 1 on runner-1', usage: { input_tokens: 1_000, output_tokens: 50 } } },
        ],
        // Turn 3 back on runner-1 AFTER runner-2 compacted: MUST spawn fresh session (NO --resume 419f8039!)
        [
          { event: 'init', session_id: 'post-compact-fresh-002' },
          { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Turn 3 fresh on runner-1', usage: { input_tokens: 800, output_tokens: 40 } } },
          { event: 'result', result: { conversation_id: 'post-compact-fresh-002', response: 'Turn 3 fresh on runner-1', usage: { input_tokens: 800, output_tokens: 40 } } },
        ],
      ],
      (args) => runner1Args.push([...args]),
    );

    let compactError: unknown;
    const spawnerRunner2: ProcessSpawner = {
      kind: 'local',
      async spawn(req): Promise<SpawnedProcessHandle> {
        runner2Args.push([...req.args]);
        const f = makeFakeChild(52_001);
        f.stdin.once('data', async () => {
          // Persistent children omit startup lease fields. Let the ctx proxy stamp the live lease.
          let exitCode = 0;
          try {
            const proxySock = req.env?.LEAF_CTX_PROXY_SOCK;
            assert.ok(proxySock, 'runner-2 must provide a ctx proxy');
            const proxy = new KernelClient(proxySock);
            try {
              await proxy.connect();
              await proxy.request({
                op: 'compact.commit',
                compact: {
                  actorId: 'agent-419f',
                  notes: [{ content: 'Post-compact handoff from runner-2' }],
                },
              });
            } finally {
              await proxy.close();
            }
            f.stdout.write(`${JSON.stringify({ event: 'init', session_id: '419f8039', resumed: true })}\n`);
            f.stdout.write(`${JSON.stringify({ event: 'result', result: { conversation_id: '419f8039', response: 'Compacted on runner-2', usage: { input_tokens: 1_500, output_tokens: 80 } } })}\n`);
          } catch (err) {
            compactError = err;
            exitCode = 1;
          } finally {
            f.stdout.end();
            f.stderr.end();
            f.ee.emit('exit', exitCode, null);
            f.ee.emit('close', exitCode, null);
          }
        });
        return { child: f.child, pid: 52_001, effectiveCwd: req.cwd, async killTree() {}, async cleanup() {} };
      },
    };

    const reg1 = new HarnessDriverRegistry();
    reg1.register(new AgyStreamJsonDriver({ id: 'agy', bin: 'agy', spawner: spawnerRunner1 }));
    const reg2 = new HarnessDriverRegistry();
    reg2.register(new AgyStreamJsonDriver({ id: 'agy', bin: 'agy', spawner: spawnerRunner2 }));

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-419f',
          kind: 'root',
          name: 'Agent419f',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 100_000,
        },
      });

      // Turn 1 runs on runner-1 -> retains warm handle for 419f8039 in runner-1's memory!
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-419f', senderId: 'user', kind: 'input', payload: { text: 'turn 1' } },
      });
      assert.equal(
        (await runTurnLoop({
          dbPath, tracesDir, socketPath: sockPath, actorId: 'agent-419f', sessionId: 'cr-1',
          settingsPath, harnessRegistry: reg1, workerLifecycle: lifecycleRunner1,
          env: { ...process.env, LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1' },
        })).status,
        'completed',
      );
      assert.equal(lifecycleRunner1.get('agent-419f')?.sessionId, '419f8039');

      // Turn 2 runs on runner-2 -> resumes 419f8039 and runs ctx compact mid-turn!
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-419f', senderId: 'user', kind: 'input', payload: { text: 'turn 2 compact' } },
      });
      const turn2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'agent-419f', sessionId: 'cr-2',
        settingsPath, harnessRegistry: reg2, workerLifecycle: lifecycleRunner2,
        env: { ...process.env, LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1' },
      });
      if (compactError) throw compactError;
      assert.equal(turn2.status, 'completed');
      assert.ok(runner2Args[0]!.includes('419f8039'), 'runner-2 legitimately resumed pre-compact 419f8039 on Turn 2');

      // Runner-1 STILL has stale 419f8039 in its own process memory; now Turn 3 lands on runner-1!
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-419f', senderId: 'user', kind: 'input', payload: { text: 'turn 3 post-compact' } },
      });
      assert.equal(
        (await runTurnLoop({
          dbPath, tracesDir, socketPath: sockPath, actorId: 'agent-419f', sessionId: 'cr-3',
          settingsPath, harnessRegistry: reg1, workerLifecycle: lifecycleRunner1,
          env: { ...process.env, LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1' },
        })).status,
        'completed',
      );

      assert.equal(runner1Args.length, 2);
      assert.equal(
        runner1Args[1]!.includes('--resume'),
        false,
        `Turn 3 on runner-1 MUST NOT pass --resume 419f8039 after runner-2 compact! args=${runner1Args[1]!.join(' ')}`,
      );

      // Verify persisted generation metadata & unit guards
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('agent-419f').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 3);
        assert.equal(asst[0]!.meta?.sessionCompactBoundary, 'genesis');
        assert.equal(asst[0]!.meta?.sessionCompactSeq, 0);
        assert.equal(asst[1]!.meta?.compactedInTurn, true);
        assert.equal(asst[2]!.meta?.agySessionId, 'post-compact-fresh-002');
        assert.equal(asst[2]!.meta?.sessionCompactSeq, 1);
        assert.notEqual(asst[2]!.meta?.sessionCompactBoundary, 'genesis');

        const prior = findPriorAgySession(ro, 'agent-419f', 'agy');
        assert.equal(prior?.sessionId, 'post-compact-fresh-002');
        assert.equal(prior?.compactSeq, 1);
      } finally {
        ro.close();
      }

      // Also verify findPriorAgySession & findPriorDelegateSession stop at compactedInTurn even if pre-compact row sits below it
      const syntheticStore = {
        messages: {
          listByActor: () => [
            { id: 'm-old', role: 'assistant', kind: 'assistant', createdAt: 1000, meta: { agySessionId: '419f8039', externalSessionId: '419f8039', runtimeId: 'rt-1', continuationKey: 'agy', sessionCompactSeq: 0 } },
            { id: 'm-cmp-turn', role: 'assistant', kind: 'assistant', createdAt: 2000, meta: { compactedInTurn: true, compactBoundaryId: 'cmp-1', runtimeId: 'rt-1' } },
          ],
        },
      } as unknown as ReadOnlyLocalStore;
      assert.equal(findPriorAgySession(syntheticStore, 'a', 'agy')?.sessionId, null);
      assert.equal(findPriorDelegateSession(syntheticStore, 'a', 'agy')?.sessionId, null);

      // Hibernated lifecycle entry from compactSeq=0 MUST NOT return stale 419f8039 when compactSeq=1
      wl.beginTurn('a-hib', { turnId: 't1', driverId: 'agy', continuationKey: 'agy', worktreeRoot: tmpDir, compactBoundary: 'genesis', compactSeq: 0 });
      await wl.onTurnEnd('a-hib', { turnId: 't1', sessionId: '419f8039', processExited: true });
      const b2 = wl.beginTurn('a-hib', { turnId: 't2', driverId: 'agy', continuationKey: 'agy', worktreeRoot: tmpDir, compactBoundary: 'cmp-1', compactSeq: 1 });
      assert.equal(b2.resumeSessionId, null, 'hibernated entry from compactSeq=0 must clear sessionId when compactSeq=1');
    } finally {
      await Promise.all([lifecycleRunner1.shutdown(), lifecycleRunner2.shutdown(), wl.shutdown()]);
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. Warm-session TOCTOU fix: spontaneous turn finishing before dispatch never swallows our turn_ended (zero 30m hang)', async () => {
    const tmpDir = makeTmpDir('leaf-i3692-toctou-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 400_000 }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    // Custom persistent driver that emits a spontaneous turn between Turn 1 and Turn 2,
    // and finishes that spontaneous turn right before Turn 2 dispatches (and omits explicit inputId on turn_started!)
    let seq = 0;
    const observers = new Set<(rec: RawRecord) => void>();
    const retained: RawRecord[] = [];
    const emit = (rec: RawRecord) => {
      retained.push(rec);
      for (const obs of [...observers]) obs(rec);
    };
    let turnNum = 0;
    const caps: HarnessCapabilities = {
      transport: 'in-process',
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'cancel_resend',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      supportsPersistentSession: true,
      attribution: 'none',
      queue: { durable: false },
      refusedOptions: {},
    };
    const fakeSpi: HarnessSessionSpi = {
      driverId: 'toctou-driver',
      rootSessionId: 'toctou-root',
      externalSessionId: 'toctou-ext-1',
      capabilities: caps,
      subscribeRaw(obs) {
        observers.add(obs);
        return () => { observers.delete(obs); };
      },
      records: () => retained,
      setInteractionHandler() {},
      async prompt(input) {
        turnNum += 1;
        setImmediate(() => {
          // Turn 2 intentionally omits inputId on turn_started (anonymous turn_started)
          const startEv: RuntimeEventBody =
            turnNum === 1 ? { type: 'turn_started', inputId: input.inputId } : { type: 'turn_started' };
          emit({ kind: 'frame', sessionId: 'toctou-root', agentPath: [], seq: ++seq, receivedAt: Date.now(), frameType: 'fake/start', native: {}, events: [startEv] });
          emit({ kind: 'frame', sessionId: 'toctou-root', agentPath: [], seq: ++seq, receivedAt: Date.now(), frameType: 'fake/delta', native: {}, events: [{ type: 'text_delta', text: `reply-${turnNum}` }] });
          emit({ kind: 'frame', sessionId: 'toctou-root', agentPath: [], seq: ++seq, receivedAt: Date.now(), frameType: 'fake/end', native: {}, events: [{ type: 'turn_ended', outcome: 'completed', finalText: `reply-${turnNum}` }] });
        });
        return { ok: true, requestId: input.inputId };
      },
      async queue(input) {
        return this.prompt(input);
      },
      async abort() { return { ok: true, requestId: 'abort' }; },
      async dispose() { observers.clear(); },
    };
    const driver: HarnessDriver = {
      id: 'toctou-driver',
      transport: 'in-process',
      continuationKey: 'agy',
      probe: async (): Promise<DriverInstallation> => ({ driverId: 'toctou-driver', transport: 'in-process', available: true }),
      capabilities: () => caps,
      matchesModel: () => true,
      normalizeModel: (m) => m,
      open: async () => fakeSpi,
    };
    const registry = new HarnessDriverRegistry();
    registry.register(driver, { aliases: ['agy'] });
    const workerLifecycle = new PersistentWorkerLifecycleManager();

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-toctou',
          kind: 'root',
          name: 'Toctou',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      // Turn 1: establishes warm handle (emitsTurnStarted = true)
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-toctou', senderId: 'user', kind: 'input', payload: { text: 'turn 1' } },
      });
      assert.equal(
        (await runTurnLoop({
          dbPath, tracesDir, socketPath: sockPath, actorId: 'agent-toctou', sessionId: 'toc-1',
          settingsPath, harnessRegistry: registry, workerLifecycle,
          env: { ...process.env, LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1' },
        })).status,
        'completed',
      );

      // Simulate spontaneous turn starting between turns and finishing right as Turn 2 subscribes
      emit({ kind: 'frame', sessionId: 'toctou-root', agentPath: [], seq: ++seq, receivedAt: Date.now(), frameType: 'fake/spont', native: {}, events: [{ type: 'turn_started', inputId: 'spont-1', spontaneous: true }] });
      setTimeout(() => {
        emit({ kind: 'frame', sessionId: 'toctou-root', agentPath: [], seq: ++seq, receivedAt: Date.now(), frameType: 'fake/spont-end', native: {}, events: [{ type: 'turn_ended', outcome: 'completed' }] });
      }, 15);

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-toctou', senderId: 'user', kind: 'input', payload: { text: 'turn 2' } },
      });
      const started = Date.now();
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'agent-toctou', sessionId: 'toc-2',
        settingsPath, harnessRegistry: registry, workerLifecycle,
        timeoutMs: 2_000,
        env: { ...process.env, LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1' },
      });
      const elapsed = Date.now() - started;
      assert.equal(r2.status, 'completed', `Turn 2 must complete instead of hanging (got ${r2.status}: ${r2.reason})`);
      assert.ok(elapsed < 1_500, `Turn 2 must settle promptly, took ${elapsed}ms`);
    } finally {
      await workerLifecycle.shutdown();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. runDirectHarnessDelegateAttempt forwards effort to drv.open() instead of silently dropping it', async () => {
    const tmpDir = makeTmpDir('leaf-i3692-effort-');
    const capturedOpenOpts: HarnessOpenOptions[] = [];
    const caps: HarnessCapabilities = {
      transport: 'in-process',
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'cancel_resend',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      attribution: 'none',
      queue: { durable: false },
      refusedOptions: {},
    };
    const fakeDriver: HarnessDriver = {
      id: 'fake-del',
      transport: 'in-process',
      continuationKey: 'agy',
      probe: async (): Promise<DriverInstallation> => ({ driverId: 'fake-del', transport: 'in-process', available: true }),
      capabilities: () => caps,
      matchesModel: () => true,
      normalizeModel: (m) => m,
      async open(openOpts): Promise<HarnessSessionSpi> {
        capturedOpenOpts.push(openOpts);
        const obsSet = new Set<(r: RawRecord) => void>();
        let seq = 0;
        return {
          driverId: 'fake-del',
          externalSessionId: 'del-ext-1',
          capabilities: caps,
          subscribeRaw: (o) => { obsSet.add(o); return () => obsSet.delete(o); },
          records: () => [],
          setInteractionHandler() {},
          async prompt(input) {
            setImmediate(() => {
              const rec: RawRecord = {
                kind: 'frame', sessionId: 'del-ext-1', agentPath: [], seq: ++seq, receivedAt: Date.now(),
                frameType: 'fake/done', native: {}, events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'ok' }],
              };
              for (const o of [...obsSet]) o(rec);
            });
            return { ok: true, requestId: input.inputId };
          },
          async queue(input) { return { ok: true, requestId: input.inputId }; },
          async abort() { return { ok: true, requestId: 'a' }; },
          async dispose() {},
        };
      },
    };
    const watchdog = createTurnWatchdog({ hardTurnTimeoutMs: 5_000, setupTimeoutMs: 5_000, idleNoOutputTimeoutMs: 5_000, activeToolGraceMs: 5_000, cancelGraceMs: 100 }, () => {});
    try {
      const outcome = await runDirectHarnessDelegateAttempt({
        params: {
          actor: { id: 'w-effort', kind: 'worker', name: 'w-effort', parentId: 'root', projectId: null, status: 'idle', model: 'delegate:agy/gemini-4-neon', workDir: tmpDir, budgetCents: 1000, spentCents: 0, updatedAt: Date.now() },
          peekedInbox: [],
          store: {} as ReadOnlyLocalStore,
          client: { sent: new Map() } as any,
          tracesDir: tmpDir,
          sessionId: 's-eff',
          turnId: 't-eff',
          committedSeq: 0,
          reserveCents: 10,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} } as any,
        },
        rawCli: 'agy',
        delegateModel: 'gemini-4-neon',
        effort: 'high',
        effectiveSandboxMode: 'read_only',
        reusableWarmHandle: null,
        wtInfo: { worktreeRoot: tmpDir, delegateCwd: tmpDir },
        env: {},
        runtimeEnv: {},
        localRuntime: null,
        hasRootToken: false,
        rootTokenExpiresAtMs: null,
        resumeSid: null,
        attemptPrompt: 'check effort',
        attemptStartedAt: Date.now(),
        watchdog,
        watchdogTimedOutReason: () => null,
        registry: { resolve: () => fakeDriver },
        resolveSecurity: () => ({ sandboxMode: 'read_only', permissionMode: 'auto' }),
        onDelegateEvent: () => {},
      });
      assert.equal(outcome.result.exitCode, 0);
      assert.equal(capturedOpenOpts.length, 1);
      assert.equal(capturedOpenOpts[0]!.effort, 'high', 'effort parameter MUST be forwarded to drv.open()');
    } finally {
      watchdog.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('5. Refuses to fall back to process.cwd() when assigned worker worktree has been deleted (native & local delegate)', async () => {
    const tmpDir = makeTmpDir('leaf-i3692-missing-wt-');
    const deletedWorktree = path.join(tmpDir, 'deleted-worktree');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    let executorInvoked = false;
    const stubClient = {
      sent: new Map<string, number>(),
      reserveBudget: async () => ({ ok: true }),
      releaseBudget: async () => {},
      commitBoundary: async () => ({ ok: true, syncSeq: 1 }),
    } as any;

    try {
      const now = Date.now();
      const missingActor = {
        id: 'del-missing-wt',
        kind: 'worker' as const,
        name: 'del-missing-wt',
        parentId: 'agent1',
        projectId: null,
        status: 'idle' as const,
        model: 'agy/gemini-4-neon',
        workDir: deletedWorktree,
        budgetCents: 1000,
        spentCents: 0,
        updatedAt: now,
      };

      // 5a. Native mode must abort with readable worktree_missing error and NEVER invoke executor with process.cwd()
      const nativeRes = await runAgyCliTurn({
        actor: missingActor,
        peekedInbox: [
          {
            seq: 1, targetActorId: missingActor.id, senderId: 'agent1', kind: 'goal', refId: null,
            payload: { text: 'edit files' }, readUrgency: 'now', deliverAt: now, dedupKey: null, drainedAt: null, createdAt: now,
          },
        ],
        store,
        client: stubClient,
        tracesDir,
        sessionId: 's-missing-nat',
        turnId: 't-missing-nat',
        committedSeq: 0,
        reserveCents: 10,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} } as any,
        executor: async () => {
          executorInvoked = true;
          return { exitCode: 0, stderr: '' };
        },
      });
      assert.equal(nativeRes.status, 'failed');
      assert.match(nativeRes.reason ?? '', /worktree_missing/i);
      assert.match(nativeRes.reason ?? '', /deleted-worktree/);
      assert.equal(executorInvoked, false, 'CLI executor MUST NOT be invoked when worker worktree is missing');

      // 5b. Local direct delegate mode must also fail closed when assigned worktree is deleted
      const delegateRes = await runDelegateTurn({
        actor: { ...missingActor, model: 'delegate:agy/gemini-4-neon' },
        peekedInbox: [
          {
            seq: 2, targetActorId: missingActor.id, senderId: 'agent1', kind: 'delegate', refId: null,
            payload: { goal: 'edit files', worktree: { worktreePath: deletedWorktree, branch: 'leaf/del-missing-wt' } },
            readUrgency: 'now', deliverAt: now, dedupKey: null, drainedAt: null, createdAt: now,
          },
        ],
        store,
        client: stubClient,
        tracesDir,
        sessionId: 's-missing-del',
        turnId: 't-missing-del',
        committedSeq: 0,
        reserveCents: 10,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} } as any,
        env: { ...process.env, LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1' },
      });
      assert.equal(delegateRes.status, 'failed');
      assert.match(delegateRes.reason ?? '', /worktree_missing/i);
      assert.match(delegateRes.reason ?? '', /deleted-worktree/);
    } finally {
      store.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

it('only uses a valid provider total in place of local pricing, at microcent precision', () => {
  function usage(cost?: { total?: number; totalFromProvider?: boolean }, model = 'llama-3.3', baseUrl = 'https://relay.invalid') {
    return buildPiStreamResponse({
      kind: 'custom', reqModel: model, baseUrl, env: {},
      req: { model, system: '', messages: [], tools: [] },
      msg: { usage: { input: 50_000, output: 5, cost }, stopReason: 'stop' },
      requestDispatchedAtMs: 100, firstEventAtMs: 110,
    }).usage;
  }
  const paid = usage({ total: 0.00345678, totalFromProvider: true });
  assert.equal(paid.rawCostCents, 0.345678);
  assert.equal(paid.costCents, 0);
  assert.equal(paid.pricingUnknown, undefined);
  const free = usage({ total: 0, totalFromProvider: true }, 'openrouter/auto');
  assert.equal(free.rawCostCents, 0);
  assert.equal(free.pricingUnknown, undefined);
  assert.equal(free.billingMode, 'billed');
  assert.equal(usage({ total: 0, totalFromProvider: false }, 'openrouter/auto').pricingUnknown, true);
  for (const cost of [
    undefined, { total: 0 }, { total: 5, totalFromProvider: false },
    ...[undefined, -1, NaN, Infinity, Number.MAX_VALUE].map(total => ({ total, totalFromProvider: true })),
  ]) {
    assert.equal(usage(cost).rawCostCents, 1.0003);
  }
  const local = usage({ total: 0.30, totalFromProvider: true }, 'llama-3.3', 'http://localhost:11434');
  assert.equal(local.rawCostCents, 0);
  assert.equal(local.billingMode, 'local_free');
});

it('prices official and compatible-gateway recommended models accurately via buildPiUsage without breaking unknown custom separation', () => {
  const tokens = { input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };
  const relayUrl = 'https://relay.example.com/v1';

  const officialAndRelayCases: ReadonlyArray<{
    officialKind: 'openai' | 'anthropic' | 'gemini' | 'custom';
    officialBaseUrl: string;
    officialModel: string;
    relayModel: string;
    expectedRawCents: number;
  }> = [
    // OpenAI GPT-4.1 / o-series / GPT-5 nano & mini tiers
    { officialKind: 'openai', officialBaseUrl: 'https://api.openai.com/v1', officialModel: 'gpt-4.1', relayModel: 'openai/gpt-4.1', expectedRawCents: 280 },
    { officialKind: 'openai', officialBaseUrl: 'https://api.openai.com/v1', officialModel: 'gpt-4.1-mini', relayModel: 'openai/gpt-4.1-mini', expectedRawCents: 56 },
    { officialKind: 'openai', officialBaseUrl: 'https://api.openai.com/v1', officialModel: 'gpt-4.1-nano', relayModel: 'openai/gpt-4.1-nano', expectedRawCents: 14 },
    { officialKind: 'openai', officialBaseUrl: 'https://api.openai.com/v1', officialModel: 'o3', relayModel: 'openai/o3', expectedRawCents: 280 },
    { officialKind: 'openai', officialBaseUrl: 'https://api.openai.com/v1', officialModel: 'o4-mini', relayModel: 'openai/o4-mini', expectedRawCents: 154 },
    { officialKind: 'openai', officialBaseUrl: 'https://api.openai.com/v1', officialModel: 'gpt-5-nano', relayModel: 'openai/gpt-5-nano', expectedRawCents: 9 },
    { officialKind: 'openai', officialBaseUrl: 'https://api.openai.com/v1', officialModel: 'gpt-5-mini', relayModel: 'openai/gpt-5-mini', expectedRawCents: 45 },
    { officialKind: 'openai', officialBaseUrl: 'https://api.openai.com/v1', officialModel: 'gpt-5.4-mini', relayModel: 'openai/gpt-5.4-mini', expectedRawCents: 120 },
    { officialKind: 'openai', officialBaseUrl: 'https://api.openai.com/v1', officialModel: 'gpt-5.4-nano', relayModel: 'openai/gpt-5.4-nano', expectedRawCents: 32.5 },
    // Google Gemini Flash / Flash-Lite / Gemini 4 Helium & Hydrogen
    { officialKind: 'gemini', officialBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', officialModel: 'gemini-2.5-flash', relayModel: 'google/gemini-2.5-flash', expectedRawCents: 55 },
    { officialKind: 'gemini', officialBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', officialModel: 'gemini-2.5-flash-lite', relayModel: 'google/gemini-2.5-flash-lite', expectedRawCents: 14 },
    { officialKind: 'gemini', officialBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', officialModel: 'gemini-4-helium', relayModel: 'google/gemini-4-helium', expectedRawCents: 42 },
    { officialKind: 'gemini', officialBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', officialModel: 'gemini-4-hydrogen', relayModel: 'google/gemini-4-hydrogen', expectedRawCents: 21 },
    { officialKind: 'gemini', officialBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', officialModel: 'gemini-2.5-pro', relayModel: 'google/gemini-2.5-pro', expectedRawCents: 225 },
    // Anthropic Opus 4.5/4.6 ($5/$25) + legacy Opus 3/4/4.1 ($15/$75) + Haiku 4.5 ($1/$5)
    { officialKind: 'anthropic', officialBaseUrl: 'https://api.anthropic.com', officialModel: 'claude-opus-4-5', relayModel: 'anthropic/claude-opus-4-5', expectedRawCents: 750 },
    { officialKind: 'anthropic', officialBaseUrl: 'https://api.anthropic.com', officialModel: 'claude-opus-4-6', relayModel: 'anthropic/claude-opus-4-6', expectedRawCents: 750 },
    { officialKind: 'anthropic', officialBaseUrl: 'https://api.anthropic.com', officialModel: 'claude-opus-4-1', relayModel: 'anthropic/claude-opus-4-1', expectedRawCents: 2250 },
    { officialKind: 'anthropic', officialBaseUrl: 'https://api.anthropic.com', officialModel: 'claude-3-opus-20240229', relayModel: 'anthropic/claude-3-opus-20240229', expectedRawCents: 2250 },
    { officialKind: 'anthropic', officialBaseUrl: 'https://api.anthropic.com', officialModel: 'claude-haiku-4-5', relayModel: 'anthropic/claude-haiku-4-5', expectedRawCents: 150 },
    // xAI Grok on compatible endpoints
    { officialKind: 'custom', officialBaseUrl: 'https://api.x.ai/v1', officialModel: 'grok-4', relayModel: 'x-ai/grok-4', expectedRawCents: 450 },
    { officialKind: 'custom', officialBaseUrl: 'https://api.x.ai/v1', officialModel: 'grok-4-fast', relayModel: 'x-ai/grok-4-fast', expectedRawCents: 25 },
    { officialKind: 'custom', officialBaseUrl: 'https://api.x.ai/v1', officialModel: 'grok-3-mini', relayModel: 'x-ai/grok-3-mini', expectedRawCents: 35 },
    { officialKind: 'custom', officialBaseUrl: 'https://api.x.ai/v1', officialModel: 'grok-code-fast-1', relayModel: 'x-ai/grok-code-fast-1', expectedRawCents: 35 },
  ];

  for (const c of officialAndRelayCases) {
    // 1) Official endpoint
    const officialUsage = buildPiUsage({
      kind: c.officialKind,
      reqModel: c.officialModel,
      baseUrl: c.officialBaseUrl,
      env: {},
      msg: { usage: tokens, stopReason: 'stop' },
    });
    assert.equal(officialUsage.rawCostCents, c.expectedRawCents, `official rawCostCents mismatch for ${c.officialModel}`);
    assert.equal(officialUsage.costCents, Math.round(c.expectedRawCents), `official costCents mismatch for ${c.officialModel}`);
    assert.equal(officialUsage.pricingUnknown, undefined, `official ${c.officialModel} must not be pricingUnknown`);

    // 2) Compatible gateway (`kind: 'custom'` and `kind: 'openai'` with third-party baseUrl)
    for (const [relayKind, model] of [
      ['custom', c.relayModel],
      ['openai', c.relayModel],
      ['custom', c.officialModel],
    ] as const) {
      const relayUsage = buildPiUsage({
        kind: relayKind,
        reqModel: model,
        baseUrl: relayUrl,
        env: {},
        msg: { usage: tokens, stopReason: 'stop' },
      });
      assert.equal(relayUsage.rawCostCents, c.expectedRawCents, `relay(${relayKind}) rawCostCents mismatch for ${model}`);
      assert.equal(relayUsage.costCents, Math.round(c.expectedRawCents), `relay(${relayKind}) costCents mismatch for ${model}`);
      assert.equal(relayUsage.pricingUnknown, undefined, `relay(${relayKind}) ${model} must not be pricingUnknown`);
      const detail = estimateCostDetail(relayKind, model, tokens.input, tokens.output, { baseUrl: relayUrl, env: {} });
      assert.equal(detail.pricingSource, 'known_table', `expected known_table for ${relayKind}/${model}`);
    }
  }

  // Cache-tiered verification on Opus 4.6 ($5/$25, cacheRead $0.50, cacheWrite $6.25) and Gemini 2.5 Flash ($0.30/$2.50, cacheRead $0.03)
  const opus46Cached = buildPiUsage({
    kind: 'anthropic',
    reqModel: 'claude-opus-4-6',
    baseUrl: 'https://api.anthropic.com',
    env: {},
    msg: { usage: { input: 200_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 400_000 }, stopReason: 'stop' },
  });
  // 0.2M*500 + 0.1M*2500 + 1M*50 + 0.4M*625 = 100 + 250 + 50 + 250 = 650 cents
  assert.equal(opus46Cached.rawCostCents, 650);
  assert.equal(opus46Cached.costCents, 650);

  const flash25Cached = buildPiUsage({
    kind: 'gemini',
    reqModel: 'gemini-2.5-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    env: {},
    msg: { usage: { input: 500_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 0 }, stopReason: 'stop' },
  });
  // 0.5M*30 + 0.1M*250 + 1M*3 = 15 + 25 + 3 = 43 cents
  assert.equal(flash25Cached.rawCostCents, 43);
  assert.equal(flash25Cached.costCents, 43);

  // Truly unknown private/custom models on compatible gateways remain unknown_custom ($0) without false regex hits
  for (const unknownModel of ['acme/video3-7b', 'acme/demo1-7b', 'acme/o300-llm', 'acme/my-private-llm-7b']) {
    const u = buildPiUsage({
      kind: 'custom',
      reqModel: unknownModel,
      baseUrl: relayUrl,
      env: {},
      msg: { usage: tokens, stopReason: 'stop' },
    });
    assert.equal(u.rawCostCents, 0, `${unknownModel} must remain 0c`);
    assert.equal(u.pricingUnknown, true, `${unknownModel} must remain pricingUnknown=true`);
  }
});

describe('Spend ledger truthfulness: local-free loopback, unbiased micro-cost rounding, and subscription decoupling', () => {
  it('1a. recognizes loopback endpoints (127.0.0.1 / localhost / ::1) as local-free ($0.00) and never charges virtual $2.50/$10.00 fallback pricing', async () => {
    const loopbackUrls = [
      'http://127.0.0.1:11434/v1',
      'http://127.0.0.1:1234/v1',
      'http://127.0.1.5:8000/v1',
      'http://localhost:11434/v1',
      'http://LOCALHOST:1234/v1',
      'https://ollama.localhost:11434/v1',
      'http://[::1]:11434/v1',
      'http://[0:0:0:0:0:0:0:1]:1234/v1',
    ];
    for (const url of loopbackUrls) {
      assert.equal(isLoopbackBaseUrl(url), true, `expected loopback for ${url}`);
      assert.equal(
        estimateExactCostCents('custom', 'qwen3:32b', 1_000_000, 1_000_000, {
          baseUrl: url,
          env: {
            LEAF_MODEL_PRICING_JSON: JSON.stringify({
              default: { inputPerMillionCents: 250, outputPerMillionCents: 1000 },
            }),
          },
        }),
        0,
        `expected 0 exact cents for loopback ${url}`,
      );
      assert.equal(
        estimateCostCents('custom', 'llama-3.3-70b', 1_000_000, 1_000_000, { baseUrl: url }),
        0,
        `expected 0 int cents for loopback ${url}`,
      );
    }

    const remoteUrls = [
      'https://api.openai.com/v1',
      'https://api.anthropic.com',
      'https://127.0.0.1.evil.com/v1',
      'https://localhost.example.com/v1',
      'file:///etc/passwd',
      '',
      undefined,
    ];
    for (const url of remoteUrls) {
      assert.equal(isLoopbackBaseUrl(url), false, `expected non-loopback for ${String(url)}`);
    }

    // PiAiModelProvider + buildPiStreamResponse marks local loopback as local_free with 0 cents
    const ollamaProvider = createModelProvider({
      kind: 'custom',
      apiKey: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      retry: false,
      piAiRuntime: createFakePiAiRuntime([
        { text: 'local ollama reply', usage: { input: 500_000, output: 100_000 } },
      ]),
    });
    const ollamaRes = await ollamaProvider.generate({
      model: 'qwen3:32b',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    assert.equal(ollamaRes.usage.costCents, 0);
    assert.equal(ollamaRes.usage.rawCostCents, 0);
    assert.equal(ollamaRes.usage.billingMode, 'local_free');

    // Direct buildPiStreamResponse on LM Studio localhost:1234 and IPv6 [::1]:11434
    for (const baseUrl of ['http://localhost:1234/v1', 'http://[::1]:11434/v1']) {
      const resp = buildPiStreamResponse({
        kind: 'custom',
        reqModel: 'qwen2.5-coder:14b',
        req: { model: 'qwen2.5-coder:14b', system: 'sys', messages: [], tools: [] },
        msg: {
          content: [{ type: 'text', text: 'ok' }],
          usage: { input: 200_000, output: 50_000 },
          stopReason: 'stop',
        },
        env: {},
        baseUrl,
        requestDispatchedAtMs: 100,
        firstEventAtMs: 110,
      });
      assert.equal(resp.usage.costCents, 0);
      assert.equal(resp.usage.rawCostCents, 0);
      assert.equal(resp.usage.billingMode, 'local_free');
    }
  });

  it('1b. removes forced $0.01 floor on sub-cent calls and accumulates micro-costs with zero drift across multi-step API turns', async () => {
    // Sub-cent calls no longer get inflated to $0.01!
    // gpt-4o-mini: 15c/1M in, 60c/1M out => (10*15 + 5*60)/1M = 0.00045 cents -> 0 int cents
    assert.equal(estimateExactCostCents('openai', 'gpt-4o-mini', 10, 5, { env: {} }), 0.00045);
    assert.equal(estimateCostCents('openai', 'gpt-4o-mini', 10, 5, { env: {} }), 0);

    // Unbiased nearest-cent rounding: 0.49 -> 0, 0.50 -> 1, 8.55 -> 9
    assert.equal(
      estimateCostCents('openai', 'micro', 490_000, 0, {
        pricing: { micro: { inputPerMillionCents: 1, outputPerMillionCents: 1 } },
      }),
      0,
    );
    assert.equal(
      estimateCostCents('openai', 'micro', 500_000, 0, {
        pricing: { micro: { inputPerMillionCents: 1, outputPerMillionCents: 1 } },
      }),
      1,
    );
    assert.equal(
      estimateCostCents('gemini', 'gemini-4-neon', 10_000, 1_000, { cacheReadTokens: 990_000, env: {} }),
      9,
    );

    // Zero-drift multi-step accumulation in runTurnLoop: 10 calls of 0.3c each => exact 3 cents total!
    const tmp = makeTmpDir('leaf-i3778-micro-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const bc = new BoundaryClient(sockPath);
    await bc.connect();
    try {
      await bc.upsertActor({
        id: 'micro-agent',
        kind: 'worker',
        name: 'Micro Agent',
        model: 'gpt-4o-mini',
        budgetCents: 100,
      });
      await bc.postInbox({
        targetActorId: 'micro-agent',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'run 10 tiny steps' },
      });

      let stepCall = 0;
      const tenMicroStepProvider: ModelProvider = {
        kind: 'openai',
        async generate(_req: ModelRequest): Promise<ModelResponse> {
          stepCall += 1;
          const isFinal = stepCall >= 10;
          return {
            text: isFinal ? 'done 10 steps' : `step ${stepCall}`,
            toolCalls: isFinal
              ? []
              : [{ callId: `c_${stepCall}`, tool: 'bash', args: { command: 'true' } }],
            usage: {
              inputTokens: 1_000,
              uncachedInputTokens: 1_000,
              outputTokens: 500,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              cacheHitRate: 0,
              // Each call is 0.3 cents: old floor would bill 10c, naive per-step round would bill 0c!
              costCents: 0,
              rawCostCents: 0.3,
              billingMode: 'billed',
            },
            stopReason: isFinal ? 'stop' : 'tool_calls',
          };
        },
      };

      const res = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'micro-agent',
        sessionId: 'micro-s1',
        provider: tenMicroStepProvider,
        toolExecutor: {
          executeCall: async (batch, spec) => {
            startToolCall(batch, spec, `tool:${spec.callId}`);
            const record = finishToolCall(batch, spec.callId, { text: 'ok', isError: false });
            return { record, outboundInbox: [], waits: [], endTurn: false };
          },
        },
        maxSteps: 12,
        reserveCents: 10,
        runtimeMode: 'api',
      });
      assert.equal(res.status, 'completed', `unexpected status=${res.status} reason=${String(res.reason)}`);
      assert.equal(stepCall, 10);

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        // Exact 3 cents across 10 x 0.3c calls (zero drift, neither 10c inflation nor 0c loss)
        assert.equal(ro.actors.get('micro-agent')?.spentCents, 3);
        const asstMsgs = ro.messages.listByActor('micro-agent').filter((m) => m.role === 'assistant');
        assert.equal(asstMsgs.length, 10);
        assert.equal(asstMsgs.reduce((s, m) => s + m.costCents, 0), 3);
        for (const m of asstMsgs) {
          assert.equal(m.meta?.billingMode, 'billed');
          assert.equal(m.meta?.localFree, undefined);
        }
      } finally {
        ro.close();
      }

      // Also verify loopback local_free end-to-end through runTurnLoop + ApiHarnessDriver
      await bc.upsertActor({
        id: 'ollama-agent',
        kind: 'worker',
        name: 'Ollama Agent',
        model: 'qwen3:8b',
        budgetCents: 100,
      });
      await bc.postInbox({
        targetActorId: 'ollama-agent',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'local prompt' },
      });
      const localProvider = createModelProvider({
        kind: 'custom',
        apiKey: 'ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        retry: false,
        piAiRuntime: createFakePiAiRuntime([
          { text: 'hello from local ollama', usage: { input: 200_000, output: 50_000 } },
        ]),
      });
      const localTurn = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'ollama-agent',
        sessionId: 'ollama-s1',
        provider: localProvider,
        reserveCents: 1,
        runtimeMode: 'api',
      });
      assert.equal(localTurn.status, 'completed', `unexpected local status=${localTurn.status} reason=${String(localTurn.reason)}`);
      const ro2 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.equal(ro2.actors.get('ollama-agent')?.spentCents, 0);
        const asst = ro2.messages.listByActor('ollama-agent').find((m) => m.role === 'assistant');
        assert.equal(asst?.costCents, 0);
        assert.equal(asst?.meta?.billingMode, 'local_free');
        assert.equal(asst?.meta?.localFree, true);
      } finally {
        ro2.close();
      }

      // Verify ApiHarnessDriver emits billingMode='local_free' and zero-drift micro-cost steps
      const apiDriver = new ApiHarnessDriver({
        provider: createModelProvider({
          kind: 'custom',
          apiKey: 'ollama',
          baseUrl: 'http://localhost:11434/v1',
          retry: false,
          piAiRuntime: createFakePiAiRuntime([
            { text: 'local harness reply', usage: { input: 100_000, output: 20_000 } },
          ]),
        }),
      });
      const spi = await apiDriver.open({
        cwd: tmp,
        model: 'api:qwen3:8b',
        systemPrompt: 'sys',
      });
      const frames: Array<{ frameType?: string; native?: Record<string, unknown> }> = [];
      spi.subscribeRaw((rec) => {
        if (rec.kind === 'frame') {
          frames.push({ frameType: rec.frameType, native: rec.native as Record<string, unknown> });
        }
      });
      await spi.prompt({ inputId: 'in-1', text: 'hi' });
      await new Promise((r) => setTimeout(r, 30));
      const usageFrame = frames.find((f) => f.frameType === 'api/usage');
      assert.ok(usageFrame, 'expected api/usage frame');
      assert.equal(usageFrame.native?.billingMode, 'local_free');
      assert.equal((usageFrame.native?.usage as { costCents?: number })?.costCents, 0);
      await spi.dispose();
    } finally {
      await bc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. decouples subscription CLI estimates from billed cost_cents & provider_spend_accounting while preserving explicit paid CLI costs', async () => {
    const tmp = makeTmpDir('leaf-i3778-sub-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bc = new BoundaryClient(sockPath);
    await bc.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'sub-worker', kind: 'worker', name: 'Sub', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmp, budgetCents: 1000 },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'paid-cli-worker', kind: 'worker', name: 'PaidCli', status: 'idle', model: 'claude/claude-sonnet-4', workDir: tmp, budgetCents: 1000 },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'local-harness-worker', kind: 'worker', name: 'LocalHarness', status: 'idle', model: 'ollama/qwen3:8b', workDir: tmp, budgetCents: 1000 },
      });

      const runFinalize = async (opts: {
        actorId: string;
        turnId: string;
        sessionId: string;
        rawCli: string;
        engine: string;
        runtimeMode: 'agy-cli' | 'claude-cli' | 'api';
        continuationKey: string;
        env?: NodeJS.ProcessEnv;
        usage: {
          inputTokens: number;
          outputTokens: number;
          cacheReadTokens?: number;
          costCents?: number;
          billingMode?: 'billed' | 'subscription_estimated' | 'local_free';
        };
      }) => {
        const acq = await bc.acquireTurn(opts.actorId, opts.turnId);
        assert.ok(acq.ok);
        const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
        try {
          const actor = ro.actors.get(opts.actorId)!;
          const si = createStepBoundaryInterruptController(100, () => {});
          await finalizeHarnessTurnExecution({
            params: {
              actor,
              peekedInbox: [],
              store: ro,
              client: bc,
              tracesDir,
              sessionId: opts.sessionId,
              turnId: opts.turnId,
              leaseEpoch: acq.leaseEpoch,
              reserveCents: 10,
              sealedCalls: [],
              readTraceBodies: 0,
              committedSeq: 0,
              turnAbort: new AbortController(),
              getInterrupted: () => ({ interrupted: false }),
              live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
            } as never,
            isDelegate: false,
            isHandshake: false,
            env: opts.env ?? {},
            rawCli: opts.rawCli,
            engine: opts.engine,
            effectiveNativeRuntimeMode: opts.runtimeMode,
            targetContinuationKey: opts.continuationKey,
            turnIssueId: 'I3778',
            compactBoundary: 'genesis',
            compactSeq: 0,
            priorNative: null,
            pendingInboxPersist: [],
            pendingDrainSeqs: [],
            nextViewPos: 1,
            actorSyncSeq: 0,
            localRuntime: null,
            runtimeLease: null,
            delegateExec: null,
            reservationId: `res-${opts.turnId}`,
            retryPolicy: resolveTurnRetryPolicy({}),
            currentAttempt: 1,
            runtimeChanged: false,
            resumeSessionId: null,
            turnStartedAt: Date.now() - 20,
            timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() - 20 }),
            stepCollector: createTurnStepCollector(),
            stepInterrupt: si,
            watchdogTimedOutReason: null,
            execOutcome: {
              exitCode: 0,
              timedOut: false,
              aborted: false,
              durationMs: 20,
              primaryText: 'ok',
              diagText: '',
              stderr: '',
              capturedSessionId: `sid-${opts.turnId}`,
              usageOwnerSessionId: `sid-${opts.turnId}`,
              usage: opts.usage,
              lastStepContextTokens: 0,
              sawStepUsage: false,
              accountFatal: null,
              endedByCtxPost: false,
              streamEventsCount: 1,
            },
            promptTruncations: [],
            drainedInboxSeqs: [],
            spilledTraceIds: [],
            committedSeq: 0,
            recordOutcome: async () => {},
            makeResult: (status, extra) => ({ status, ...extra } as never),
            onCommitted: () => {},
          });
          si.dispose();
        } finally {
          ro.close();
        }
      };

      // (a) Subscription CLI returning costCents: 0 -> MUST NOT write billed cost_cents or provider_spend_accounting
      await runFinalize({
        actorId: 'sub-worker',
        turnId: 't-sub-1',
        sessionId: 's-sub-1',
        rawCli: 'agy',
        engine: 'pool:agy',
        runtimeMode: 'agy-cli',
        continuationKey: 'agy',
        usage: { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 200_000, costCents: 0 },
      });

      // (b) Explicit paid CLI returning costCents: 18 -> MUST bill 18c cleanly
      await runFinalize({
        actorId: 'paid-cli-worker',
        turnId: 't-paid-1',
        sessionId: 's-paid-1',
        rawCli: 'claude',
        engine: 'pool:claude',
        runtimeMode: 'claude-cli',
        continuationKey: 'claude',
        env: { ANTHROPIC_API_KEY: 'test-key' },
        usage: { inputTokens: 50_000, outputTokens: 2_000, costCents: 18 },
      });

      // (c) Local free model via api harness -> MUST bill 0c and mark local_free
      await runFinalize({
        actorId: 'local-harness-worker',
        turnId: 't-local-1',
        sessionId: 's-local-1',
        rawCli: 'api',
        engine: 'api',
        runtimeMode: 'api',
        continuationKey: 'api',
        usage: { inputTokens: 100_000, outputTokens: 10_000, costCents: 0, billingMode: 'local_free' },
      });

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        // Subscription CLI: 0 billed cents, 0 spend accounting rows, explicit subscription_estimated telemetry
        assert.equal(server.ledger.getActor('sub-worker')?.spentCents, 0);
        const subMsg = ro.messages.listByActor('sub-worker').find((m) => m.role === 'assistant');
        assert.equal(subMsg?.costCents, 0);
        assert.equal(subMsg?.meta?.billingMode, 'subscription_estimated');
        // 100k*75 + 10k*375 + 200k*7.5 = (7.5M + 3.75M + 1.5M) / 1M = 12.75 -> 13 cents
        assert.equal(subMsg?.meta?.subscriptionEstimatedCents, 13);

        const subAcctCount = (
          db.raw
            .prepare("SELECT COUNT(*) AS cnt FROM provider_spend_accounting WHERE actor_id = 'sub-worker'")
            .get() as { cnt: number }
        ).cnt;
        assert.equal(subAcctCount, 0, 'subscription estimate must NEVER insert into provider_spend_accounting');

        // Explicit paid CLI: 18 billed cents, 1 spend accounting row, billingMode = 'billed'
        assert.equal(server.ledger.getActor('paid-cli-worker')?.spentCents, 18);
        const paidMsg = ro.messages.listByActor('paid-cli-worker').find((m) => m.role === 'assistant');
        assert.equal(paidMsg?.costCents, 18);
        assert.equal(paidMsg?.meta?.billingMode, 'billed');
        assert.equal(paidMsg?.meta?.subscriptionEstimatedCents, undefined);

        // Local free harness: 0 billed cents, 0 spend accounting rows, billingMode = 'local_free', localFree = true
        assert.equal(server.ledger.getActor('local-harness-worker')?.spentCents, 0);
        const localMsg = ro.messages.listByActor('local-harness-worker').find((m) => m.role === 'assistant');
        assert.equal(localMsg?.costCents, 0);
        assert.equal(localMsg?.meta?.billingMode, 'local_free');
        assert.equal(localMsg?.meta?.localFree, true);
        assert.equal(localMsg?.meta?.subscriptionEstimatedCents, undefined);
      } finally {
        ro.close();
      }
    } finally {
      await bc.close();
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function makeMockDelegateExecutor(opts: {
  output: string;
  usage?: { inputTokens?: number; outputTokens?: number; costCents?: number };
}): DelegateExecutor {
  return {
    async runDelegate() {
      return {
        exitCode: 0,
        output: opts.output,
        stderr: '',
        durationMs: 25,
        ...(opts.usage ? { usage: opts.usage } : {}),
      };
    },
  };
}

describe('harness-turn-runner strips host AMBIENT_PROVIDER_API_KEYS before turnBillingMode & usage accounting', () => {
  it('keeps OAuth delegate:claude unblocked and subscription_estimated ($0 billed) even when host env has ANTHROPIC_API_KEY and API budget is exhausted', async (t) => {
    const tmp = makeTmpDir('r64-1-claude-');
    const dbPath = path.join(tmp, 'state.db');
    const socketPath = path.join(tmp, 'k.sock');
    const settingsPath = path.join(tmp, 'settings.json');
    const tracesDir = path.join(tmp, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ dailyBudgetCents: 10, monthlyBudgetCents: 100 }), 'utf8');

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new BoundaryClient(socketPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    t.after(async () => {
      store.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    // Exhaust daily workspace API budget (10 cents = 10_000_000 microcents)
    db.raw
      .prepare(
        `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
         VALUES ('seed-daily-cap', 'root', 10000000, 10, 0, ?, '{"billingMode":"billed","model":"gpt-5"}')`,
      )
      .run(Date.now());

    await client.upsertActor({
      id: 'root',
      kind: 'root',
      name: 'Master',
      model: 'mock/test',
      budgetCents: 10_000,
      workDir: tmp,
    });
    await client.request({
      op: 'issue.create',
      issue: { id: 'I6401', num: 6401, title: 'R64 #1 oauth billing', status: 'doing', projectId: 'root' },
    });
    await client.upsertActor({
      id: 'worker-claude-oauth',
      kind: 'worker',
      name: 'ClaudeWorker',
      parentId: 'root',
      issueId: 'I6401',
      model: 'delegate:claude',
      budgetCents: 10_000,
      workDir: tmp,
    });
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'worker-claude-oauth',
        senderId: 'root',
        kind: 'delegate',
        refId: 'I6401',
        readUrgency: 'now',
        payload: { goal: 'verify oauth billing with ambient host api key' },
      },
    });

    const acq = await client.acquireTurn('worker-claude-oauth', 'turn-r64-claude-1');
    assert.equal(acq.ok, true);

    const pollutedHostEnv: NodeJS.ProcessEnv = {
      HOME: tmp,
      LEAF_HOME: tmp,
      ANTHROPIC_API_KEY: 'sk-ant-' + 'host-ambient-key-must-be-stripped',
      ANTHROPIC_AUTH_TOKEN: 'tok-ant-host-ambient',
      OPENAI_API_KEY: 'sk-openai-host-ambient',
      CODEX_API_KEY: 'sk-codex-host-ambient',
      GEMINI_API_KEY: 'AI' + 'za-host-ambient',
    };

    const summary = await runDelegateTurn({
      actor: store.actors.get('worker-claude-oauth')!,
      peekedInbox: store.inbox.peek('worker-claude-oauth'),
      store,
      client,
      tracesDir,
      dbPath,
      settingsPath,
      env: pollutedHostEnv,
      sessionId: 'sess-r64-claude-1',
      turnId: 'turn-r64-claude-1',
      leaseEpoch: acq.ok ? acq.leaseEpoch : undefined,
      reserveCents: 5,
      committedSeq: 0,
      sealedCalls: 0,
      readTraceBodies: {},
      turnAbort: new AbortController(),
      getInterrupted: () => ({ interrupted: false }),
      delegateExecutor: makeMockDelegateExecutor({
        output: 'completed via oauth',
        // Claude CLI reports list price even in OAuth subscription mode
        usage: { inputTokens: 10_000, outputTokens: 2_000, costCents: 42 },
      }),
      ephemeralHome: true,
    });

    assert.equal(summary.status, 'completed', `expected OAuth delegate:claude not to be budget-blocked, got: ${summary.reason}`);
    assert.equal(summary.workspaceBudgetBlocked, undefined);

    const msgRow = db.raw
      .prepare(`SELECT cost_cents, meta FROM messages_meta WHERE actor_id = 'worker-claude-oauth' ORDER BY rowid DESC LIMIT 1`)
      .get() as { cost_cents: number; meta: string } | undefined;
    assert.ok(msgRow, 'expected persisted messages_meta row');
    assert.equal(msgRow.cost_cents, 0, 'OAuth delegate:claude must record 0 billed cost_cents despite host ANTHROPIC_API_KEY');
    const meta = JSON.parse(msgRow.meta) as { billingMode?: string; subscriptionEstimatedCents?: number };
    assert.equal(meta.billingMode, 'subscription_estimated');
    assert.equal(meta.subscriptionEstimatedCents, 42);

    const actorRow = store.actors.get('worker-claude-oauth');
    assert.equal(actorRow?.spentCents ?? 0, 0, 'OAuth delegate:claude must not add list price to actors.spent_cents');

    const spendCount = (db.raw.prepare('SELECT COUNT(*) AS cnt FROM api_spend').get() as { cnt: number }).cnt;
    assert.equal(spendCount, 1, 'OAuth delegate:claude must not write billed rows to api_spend');
  });

  it('keeps OAuth delegate:codex unblocked by exhausted API budget when host env has OPENAI_API_KEY / CODEX_API_KEY', async (t) => {
    const tmp = makeTmpDir('r64-1-codex-');
    const dbPath = path.join(tmp, 'state.db');
    const socketPath = path.join(tmp, 'k.sock');
    const settingsPath = path.join(tmp, 'settings.json');
    const tracesDir = path.join(tmp, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ dailyBudgetCents: 10, monthlyBudgetCents: 100 }), 'utf8');

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new BoundaryClient(socketPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    t.after(async () => {
      store.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    db.raw
      .prepare(
        `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
         VALUES ('seed-daily-cap', 'root', 10000000, 10, 0, ?, '{"billingMode":"billed","model":"gpt-5"}')`,
      )
      .run(Date.now());

    await client.upsertActor({
      id: 'root',
      kind: 'root',
      name: 'Master',
      model: 'mock/test',
      budgetCents: 10_000,
      workDir: tmp,
    });
    await client.request({
      op: 'issue.create',
      issue: { id: 'I6402', num: 6402, title: 'R64 #1 codex oauth billing', status: 'doing', projectId: 'root' },
    });
    await client.upsertActor({
      id: 'worker-codex-oauth',
      kind: 'worker',
      name: 'CodexWorker',
      parentId: 'root',
      issueId: 'I6402',
      model: 'delegate:codex',
      budgetCents: 10_000,
      workDir: tmp,
    });
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'worker-codex-oauth',
        senderId: 'root',
        kind: 'delegate',
        refId: 'I6402',
        readUrgency: 'now',
        payload: { goal: 'verify codex oauth unblocked with ambient openai key' },
      },
    });

    // Exercise the pre-acquire gate as well as the delegate harness.
    const summary = await runTurnLoop({
      actorId: 'worker-codex-oauth',
      socketPath,
      existingStore: store,
      existingClient: client,
      tracesDir,
      dbPath,
      settingsPath,
      env: {
        HOME: tmp,
        LEAF_HOME: tmp,
        OPENAI_API_KEY: 'sk-openai-host-ambient',
        CODEX_API_KEY: 'sk-codex-host-ambient',
      },
      sessionId: 'sess-r64-codex-1',
      turnId: 'turn-r64-codex-1',
      reserveCents: 5,
      requireSandboxedDelegate: true,
      delegateExecutor: makeMockDelegateExecutor({
        output: 'codex done',
        usage: { inputTokens: 5_000, outputTokens: 1_000 },
      }),
    });

    assert.equal(summary.status, 'completed', `expected OAuth delegate:codex not to be budget-blocked, got: ${summary.reason}`);
    assert.equal(summary.workspaceBudgetBlocked, undefined);
  });
});

describe('Proxy env leak, dark spend, contextTokens, SID resurrection, watermark loss & ledger hardening', () => {
  it('warm Turn 2 updateTurnEnvFn and idle finally env preserve LEAF_CTX_PROXY_SOCK and strip LEAF_KERNEL_SOCK', async () => {
    const tmp = makeTmpDir('leaf-w3-proxy-env-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    const lifecycle = new PersistentWorkerLifecycleManager({ idleHibernationMs: 60_000 });
    const seenOpenEnvs: NodeJS.ProcessEnv[] = [];
    const seenSetTurnEnvs: NodeJS.ProcessEnv[] = [];

    const caps: HarnessCapabilities = {
      transport: 'stdio',
      supportsPersistentSession: true,
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'none',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      attribution: 'attributed',
      queue: { durable: false },
      refusedOptions: {},
    };
    const driver: HarnessDriver = {
      async probe() { return { driverId: this.id, transport: this.transport, available: true }; },
      id: 'agy-stream-json',
      continuationKey: 'agy',
      transport: 'stdio',
      capabilities: () => caps,
      async open(openOpts) {
        seenOpenEnvs.push({ ...(openOpts.env ?? {}) });
        const observers = new Set<(rec: RawRecord) => void>();
        let seq = 0;
        const emit = (rec: Omit<Extract<RawRecord, { kind: 'frame' }>, 'seq' | 'receivedAt'>) => {
          const full = { ...rec, seq: ++seq, receivedAt: Date.now() } as RawRecord;
          for (const ob of [...observers]) ob(full);
        };
        const spi: HarnessSessionSpi & { setTurnEnv: (env: NodeJS.ProcessEnv) => void } = {
          driverId: 'agy-stream-json',
          externalSessionId: 'warm-proxy-sid-1',
          capabilities: caps,
          pid: 51515,
          setTurnEnv(nextEnv: NodeJS.ProcessEnv) {
            seenSetTurnEnvs.push({ ...nextEnv });
          },
          async prompt(input) {
            emit({
              kind: 'frame',
              sessionId: 'warm-proxy-sid-1',
              agentPath: [],
              frameType: 'stream-json/turn_started',
              events: [{ type: 'turn_started', inputId: input.inputId }],
              native: {},
            });
            emit({
              kind: 'frame',
              sessionId: 'warm-proxy-sid-1',
              agentPath: [],
              frameType: 'stream-json/result',
              events: [
                { type: 'text_delta', text: `ok:${input.inputId}` },
                { type: 'turn_ended', outcome: 'completed', finalText: `ok:${input.inputId}` },
              ],
              native: {},
            });
            return { ok: true, requestId: input.inputId };
          },
          async queue(input) { return { ok: true, requestId: input.inputId }; },
          async abort() { return { ok: true, requestId: 'ab' }; },
          setInteractionHandler() {},
          subscribeRaw(o) { observers.add(o); return () => observers.delete(o); },
          records() { return []; },
          async dispose() {},
        };
        return spi;
      },
    };
    const registry = new HarnessDriverRegistry();
    registry.register(driver);

    try {
      const settingsPath = path.join(tmp, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-proxy-env', kind: 'worker', name: 'ProxyEnv', status: 'idle', model: 'agy/pro', workDir },
      });

      const isolatedEnv: NodeJS.ProcessEnv = { ...process.env };
      delete isolatedEnv.LEAF_CTX_PROXY_SOCK;
      delete isolatedEnv.LEAF_KERNEL_SOCK;
      delete isolatedEnv.LEAF_ROOT_TOKEN_SECRET;

      for (const idx of [1, 2]) {
        await kc.request({
          op: 'inbox.post',
          message: { targetActorId: 'w-proxy-env', senderId: 'user', kind: 'input', payload: { text: `turn ${idx}` } },
        });
        const r = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          settingsPath,
          actorId: 'w-proxy-env',
          sessionId: `sess-pe-${idx}`,
          turnId: `turn-pe-${idx}`,
          runtimeMode: 'agy-cli',
          harnessRegistry: registry,
          harnessDriverId: 'agy-stream-json',
          workerLifecycle: lifecycle,
          env: isolatedEnv,
        });
        assert.equal(r.status, 'completed');
      }

      assert.equal(seenOpenEnvs.length, 1, 'Turn 2 must reuse Turn 1 warm handle');
      const turn1ProxySock = seenOpenEnvs[0]!.LEAF_CTX_PROXY_SOCK;
      assert.ok(turn1ProxySock, 'Turn 1 openEnv must have LEAF_CTX_PROXY_SOCK');
      assert.equal(seenOpenEnvs[0]!.LEAF_KERNEL_SOCK, undefined, 'Turn 1 openEnv must strip LEAF_KERNEL_SOCK');
      assert.equal(seenOpenEnvs[0]!.LEAF_ROOT_TOKEN_SECRET, undefined, 'Turn 1 openEnv must strip LEAF_ROOT_TOKEN_SECRET');

      // setTurnEnv calls: [0]=Turn1 finally idleEnv, [1]=Turn2 active turnEnv, [2]=Turn2 finally idleEnv
      assert.ok(seenSetTurnEnvs.length >= 3, `expected >= 3 setTurnEnv calls, got ${seenSetTurnEnvs.length}`);
      for (const [i, envSnap] of seenSetTurnEnvs.entries()) {
        assert.equal(envSnap.LEAF_KERNEL_SOCK, undefined, `setTurnEnv[${i}] MUST NOT leak LEAF_KERNEL_SOCK`);
        assert.equal(envSnap.LEAF_ROOT_TOKEN_SECRET, undefined, `setTurnEnv[${i}] MUST NOT leak LEAF_ROOT_TOKEN_SECRET`);
        assert.equal(envSnap.LEAF_CTX_PROXY_SOCK, turn1ProxySock, `setTurnEnv[${i}] MUST preserve LEAF_CTX_PROXY_SOCK`);
      }
      assert.equal(seenSetTurnEnvs[1]!.LEAF_TURN_ID, 'turn-pe-2', 'Turn 2 setTurnEnv must carry Turn 2 LEAF_TURN_ID');
      assert.equal(seenSetTurnEnvs[0]!.LEAF_TURN_ID, undefined, 'Turn 1 idle env must strip LEAF_TURN_ID');
      assert.equal(seenSetTurnEnvs[2]!.LEAF_TURN_ID, undefined, 'Turn 2 idle env must strip LEAF_TURN_ID');
    } finally {
      await lifecycle.shutdown().catch(() => {});
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('harness-delegate-direct with pre-populated LEAF_CTX_PROXY_SOCK still sanitizes openEnv and setTurnEnv to strip LEAF_KERNEL_SOCK and LEAF_ROOT_TOKEN_SECRET', async () => {
    const tmp = makeTmpDir('leaf-w3-prepop-proxy-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const proxyDir = path.join(tmp, 'ctx-proxy');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(proxyDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const externalProxy = await startRunnerCtxProxy({
      kernelSockPath: sockPath,
      actorId: 'w-prepop-proxy',
      actorKind: 'worker',
      env: { LEAF_CTX_PROXY_DIR: proxyDir },
    });
    const prePopulatedProxySock = externalProxy.proxySocketPath!;
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bc = new BoundaryClient(sockPath);
    await bc.connect();

    const lifecycle = new PersistentWorkerLifecycleManager({ idleHibernationMs: 60_000 });
    const seenOpenEnvs: NodeJS.ProcessEnv[] = [];
    const seenSetTurnEnvs: NodeJS.ProcessEnv[] = [];

    const caps: HarnessCapabilities = {
      transport: 'stdio',
      supportsPersistentSession: true,
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'none',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      attribution: 'attributed',
      queue: { durable: false },
      refusedOptions: {},
    };
    const driver: HarnessDriver = {
      async probe() { return { driverId: this.id, transport: this.transport, available: true }; },
      id: 'agy',
      continuationKey: 'agy',
      transport: 'stdio',
      capabilities: () => caps,
      async open(openOpts) {
        seenOpenEnvs.push({ ...(openOpts.env ?? {}) });
        const observers = new Set<(rec: RawRecord) => void>();
        let seq = 0;
        const emit = (rec: Omit<Extract<RawRecord, { kind: 'frame' }>, 'seq' | 'receivedAt'>) => {
          const full = { ...rec, seq: ++seq, receivedAt: Date.now() } as RawRecord;
          for (const ob of [...observers]) ob(full);
        };
        const spi: HarnessSessionSpi & { setTurnEnv: (env: NodeJS.ProcessEnv) => void } = {
          driverId: 'agy',
          externalSessionId: 'prepop-proxy-sid-1',
          capabilities: caps,
          pid: 51516,
          setTurnEnv(nextEnv: NodeJS.ProcessEnv) {
            seenSetTurnEnvs.push({ ...nextEnv });
          },
          async prompt(input) {
            emit({
              kind: 'frame',
              sessionId: 'prepop-proxy-sid-1',
              agentPath: [],
              frameType: 'stream-json/turn_started',
              events: [{ type: 'turn_started', inputId: input.inputId }],
              native: {},
            });
            emit({
              kind: 'frame',
              sessionId: 'prepop-proxy-sid-1',
              agentPath: [],
              frameType: 'stream-json/result',
              events: [
                { type: 'text_delta', text: `ok:${input.inputId}` },
                { type: 'turn_ended', outcome: 'completed', finalText: `ok:${input.inputId}` },
              ],
              native: {},
            });
            return { ok: true, requestId: input.inputId };
          },
          async queue(input) { return { ok: true, requestId: input.inputId }; },
          async abort() { return { ok: true, requestId: 'ab' }; },
          setInteractionHandler() {},
          subscribeRaw(o) { observers.add(o); return () => observers.delete(o); },
          records() { return []; },
          async dispose() {},
        };
        return spi;
      },
    };

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-prepop-proxy', kind: 'worker', name: 'PrePopProxy', status: 'idle', model: 'delegate:agy', workDir, budgetCents: 1000 },
      });
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = ro.actors.get('w-prepop-proxy')!;
        const makeDirectInput = (turnId: string, leaseEpoch: number, warmHandle: ReturnType<typeof lifecycle.getLiveSessionHandle>) => {
          const wd = createTurnWatchdog({ setupTimeoutMs: 5_000, idleNoOutputTimeoutMs: 5_000, activeToolGraceMs: 5_000, cancelGraceMs: 100, hardTurnTimeoutMs: 10_000 }, () => {});
          return {
            wd,
            input: {
              params: {
                actor,
                peekedInbox: [],
                store: ro,
                client: bc,
                tracesDir,
                sessionId: `s-${turnId}`,
                turnId,
                leaseEpoch,
                reserveCents: 0,
                sealedCalls: [],
                readTraceBodies: 0,
                committedSeq: 0,
                turnAbort: new AbortController(),
                getInterrupted: () => ({ interrupted: false }),
                live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
              } as never,
              rawCli: 'agy',
              effectiveSandboxMode: 'workspace_write' as const,
              isReadOnly: false,
              workerLifecycle: lifecycle,
              reusableWarmHandle: warmHandle,
              wtInfo: { worktreeRoot: workDir, delegateCwd: workDir },
              env: {
                LEAF_CTX_PROXY_DIR: proxyDir,
                LEAF_CTX_PROXY_SOCK: prePopulatedProxySock,
                LEAF_KERNEL_SOCK: sockPath,
                LEAF_ROOT_TOKEN_SECRET: 'must-never-leak-root-secret',
              },
              runtimeEnv: {
                LEAF_KERNEL_SOCK: sockPath,
                LEAF_ROOT_TOKEN_SECRET: 'must-never-leak-root-secret',
              },
              localRuntime: null,
              hasRootToken: false,
              rootTokenExpiresAtMs: null,
              resumeSid: warmHandle ? 'prepop-proxy-sid-1' : null,
              attemptPrompt: `prompt-${turnId}`,
              attemptStartedAt: Date.now(),
              watchdog: wd,
              watchdogTimedOutReason: () => null,
              registry: { resolve: () => driver },
              resolveSecurity: () => ({ sandboxMode: 'workspace_write' as const, permissionMode: 'full_access' as const }),
              onDelegateEvent: () => {},
            },
          };
        };

        // Turn 1: cold open with pre-populated LEAF_CTX_PROXY_SOCK + LEAF_KERNEL_SOCK + LEAF_ROOT_TOKEN_SECRET
        lifecycle.beginTurn('w-prepop-proxy', { turnId: 'pp-t1', leaseEpoch: 1, worktreeRoot: workDir, driverId: 'agy', continuationKey: 'agy' });
        const t1 = makeDirectInput('pp-t1', 1, null);
        const out1 = await runDirectHarnessDelegateAttempt(t1.input);
        t1.wd.dispose();
        assert.equal(out1.result.exitCode, 0);
        await lifecycle.onTurnEnd('w-prepop-proxy', {
          turnId: 'pp-t1', leaseEpoch: 1, sessionId: 'prepop-proxy-sid-1', sessionHandle: out1.retainedSessionHandle, processExited: false,
        });

        // Turn 2: warm reuse with pre-populated LEAF_CTX_PROXY_SOCK + LEAF_KERNEL_SOCK + LEAF_ROOT_TOKEN_SECRET
        const begin2 = lifecycle.beginTurn('w-prepop-proxy', {
          turnId: 'pp-t2', leaseEpoch: 2, worktreeRoot: workDir, driverId: 'agy', continuationKey: 'agy',
          resumeSessionId: 'prepop-proxy-sid-1', requiresPerTurnLeaseEnv: true,
        });
        assert.equal(begin2.reusedWarmSession, true);
        const t2 = makeDirectInput('pp-t2', 2, begin2.sessionHandle);
        const out2 = await runDirectHarnessDelegateAttempt(t2.input);
        t2.wd.dispose();
        assert.equal(out2.result.exitCode, 0);

        const expectedProxySock = process.platform === 'win32' ? prePopulatedProxySock : fs.realpathSync(prePopulatedProxySock);
        assert.equal(seenOpenEnvs.length, 1, 'Turn 2 must reuse Turn 1 warm handle');
        assert.equal(seenOpenEnvs[0]!.LEAF_CTX_PROXY_SOCK, expectedProxySock);
        assert.equal(seenOpenEnvs[0]!.LEAF_KERNEL_SOCK, undefined, 'pre-populated openEnv MUST strip LEAF_KERNEL_SOCK');
        assert.equal(seenOpenEnvs[0]!.LEAF_ROOT_TOKEN_SECRET, undefined, 'pre-populated openEnv MUST strip LEAF_ROOT_TOKEN_SECRET');

        assert.ok(seenSetTurnEnvs.length >= 3, `expected >= 3 setTurnEnv calls, got ${seenSetTurnEnvs.length}`);
        for (const [i, envSnap] of seenSetTurnEnvs.entries()) {
          assert.equal(envSnap.LEAF_CTX_PROXY_SOCK, expectedProxySock, `setTurnEnv[${i}] MUST preserve pre-populated LEAF_CTX_PROXY_SOCK`);
          assert.equal(envSnap.LEAF_KERNEL_SOCK, undefined, `setTurnEnv[${i}] MUST strip LEAF_KERNEL_SOCK`);
          assert.equal(envSnap.LEAF_ROOT_TOKEN_SECRET, undefined, `setTurnEnv[${i}] MUST strip LEAF_ROOT_TOKEN_SECRET`);
        }
      } finally {
        ro.close();
      }
    } finally {
      await lifecycle.shutdown().catch(() => {});
      await externalProxy.close().catch(() => {});
      await bc.close();
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves Attempt 1 spend (:a1 discarded_stale), resets stepCollector on silentResumeMismatch, and blocks blind resumeNotFound retry after side effects', async () => {
    const tmp = makeTmpDir('leaf-w3-dark-spend-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    const caps: HarnessCapabilities = {
      transport: 'stdio',
      supportsPersistentSession: false,
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'none',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      attribution: 'attributed',
      queue: { durable: false },
      refusedOptions: {},
    };

    let openCall = 0;
    const mismatchDriver: HarnessDriver = {
      async probe() { return { driverId: this.id, transport: this.transport, available: true }; },
      id: 'oar-codex',
      continuationKey: 'codex',
      transport: 'stdio',
      capabilities: () => caps,
      async open(openOpts) {
        const myCall = ++openCall;
        const observers = new Set<(rec: RawRecord) => void>();
        let seq = 0;
        const emit = (rec: Omit<Extract<RawRecord, { kind: 'frame' }>, 'seq' | 'receivedAt'>) => {
          const full = { ...rec, seq: ++seq, receivedAt: Date.now() } as RawRecord;
          for (const ob of [...observers]) ob(full);
        };
        const extSid = myCall === 1 ? 'sid-orig' : myCall === 2 ? 'sid-mismatched' : myCall === 3 ? 'sid-fresh-ok' : 'sid-notfound-sidefx';
        const spi: HarnessSessionSpi = {
          driverId: 'oar-codex',
          externalSessionId: extSid,
          capabilities: caps,
          async prompt(input) {
            emit({
              kind: 'frame',
              sessionId: extSid,
              agentPath: [],
              frameType: 'codex/session',
              events: [{ type: 'session_opened', resumed: false, externalSessionId: extSid }],
              native: {},
            });
            if (myCall === 1) {
              // Turn 1 establishes sid-orig
              emit({
                kind: 'frame',
                sessionId: extSid,
                agentPath: [],
                frameType: 'codex/result',
                events: [
                  { type: 'usage_updated', usageKind: 'turn_total', usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, costCents: 5 } },
                  { type: 'turn_ended', outcome: 'completed', finalText: 'turn 1 ok' },
                ],
                native: {},
              });
            } else if (myCall === 2) {
              // Turn 2 Attempt 1: silent resume mismatch (requested sid-orig, got sid-mismatched) with thinking step + 11c real spend, 0 tool calls
              assert.equal(openOpts.sessionId, 'sid-orig');
              emit({
                kind: 'frame',
                sessionId: extSid,
                agentPath: [],
                frameType: 'codex/step',
                events: [
                  { type: 'thinking_delta', text: 'LEAKED_ATTEMPT_1_THINKING' },
                  { type: 'usage_updated', usageKind: 'turn_total', usage: { inputTokens: 2000, outputTokens: 200, totalTokens: 2200, costCents: 11 } },
                  { type: 'turn_ended', outcome: 'completed', finalText: 'stale attempt 1 text' },
                ],
                native: {},
              });
            } else if (myCall === 3) {
              // Turn 2 Attempt 2 (fresh retry): 13c real spend + clean thinking step
              assert.equal(openOpts.sessionId, undefined);
              emit({
                kind: 'frame',
                sessionId: extSid,
                agentPath: [],
                frameType: 'codex/step',
                events: [
                  { type: 'thinking_delta', text: 'CLEAN_ATTEMPT_2_THINKING' },
                  { type: 'usage_updated', usageKind: 'turn_total', usage: { inputTokens: 3000, outputTokens: 300, totalTokens: 3300, costCents: 13 } },
                  { type: 'turn_ended', outcome: 'completed', finalText: 'clean attempt 2 text' },
                ],
                native: {},
              });
            } else {
              // Turn 3 Attempt 1: executes a tool (side effect!) then fails with session not found -> MUST NOT retry!
              emit({
                kind: 'frame',
                sessionId: extSid,
                agentPath: [],
                frameType: 'codex/tool',
                events: [
                  { type: 'tool_started', callId: 'tc-1', toolName: 'bash', input: { raw: { command: 'touch side-effect' } } },
                  { type: 'tool_ended', callId: 'tc-1', toolName: 'bash', output: { raw: 'done', stdout: 'done' } },
                  {
                    type: 'turn_ended',
                    outcome: 'failed',
                    failure: { kind: 'session_lost', message: 'conversation not found', retryable: false },
                  },
                ],
                native: {},
              });
            }
            return { ok: true, requestId: input.inputId };
          },
          async queue(input) { return { ok: true, requestId: input.inputId }; },
          async abort() { return { ok: true, requestId: 'ab' }; },
          setInteractionHandler() {},
          subscribeRaw(o) { observers.add(o); return () => observers.delete(o); },
          records() { return []; },
          async dispose() {},
        };
        return spi;
      },
    };
    const registry = new HarnessDriverRegistry();
    registry.register(mismatchDriver);

    try {
      const settingsPath = path.join(tmp, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'codex' }), 'utf8');
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-dark', kind: 'worker', name: 'DarkSpend', status: 'idle', model: 'codex/gpt-5', workDir, budgetCents: 1000 },
      });

      // Turn 1
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-dark', senderId: 'user', kind: 'input', payload: { text: 't1' } },
      });
      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, settingsPath,
        actorId: 'w-dark', sessionId: 'ds-1', turnId: 't-ds-1',
        harnessRegistry: registry, harnessDriverId: 'oar-codex',
      });
      assert.equal(r1.status, 'completed');

      // Turn 2: silentResumeMismatch retry -> Attempt 1 (11c) + Attempt 2 (13c) MUST both be billed (total spent = 5 + 11 + 13 = 29c)!
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-dark', senderId: 'user', kind: 'input', payload: { text: 't2' } },
      });
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, settingsPath,
        actorId: 'w-dark', sessionId: 'ds-2', turnId: 't-ds-2',
        harnessRegistry: registry, harnessDriverId: 'oar-codex',
      });
      assert.equal(r2.status, 'completed');
      assert.equal(r2.finalReplyText, 'clean attempt 2 text');

      const spendRows = db.raw
        .prepare(`SELECT accounting_id, kind, cost_cents FROM provider_spend_accounting WHERE actor_id = 'w-dark' ORDER BY accounting_id ASC`)
        .all() as Array<{ accounting_id: string; kind: string; cost_cents: number }>;
      assert.ok(spendRows.some((r) => r.accounting_id.endsWith(':a1') && r.kind === 'discarded_stale' && r.cost_cents === 11));
      assert.ok(spendRows.some((r) => r.accounting_id.includes('t-ds-2') && r.kind === 'main' && r.cost_cents === 13));
      assert.equal(server.ledger.getActor('w-dark')?.spentCents, 29, 'total spent must include Attempt 1 (11c) + Attempt 2 (13c) + Turn 1 (5c)');

      // Verify stepCollector was reset (Attempt 1 thinking MUST NOT leak into Turn 2 message meta)
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const t2Msg = ro.messages.listByActor('w-dark').find((m) => m.turnId === 't-ds-2' && m.role === 'assistant');
        assert.ok(t2Msg);
        const stepsJson = JSON.stringify(t2Msg.meta?.steps ?? []);
        assert.equal(stepsJson.includes('LEAKED_ATTEMPT_1_THINKING'), false, 'Attempt 1 steps must NOT leak into Attempt 2');
      } finally {
        ro.close();
      }

      // Turn 3: resumeNotFound WITH tool side effects MUST NOT blindly retry and MUST NOT resurrect sid-fresh-ok!
      const opensBeforeT3 = openCall;
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-dark', senderId: 'user', kind: 'input', payload: { text: 't3' } },
      });
      const r3 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, settingsPath,
        actorId: 'w-dark', sessionId: 'ds-3', turnId: 't-ds-3',
        harnessRegistry: registry, harnessDriverId: 'oar-codex',
        retryMaxAttempts: 1,
      });
      assert.equal(r3.status, 'failed');
      assert.equal(openCall, opensBeforeT3 + 1, 'resumeNotFound with tool side effects MUST NOT blindly retry');
      assert.equal(r3.externalSessionId, undefined, 'P0-3: cleared SID after resumeNotFound must NOT be resurrected');
    } finally {
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4-layer no-fabrication prevents 6-step multi-step inputTokens from inflating contextTokens', () => {
    // Layer 1: usage-accounting (non-cumulative & cumulative delta)
    const rNonCum = reconcileCumulativeSessionUsage(
      { inputTokens: 600_000, outputTokens: 2_000, cacheReadTokens: 300_000, usageKind: 'turn_total' },
      null,
      false,
      { turnSucceeded: true, sawStepUsage: false },
    );
    assert.equal(rNonCum.persistedUsage.contextTokens, undefined);

    const rCumDelta = reconcileCumulativeSessionUsage(
      { inputTokens: 700_000, outputTokens: 3_000, cacheReadTokens: 400_000, usageKind: 'cumulative_session' },
      { inputTokens: 100_000, outputTokens: 1_000, cacheReadTokens: 100_000, cacheWriteTokens: 0, totalTokens: 201_000 },
      true,
      { turnSucceeded: true, sawStepUsage: false },
    );
    assert.equal(rCumDelta.persistedUsage.contextTokens, undefined);

    // Layer 2: harness-turn-settlement
    assert.equal(
      computeHarnessTurnContextTokens({
        sawStepUsage: false,
        lastStepContextTokens: 0,
        usage: { inputTokens: 600_000, outputTokens: 2_000, usageKind: 'turn_total' },
        usageTelemetry: { inputTokens: 600_000, cacheReadTokens: 300_000, cacheWriteTokens: 0 },
        isDelegate: false,
        resumeSessionId: 's1',
        priorCumulativeInputTokens: 100_000,
        deltaAlreadyApplied: true,
      }),
      0,
    );

    // Layer 3: turn-telemetry buildHarnessAssistantMeta
    const meta = buildHarnessAssistantMeta({
      isDelegate: false,
      rawCli: 'agy',
      engine: 'pool:agy',
      effectiveNativeRuntimeMode: 'agy-cli',
      targetContinuationKey: 'agy',
      turnId: 't-6step',
      exitCode: 0,
      effectiveDurationMs: 500,
      turnIssueId: null,
      effectiveTimedOut: false,
      effectiveInterrupted: false,
      persistedSteps: [],
      compactedInTurn: false,
      postTurnCompactId: 'genesis',
      persistedSessionId: 's1',
      isFailedExit: false,
      accountFatal: null,
      endedByCtxPost: false,
      contextTokens: 0,
      usageTelemetry: {
        inputTokens: 600_000,
        outputTokens: 2_000,
        cacheReadTokens: 300_000,
        cacheWriteTokens: 0,
        totalTokens: 902_000,
        cacheHitRate: 0.33,
      },
      timing: createTurnTimingTracker({ turnStartedAtMs: 1000 }).finalize({ durationMs: 500 }),
    });
    assert.equal(meta.contextTokens, undefined);
    assert.equal((meta.usage as { contextTokens?: number }).contextTokens, undefined);
  });

  it('preserves cumulative watermark on 429 with billable spend and on TURN_NOT_OWNED spend-only fallback', async () => {
    const tmp = makeTmpDir('leaf-w3-wm-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    let callNum = 0;
    const fakeDelegate: DelegateExecutor = {
      async runDelegate() {
        callNum += 1;
        if (callNum === 1) {
          // Turn 1 hits 429 AFTER incurring 10c cumulative usage on sess-429-wm!
          return {
            exitCode: 1,
            text: '',
            error: 'HTTP 429 RESOURCE_EXHAUSTED: rate limit exceeded',
            stderr: 'HTTP 429 RESOURCE_EXHAUSTED',
            externalSessionId: 'sess-429-wm',
            usage: { inputTokens: 100_000, outputTokens: 1_000, cacheReadTokens: 50_000, costCents: 10, usageKind: 'cumulative_session' },
          };
        }
        // Turn 2 reuses sess-429-wm and completes with cumulative 150k / 15c -> MUST bill delta 5c (total 15c, NOT 25c)!
        return {
          exitCode: 0,
          text: 'turn 2 ok',
          externalSessionId: 'sess-429-wm',
          usage: { inputTokens: 150_000, outputTokens: 1_500, cacheReadTokens: 75_000, costCents: 15, usageKind: 'cumulative_session' },
        };
      },
    };

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-429-wm', kind: 'worker', name: 'Wm429', status: 'idle', model: 'delegate:agy', workDir: tmp, budgetCents: 1000 },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-429-wm', senderId: 'user', kind: 'input', payload: { text: 'work' } },
      });

      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath,
        actorId: 'w-429-wm', sessionId: 'wm-s1', turnId: 'wm-t1',
        delegateExecutor: fakeDelegate, requireSandboxedDelegate: true,
      });
      assert.equal(r1.status, 'failed');
      assert.equal(server.ledger.getActor('w-429-wm')?.spentCents, 10);

      // Verify watermark row was persisted despite 429!
      const ro1 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const wm = findPriorSessionCumulativeUsage(ro1, 'w-429-wm', 'sess-429-wm');
        assert.equal(wm?.costCents, 10);
        assert.equal(wm?.inputTokens, 100_000);
      } finally {
        ro1.close();
      }

      // Turn 2 completes on the same cumulative session -> bills only 5c delta (total 15c, zero double-billing!)
      // Clear atomic headerless-429 retry quarantine so the immediate retry turn can acquire without sleeping.
      await kc.request({ op: 'actor.resume', actorId: 'w-429-wm' });
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath,
        actorId: 'w-429-wm', sessionId: 'wm-s2', turnId: 'wm-t2',
        delegateExecutor: fakeDelegate, requireSandboxedDelegate: true,
      });
      assert.equal(r2.status, 'completed');
      assert.equal(server.ledger.getActor('w-429-wm')?.spentCents, 15, 'must NOT double-bill 429 spend on next reuse');
    } finally {
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves explicit SID clearing on external compact, marks user+assistant compactConflict, and keeps toolCallDuringHandshake guard on STALE retry', async () => {
    const tmp = makeTmpDir('leaf-w3-sid-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bc = new BoundaryClient(sockPath);
    await bc.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-sid-clr', kind: 'worker', name: 'SidClr', status: 'idle', model: 'agy/pro', workDir: tmp, budgetCents: 1000 },
      });
      // Commit an external compact mid-turn (no compactTurnId matching our turn)
      const acq = await bc.acquireTurn('w-sid-clr', 't-sid-1');
      assert.ok(acq.ok);
      await kc.request({
        op: 'compact.commit',
        compact: { actorId: 'w-sid-clr', notes: [{ content: 'external compact' }] },
      });

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = ro.actors.get('w-sid-clr')!;
        const committedPayloads: Array<Record<string, unknown>> = [];
        let staleOnce = false;
        const wrappedClient = Object.assign(Object.create(Object.getPrototypeOf(bc)), bc, {
          commitBoundary: async (payload: Record<string, unknown>) => {
            committedPayloads.push(JSON.parse(JSON.stringify(payload)));
            if (!staleOnce) {
              staleOnce = true;
              return bc.commitBoundary(payload as never);
            }
            return bc.commitBoundary(payload as never);
          },
        });
        const stepCollector = createTurnStepCollector();
        const stepInterrupt = createStepBoundaryInterruptController(100, () => {});
        const summary = await finalizeHarnessTurnExecution({
          params: {
            actor,
            peekedInbox: [{ seq: 1, targetActorId: 'w-sid-clr', senderId: 'user', kind: 'input', payload: { text: 'hello' }, createdAt: Date.now() }],
            store: ro,
            client: wrappedClient,
            tracesDir,
            sessionId: 'sid-sess-1',
            turnId: 't-sid-1',
            leaseEpoch: acq.leaseEpoch,
            reserveCents: 100,
            sealedCalls: [],
            readTraceBodies: 0,
            committedSeq: 0,
            turnAbort: new AbortController(),
            // Use an explicit stop to exercise conflict marking. Input preemption defers the user row to redelivery.
            getInterrupted: () => ({ interrupted: true, reason: 'owner_stop' }),
            live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
          } as never,
          isDelegate: false,
          isHandshake: false,
          env: {},
          rawCli: 'agy',
          engine: 'pool:agy',
          effectiveNativeRuntimeMode: 'agy-cli',
          targetContinuationKey: 'agy',
          turnIssueId: null,
          compactBoundary: 'genesis',
          compactSeq: 0,
          priorNative: null,
          pendingInboxPersist: [{ id: 'msg:u1', seq: 1, refId: null, text: 'hello', tokenCount: 2, senderId: 'user', inboxKind: 'input' }],
          pendingDrainSeqs: [1],
          nextViewPos: 1,
          actorSyncSeq: 0,
          preTurnSnapshot: { actorVersion: 0, contextGeneration: 0, compactBoundaryId: 'genesis', viewWatermarkPos: 0 },
          localRuntime: null,
          runtimeLease: null,
          delegateExec: null,
          reservationId: 'res-sid-1',
          retryPolicy: resolveTurnRetryPolicy({}),
          currentAttempt: 1,
          runtimeChanged: false,
          resumeSessionId: 'old-pre-compact-sid',
          turnStartedAt: Date.now() - 10,
          timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() - 10 }),
          stepCollector,
          stepInterrupt,
          watchdogTimedOutReason: null,
          execOutcome: {
            exitCode: null,
            timedOut: false,
            aborted: true,
            durationMs: 10,
            primaryText: 'partial',
            diagText: '',
            stderr: '',
            capturedSessionId: 'old-pre-compact-sid',
            usageOwnerSessionId: 'old-pre-compact-sid',
            usage: { inputTokens: 1000, outputTokens: 50, costCents: 4, usageKind: 'cumulative_session' },
            lastStepContextTokens: 0,
            sawStepUsage: false,
            accountFatal: null,
            endedByCtxPost: false,
            streamEventsCount: 1,
          },
          promptTruncations: [],
          drainedInboxSeqs: [],
          spilledTraceIds: [],
          committedSeq: 0,
          recordOutcome: async () => {},
          makeResult: (status, extra) => ({ status, ...extra } as never),
          onCommitted: () => {},
        });
        stepInterrupt.dispose();

        assert.equal(summary.status, 'interrupted');
        assert.equal(summary.externalSessionId, undefined, 'P0-3: external compact MUST NOT resurrect resumeSessionId');

        // Verify BOTH user & assistant rows were marked compactConflict=true AND sessionCumulativeUsage was kept!
        const allMsgs = ro.messages.listByActor('w-sid-clr');
        const userRow = allMsgs.find((m) => m.id === 'msg:u1');
        const asstRow = allMsgs.find((m) => m.role === 'assistant');
        assert.equal(userRow?.meta?.compactConflict, true, 'user row MUST be marked compactConflict=true on external compact conflict');
        assert.equal(asstRow?.meta?.compactConflict, true);
        assert.equal(asstRow?.meta?.agySessionId, undefined);
        assert.equal((asstRow?.meta?.sessionCumulativeUsage as { costCents?: number } | undefined)?.costCents, 4);

        // Verify buildAgyContinuityHistory filters aborted:true AND compactConflict user+assistant rows
        const hist = buildAgyContinuityHistory(ro, 'w-sid-clr');
        assert.equal(hist, null, 'conflicted user+assistant and aborted rows must be excluded from continuity history');
      } finally {
        ro.close();
      }
    } finally {
      await bc.close();
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('unconfirmed-spend-ledger validates integer/sum/unique accountingId, isolates throwing emit(), and reports unlink/readdir errors accurately', async () => {
    const tmp = makeTmpDir('leaf-w3-ledger-');
    const dbPath = path.join(tmp, 'state.db');

    try {
      // 1. Rejects non-integer costCents
      const badFloat = recordUnconfirmedSpendLedger(dbPath, {
        source: 'harness', actorId: 'a1', sessionId: 's1', turnId: 't1',
        totalCostCents: 5,
        spendItems: [{ accountingId: 'id-1', kind: 'main', costCents: 2.5 }, { accountingId: 'id-2', kind: 'main', costCents: 2.5 }],
        error: 'err',
      });
      assert.equal(badFloat.persisted, false);

      // 2. Rejects totalCostCents !== sum(items)
      const badSum = recordUnconfirmedSpendLedger(dbPath, {
        source: 'harness', actorId: 'a1', sessionId: 's1', turnId: 't1',
        totalCostCents: 10,
        spendItems: [{ accountingId: 'id-1', kind: 'main', costCents: 7 }],
        error: 'err',
      });
      assert.equal(badSum.persisted, false);

      // 3. Rejects duplicate accountingId
      const badDup = recordUnconfirmedSpendLedger(dbPath, {
        source: 'harness', actorId: 'a1', sessionId: 's1', turnId: 't1',
        totalCostCents: 10,
        spendItems: [
          { accountingId: 'dup-id', kind: 'main', costCents: 5 },
          { accountingId: 'dup-id', kind: 'main', costCents: 5 },
        ],
        error: 'err',
      });
      assert.equal(badDup.persisted, false);

      // 4. Valid record written; throwing emit() does NOT treat settled RPC as failed!
      const okRec = recordUnconfirmedSpendLedger(dbPath, {
        source: 'harness', actorId: 'a1', sessionId: 's1', turnId: 't1',
        totalCostCents: 12,
        spendItems: [{ accountingId: 'id-ok-1', kind: 'main', costCents: 12, inputTokens: 100, outputTokens: 20 }],
        error: 'err',
      });
      assert.equal(okRec.persisted, true);
      assert.equal(inspectUnconfirmedSpendLedger(dbPath).entries.length, 1);

      const fakeClient = {
        isConnected: () => true,
        commitBoundary: async () => ({ seq: 1, committedAt: Date.now(), spentCents: 12, drained: 0 }),
      };
      const replayThrowingEmit = await replayUnconfirmedSpendLedger(fakeClient, dbPath, {
        emit: () => { throw new Error('observer_boom'); },
      });
      assert.equal(replayThrowingEmit.settled, 1);
      assert.equal(replayThrowingEmit.remaining, 0);
      assert.deepEqual(replayThrowingEmit.errors, [], 'throwing emit() must NOT pollute replay errors');

      // 5. Failed unlink does NOT falsely report settled=1
      const okRec2 = recordUnconfirmedSpendLedger(dbPath, {
        source: 'harness', actorId: 'a1', sessionId: 's2', turnId: 't2',
        totalCostCents: 9,
        spendItems: [{ accountingId: 'id-ok-2', kind: 'main', costCents: 9 }],
        error: 'err',
      });
      assert.equal(okRec2.persisted, true);
      const replayBadUnlink = await replayUnconfirmedSpendLedger(fakeClient, dbPath, {
        fsHooks: {
          unlinkSync: (() => { throw Object.assign(new Error('EACCES unlink'), { code: 'EACCES' }); }) as typeof fs.unlinkSync,
        },
      });
      assert.equal(replayBadUnlink.settled, 0, 'failed unlink must NOT falsely increment settled');
      assert.equal(replayBadUnlink.remaining, 1);
      assert.ok(replayBadUnlink.errors.some((e) => e.includes('unlink_sync:')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('worker-lifecycle guards stale onTurnEnd/evictSession by turnId & leaseEpoch and ignores non-root subagent session_opened', async () => {
    const lifecycle = new PersistentWorkerLifecycleManager({ idleHibernationMs: 60_000 });
    let closed1 = 0;
    let closed2 = 0;
    const makeHandle = (sid: string, onClose: () => void) => ({
      driverId: 'agy',
      continuationKey: 'agy',
      runtimeId: null,
      worktreeRoot: '/tmp',
      externalSessionId: sid,
      isExited: () => false,
      abortTurn: () => {},
      closeProcess: () => { onClose(); },
    });

    const h1 = makeHandle('root-sid-1', () => { closed1 += 1; });
    const h2 = makeHandle('root-sid-2', () => { closed2 += 1; });

    // Start Turn 1 (epoch 1), then Turn 2 (epoch 2) supersedes it
    lifecycle.beginTurn('w-guard', { turnId: 't1', leaseEpoch: 1, worktreeRoot: '/tmp' });
    lifecycle.attachSessionHandle('w-guard', h1);
    lifecycle.beginTurn('w-guard', { turnId: 't2', leaseEpoch: 2, worktreeRoot: '/tmp', forceFreshSession: true });
    lifecycle.attachSessionHandle('w-guard', h2);

    // Non-root subagent session_opened MUST NOT overwrite root sessionId!
    assert.equal(
      extractSessionIdFromEvent({
        kind: 'frame',
        agentPath: ['subagent-1'],
        events: [{ type: 'session_opened', externalSessionId: 'sub-sid-999' }],
      }),
      null,
    );
    lifecycle.observeEvent('w-guard', {
      kind: 'frame',
      seq: 10,
      agentPath: ['subagent-1'],
      events: [{ type: 'session_opened', externalSessionId: 'sub-sid-999' }],
    });
    assert.notEqual(lifecycle.get('w-guard')?.sessionId, 'sub-sid-999');

    // Stale evictSession from Turn 1 (wrong turnId) or stale leaseEpoch MUST be rejected as no-op!
    const evictedWrongTurn = await lifecycle.evictSession('w-guard', { turnId: 't1', leaseEpoch: 1 });
    assert.equal(evictedWrongTurn, false);
    const evictedWrongEpoch = await lifecycle.evictSession('w-guard', { turnId: 't2', leaseEpoch: 1 });
    assert.equal(evictedWrongEpoch, false);
    assert.equal(closed2, 0, 'stale evictSession must NOT close Turn 2 handle');

    // Stale onTurnEnd from Turn 1 MUST NOT clear Turn 2 activeTurn or detach Turn 2 handle!
    await lifecycle.onTurnEnd('w-guard', { turnId: 't1', leaseEpoch: 1, sessionHandle: h1, sessionId: 'root-sid-1' });
    const recAfterStale = lifecycle.get('w-guard')!;
    assert.equal(recAfterStale.activeTurn, true);
    assert.equal(recAfterStale.activeTurnId, 't2');
    assert.equal(closed2, 0);
    assert.ok(closed1 >= 1);

    // Matching Turn 2 onTurnEnd succeeds normally
    await lifecycle.onTurnEnd('w-guard', { turnId: 't2', leaseEpoch: 2, sessionHandle: h2, sessionId: 'root-sid-2' });
    const recAfterValid = lifecycle.get('w-guard')!;
    assert.equal(recAfterValid.activeTurn, false);
    assert.equal(recAfterValid.sessionId, 'root-sid-2');
    await lifecycle.shutdown();
  });

  it('buildAgyContinuityHistory filters aborted:true messages and orphaned user messages from compactConflict turns', () => {
    const fakeStore = {
      messages: {
        listByActor: () => [
          { id: 'u-ok', turnId: 't-ok', role: 'user', kind: 'user', summary: 'good question', meta: {} },
          { id: 'a-ok', turnId: 't-ok', role: 'assistant', kind: 'assistant', summary: 'good answer', meta: {} },
          { id: 'u-ab', turnId: 't-ab', role: 'user', kind: 'user', summary: 'aborted q', meta: {} },
          { id: 'a-ab', turnId: 't-ab', role: 'assistant', kind: 'assistant', summary: 'ABORTED_PARTIAL', meta: { aborted: true } },
          { id: 'u-cc', turnId: 't-cc', role: 'user', kind: 'user', summary: 'CONFLICTED_USER_PROMPT', meta: {} },
          { id: 'a-cc', turnId: 't-cc', role: 'assistant', kind: 'assistant', summary: 'CONFLICTED_ASST', meta: { compactConflict: true } },
        ],
      },
      view: { entries: () => [] },
    } as unknown as ReadOnlyLocalStore;

    const hist = buildAgyContinuityHistory(fakeStore, 'actor-1') ?? '';
    assert.ok(hist.includes('good question'));
    assert.ok(hist.includes('good answer'));
    assert.equal(hist.includes('ABORTED_PARTIAL'), false, 'aborted:true message must be filtered');
    assert.equal(hist.includes('CONFLICTED_ASST'), false, 'compactConflict assistant must be filtered');
    assert.equal(hist.includes('CONFLICTED_USER_PROMPT'), false, 'user message sharing compactConflict turnId must be filtered');
  });

  it('B1/B3: ignores pre-turn_started postResultExit/mismatched turn_ended in native & delegate-direct and sanitizes proxy env in delegate-direct', async () => {
    const tmp = makeTmpDir('leaf-b1-b3-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bc = new BoundaryClient(sockPath);
    await bc.connect();

    const lifecycle = new PersistentWorkerLifecycleManager({ idleHibernationMs: 60_000 });
    const seenOpenEnvs: NodeJS.ProcessEnv[] = [];
    const seenSetTurnEnvs: NodeJS.ProcessEnv[] = [];
    let promptNum = 0;

    const caps: HarnessCapabilities = {
      transport: 'stdio',
      supportsPersistentSession: true,
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'none',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      attribution: 'attributed',
      queue: { durable: false },
      refusedOptions: {},
    };
    const driver: HarnessDriver = {
      async probe() { return { driverId: this.id, transport: this.transport, available: true }; },
      id: 'agy-stream-json',
      continuationKey: 'agy',
      transport: 'stdio',
      capabilities: () => caps,
      async open(openOpts) {
        seenOpenEnvs.push({ ...(openOpts.env ?? {}) });
        const observers = new Set<(rec: RawRecord) => void>();
        let seq = 0;
        const emit = (rec: Omit<Extract<RawRecord, { kind: 'frame' }>, 'seq' | 'receivedAt'>) => {
          const full = { ...rec, seq: ++seq, receivedAt: Date.now() } as RawRecord;
          for (const ob of [...observers]) ob(full);
        };
        const spi: HarnessSessionSpi & { setTurnEnv: (env: NodeJS.ProcessEnv) => void } = {
          driverId: 'agy-stream-json',
          externalSessionId: 'b1-b3-sid',
          capabilities: caps,
          pid: 61616,
          setTurnEnv(nextEnv: NodeJS.ProcessEnv) {
            seenSetTurnEnvs.push({ ...nextEnv });
          },
          async prompt(input) {
            promptNum += 1;
            const n = promptNum;
            setTimeout(() => {
              if (n >= 2) {
                // Inject stale Turn 1 postResultExit & mismatched-inputId turn_ended frames BEFORE our turn_started!
                emit({
                  kind: 'frame',
                  sessionId: 'b1-b3-sid',
                  agentPath: [],
                  frameType: 'stream-json/turn_ended',
                  native: { exitCode: null, signal: 'SIGTERM', postResultExit: true, inputId: 'stale-turn-1' },
                  events: [{ type: 'turn_ended', outcome: 'failed', failure: { kind: 'runtime_exited', message: 'prior teardown', retryable: false } }],
                });
              }
              emit({
                kind: 'frame',
                sessionId: 'b1-b3-sid',
                agentPath: [],
                frameType: 'stream-json/turn_started',
                native: { pid: 61616 },
                events: [{ type: 'turn_started', inputId: input.inputId }],
              });
              emit({
                kind: 'frame',
                sessionId: 'b1-b3-sid',
                agentPath: [],
                frameType: 'agy/result',
                native: { type: 'result' },
                events: [{ type: 'turn_ended', outcome: 'completed', finalText: `ok-${n}` }],
              });
            }, 10);
            return { ok: true, requestId: input.inputId };
          },
          async queue(input) { return { ok: true, requestId: input.inputId }; },
          async abort() { return { ok: true, requestId: 'ab' }; },
          setInteractionHandler() {},
          subscribeRaw(o) { observers.add(o); return () => observers.delete(o); },
          records() { return []; },
          async dispose() {},
        };
        return spi;
      },
    };
    const registry = new HarnessDriverRegistry();
    registry.register(driver);

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-b1-b3', kind: 'worker', name: 'B1B3', status: 'idle', model: 'delegate:agy', workDir, budgetCents: 1000 },
      });
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = ro.actors.get('w-b1-b3')!;
        const makeDirectInput = (turnId: string, leaseEpoch: number, warmHandle: ReturnType<typeof lifecycle.getLiveSessionHandle>) => {
          const wd = createTurnWatchdog({ setupTimeoutMs: 5_000, idleNoOutputTimeoutMs: 5_000, activeToolGraceMs: 5_000, cancelGraceMs: 100, hardTurnTimeoutMs: 10_000 }, () => {});
          return {
            wd,
            input: {
              params: {
                actor,
                peekedInbox: [],
                store: ro,
                client: bc,
                tracesDir,
                sessionId: `s-${turnId}`,
                turnId,
                leaseEpoch,
                reserveCents: 0,
                sealedCalls: [],
                readTraceBodies: 0,
                committedSeq: 0,
                turnAbort: new AbortController(),
                getInterrupted: () => ({ interrupted: false }),
                live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
              } as never,
              rawCli: 'agy',
              effectiveSandboxMode: 'workspace_write' as const,
              isReadOnly: false,
              workerLifecycle: lifecycle,
              reusableWarmHandle: warmHandle,
              wtInfo: { worktreeRoot: workDir, delegateCwd: workDir },
              env: { LEAF_KERNEL_SOCK: sockPath, LEAF_ROOT_TOKEN_SECRET: 'super-secret-root' },
              runtimeEnv: {},
              localRuntime: null,
              hasRootToken: false,
              rootTokenExpiresAtMs: null,
              resumeSid: warmHandle ? 'b1-b3-sid' : null,
              attemptPrompt: `prompt-${turnId}`,
              attemptStartedAt: Date.now(),
              watchdog: wd,
              watchdogTimedOutReason: () => null,
              registry: { resolve: () => driver },
              resolveSecurity: () => ({ sandboxMode: 'workspace_write' as const, permissionMode: 'full_access' as const }),
              onDelegateEvent: () => {},
            },
          };
        };

        // Turn 1: cold open with runner ctx proxy -> retains handle with leaseProxySocketPath
        lifecycle.beginTurn('w-b1-b3', { turnId: 'dd-t1', leaseEpoch: 1, worktreeRoot: workDir, driverId: 'agy', continuationKey: 'agy' });
        const t1 = makeDirectInput('dd-t1', 1, null);
        const out1 = await runDirectHarnessDelegateAttempt(t1.input);
        t1.wd.dispose();
        assert.equal(out1.result.exitCode, 0);
        assert.equal(out1.result.text, 'ok-1');
        assert.ok(out1.retainedSessionHandle?.leaseProxySocketPath, 'B3: delegate-direct must persist leaseProxySocketPath');
        await lifecycle.onTurnEnd('w-b1-b3', {
          turnId: 'dd-t1', leaseEpoch: 1, sessionId: 'b1-b3-sid', sessionHandle: out1.retainedSessionHandle, processExited: false,
        });

        // Turn 2: warm reuse -> receives stale Turn 1 postResultExit BEFORE turn_started, STILL succeeds + env sanitized!
        const begin2 = lifecycle.beginTurn('w-b1-b3', {
          turnId: 'dd-t2', leaseEpoch: 2, worktreeRoot: workDir, driverId: 'agy', continuationKey: 'agy',
          resumeSessionId: 'b1-b3-sid', requiresPerTurnLeaseEnv: true,
        });
        assert.equal(begin2.reusedWarmSession, true);
        const t2 = makeDirectInput('dd-t2', 2, begin2.sessionHandle);
        const out2 = await runDirectHarnessDelegateAttempt(t2.input);
        t2.wd.dispose();
        assert.equal(out2.result.exitCode, 0, 'B1: stale postResultExit before turn_started must NOT fail delegate-direct Turn 2');
        assert.equal(out2.result.text, 'ok-2');
        assert.equal(out2.retainedProcessExited, false, 'B1: stale postResultExit must NOT mark delegate-direct Turn 2 processExited');

        // Verify ALL openEnv and setTurnEnv calls preserved LEAF_CTX_PROXY_SOCK and stripped LEAF_KERNEL_SOCK + LEAF_ROOT_TOKEN_SECRET
        assert.equal(seenOpenEnvs.length, 1);
        assert.ok(seenOpenEnvs[0]!.LEAF_CTX_PROXY_SOCK);
        assert.equal(seenOpenEnvs[0]!.LEAF_KERNEL_SOCK, undefined);
        assert.equal(seenOpenEnvs[0]!.LEAF_ROOT_TOKEN_SECRET, undefined);
        assert.ok(seenSetTurnEnvs.length >= 2, 'must capture Turn 1 idle, Turn 2 warm, and Turn 2 idle setTurnEnv calls');
        for (const e of seenSetTurnEnvs) {
          assert.ok(e.LEAF_CTX_PROXY_SOCK, 'B3: delegate-direct setTurnEnv must preserve LEAF_CTX_PROXY_SOCK');
          assert.equal(e.LEAF_KERNEL_SOCK, undefined, 'B3: delegate-direct setTurnEnv must strip LEAF_KERNEL_SOCK');
          assert.equal(e.LEAF_ROOT_TOKEN_SECRET, undefined, 'B3: delegate-direct setTurnEnv must strip LEAF_ROOT_TOKEN_SECRET');
        }

        // Also verify executeNativeMode ignores stale postResultExit before turn_started on warm Turn 2!
        await lifecycle.evictSession('w-b1-b3', { turnId: 'dd-t2', leaseEpoch: 2 });
        promptNum = 0;
        const makeNativeTurn = async (turnId: string, leaseEpoch: number, resumeSid: string | null) => {
          const wd = createTurnWatchdog({ setupTimeoutMs: 5_000, idleNoOutputTimeoutMs: 5_000, activeToolGraceMs: 5_000, cancelGraceMs: 100, hardTurnTimeoutMs: 10_000 }, () => {});
          const si = createStepBoundaryInterruptController(100, () => {});
          try {
            return await executeNativeMode({
              params: {
                actor,
                peekedInbox: [],
                store: ro,
                client: bc,
                tracesDir,
                sessionId: `ns-${turnId}`,
                turnId,
                leaseEpoch,
                reserveCents: 0,
                sealedCalls: [],
                readTraceBodies: 0,
                committedSeq: 0,
                turnAbort: new AbortController(),
                getInterrupted: () => ({ interrupted: false }),
                live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
                harnessRegistry: registry,
                harnessDriverId: 'agy-stream-json',
              } as never,
              rawCli: 'agy',
              engine: 'pool:agy',
              driverId: 'agy-stream-json',
              workerLifecycle: lifecycle,
              cwd: workDir,
              env: { LEAF_KERNEL_SOCK: sockPath },
              localRuntime: null,
              resolvedModelRaw: 'agy/pro',
              resumeSessionId: resumeSid,
              prompt: '<leaf-system-context>hi</leaf-system-context>',
              buildFreshNativePrompt: () => '<leaf-system-context>hi</leaf-system-context>',
              timeoutMs: 5_000,
              watchdog: wd,
              stepInterrupt: si,
              toolKeys: createActiveToolKeyTracker(),
              stepCollector: createTurnStepCollector(),
              toolNameByCallId: new Map(),
              watchdogTimedOutReason: () => null,
            });
          } finally {
            wd.dispose();
            si.dispose();
          }
        };
        const n1 = await makeNativeTurn('nat-t1', 3, null);
        assert.equal(n1.exitCode, 0);
        const n2 = await makeNativeTurn('nat-t2', 4, 'b1-b3-sid');
        assert.equal(n2.exitCode, 0, 'B1: stale postResultExit before turn_started must NOT fail native Turn 2');
        assert.equal(n2.primaryText, 'ok-2');
      } finally {
        ro.close();
      }
    } finally {
      await lifecycle.shutdown();
      await bc.close();
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('B2: attachSessionHandle and interruptTurn enforce isStaleTurnGuard (active & post-completion) so Turn 1 cannot kill Turn 2 handle or disarm guards', async () => {
    const lifecycle = new PersistentWorkerLifecycleManager({ idleHibernationMs: 60_000 });
    let closed1 = 0;
    let closed2 = 0;
    let aborted2 = 0;
    const h1 = {
      driverId: 'agy', continuationKey: 'agy', runtimeId: null, worktreeRoot: '/tmp', externalSessionId: 'sid-1',
      isExited: () => false, abortTurn: () => {}, closeProcess: () => { closed1 += 1; },
    };
    const h2 = {
      driverId: 'agy', continuationKey: 'agy', runtimeId: null, worktreeRoot: '/tmp', externalSessionId: 'sid-2',
      isExited: () => false, abortTurn: () => { aborted2 += 1; }, closeProcess: () => { closed2 += 1; },
    };

    lifecycle.beginTurn('w-b2', { turnId: 't1', leaseEpoch: 1, worktreeRoot: '/tmp' });
    lifecycle.beginTurn('w-b2', { turnId: 't2', leaseEpoch: 2, worktreeRoot: '/tmp', forceFreshSession: true });
    lifecycle.attachSessionHandle('w-b2', h2, { turnId: 't2', leaseEpoch: 2 });

    // Stale Turn 1 attachSessionHandle MUST NOT replace/close Turn 2 handle, and MUST close its own orphan h1
    lifecycle.attachSessionHandle('w-b2', h1, { turnId: 't1', leaseEpoch: 1 });
    assert.equal(lifecycle.getLiveSessionHandle('w-b2'), h2, 'stale attachSessionHandle must NOT overwrite Turn 2 handle');
    assert.equal(closed2, 0, 'stale attachSessionHandle must NOT close Turn 2 handle');
    assert.equal(closed1, 1, 'stale attachSessionHandle must close orphaned stale handle h1');

    // Stale Turn 1 interruptTurn MUST NOT abort Turn 2, clear activeTurn, or disarm activeLeaseEpochByActor!
    const staleInt = await lifecycle.interruptTurn('w-b2', { turnId: 't1', leaseEpoch: 1 });
    assert.equal(staleInt.aborted, false);
    assert.equal(aborted2, 0, 'stale interruptTurn must NOT abort Turn 2 session');
    assert.equal(lifecycle.get('w-b2')?.activeTurn, true, 'stale interruptTurn must NOT clear activeTurn');
    assert.equal(lifecycle.get('w-b2')?.activeTurnId, 't2');

    // Finish Turn 2 cleanly
    await lifecycle.onTurnEnd('w-b2', { turnId: 't2', leaseEpoch: 2, sessionHandle: h2, sessionId: 'sid-2' });
    assert.equal(lifecycle.getLiveSessionHandle('w-b2'), h2);

    // Even AFTER Turn 2 finishes, a late stale Turn 1 evictSession / attachSessionHandle MUST still be blocked!
    const lateEvict = await lifecycle.evictSession('w-b2', { turnId: 't1', leaseEpoch: 1 });
    assert.equal(lateEvict, false, 'late stale evictSession after Turn 2 completion must NOT evict Turn 2 handle');
    assert.equal(closed2, 0);
    assert.equal(lifecycle.getLiveSessionHandle('w-b2'), h2);
    await lifecycle.shutdown();
  });

  it('B4 & #6: persists discarded Attempt 1 watermark when Attempt 2 fails without usage (normal + 429) and reconciles fallback estimated cost watermark without double-billing', async () => {
    const tmp = makeTmpDir('leaf-b4-m6-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bc = new BoundaryClient(sockPath);
    await bc.connect();

    try {
      // Part 1 (B4): Attempt 1 incurred cumulative spend on sid-A; Attempt 2 failed with 429 & NO usage while watermarkSessionId === 'sid-A'
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-b4', kind: 'worker', name: 'B4', status: 'idle', model: 'agy/pro', workDir: tmp, budgetCents: 1000 },
      });
      const acq1 = await bc.acquireTurn('w-b4', 't-b4-1');
      assert.ok(acq1.ok);
      const ro1 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = ro1.actors.get('w-b4')!;
        const stepInterrupt = createStepBoundaryInterruptController(100, () => {});
        await finalizeHarnessTurnExecution({
          params: {
            actor,
            peekedInbox: [{ seq: 1, targetActorId: 'w-b4', senderId: 'user', kind: 'input', payload: { text: 'go' }, createdAt: Date.now() }],
            store: ro1,
            client: bc,
            tracesDir,
            sessionId: 'b4-s1',
            turnId: 't-b4-1',
            leaseEpoch: acq1.leaseEpoch,
            reserveCents: 100,
            sealedCalls: [],
            readTraceBodies: 0,
            committedSeq: 0,
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
          } as never,
          isDelegate: false,
          isHandshake: false,
          env: {},
          rawCli: 'agy',
          engine: 'pool:agy',
          effectiveNativeRuntimeMode: 'agy-cli',
          targetContinuationKey: 'agy',
          turnIssueId: null,
          compactBoundary: 'genesis',
          compactSeq: 0,
          priorNative: null,
          pendingInboxPersist: [],
          pendingDrainSeqs: [1],
          nextViewPos: 1,
          actorSyncSeq: 0,
          localRuntime: null,
          runtimeLease: null,
          delegateExec: null,
          reservationId: 'res-b4-1',
          retryPolicy: resolveTurnRetryPolicy({}),
          currentAttempt: 1,
          runtimeChanged: false,
          resumeSessionId: 'sid-A',
          turnStartedAt: Date.now() - 10,
          timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() - 10 }),
          stepCollector: createTurnStepCollector(),
          stepInterrupt,
          watchdogTimedOutReason: null,
          execOutcome: {
            exitCode: 1,
            timedOut: false,
            aborted: false,
            durationMs: 10,
            primaryText: '',
            diagText: 'HTTP 429 RESOURCE_EXHAUSTED',
            stderr: 'HTTP 429 RESOURCE_EXHAUSTED',
            capturedSessionId: 'sid-A',
            usageOwnerSessionId: 'sid-A',
            usage: undefined, // Attempt 2 emitted NO usage!
            discardedAttemptUsages: [
              {
                attemptIndex: 1,
                usageOwnerSessionId: 'sid-A',
                usage: { inputTokens: 80_000, outputTokens: 2_000, costCents: 12, usageKind: 'cumulative_session' },
              },
            ],
            lastStepContextTokens: 0,
            sawStepUsage: false,
            accountFatal: null,
            endedByCtxPost: false,
            streamEventsCount: 0,
          },
          promptTruncations: [],
          drainedInboxSeqs: [],
          spilledTraceIds: [],
          committedSeq: 0,
          recordOutcome: async () => {},
          makeResult: (status, extra) => ({ status, ...extra } as never),
          onCommitted: () => {},
        });
        stepInterrupt.dispose();

        assert.equal(server.ledger.getActor('w-b4')?.spentCents, 12);
        const persistedWm = findPriorSessionCumulativeUsage(ro1, 'w-b4', 'sid-A');
        assert.ok(persistedWm, 'B4: Attempt 1 cumulative watermark on sid-A MUST be persisted on 429 when Attempt 2 has no usage');
        assert.equal(persistedWm.costCents, 12);
        assert.equal(persistedWm.inputTokens, 80_000);
      } finally {
        ro1.close();
      }

      // Part 2 (#6): Turn 1 bills fallback estimated costCents without explicit total_cost_usd;
      // Turn 2 reports explicit cumulative costCents -> subtracts Turn 1's estimated cost (zero double-billing!).
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-m6', kind: 'worker', name: 'M6', status: 'idle', model: 'agy/pro', workDir: tmp, budgetCents: 1000 },
      });
      const acqM6a = await bc.acquireTurn('w-m6', 't-m6-1');
      assert.ok(acqM6a.ok);
      const ro2 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = ro2.actors.get('w-m6')!;
        const si1 = createStepBoundaryInterruptController(100, () => {});
        await finalizeHarnessTurnExecution({
          params: {
            actor,
            peekedInbox: [],
            store: ro2,
            client: bc,
            tracesDir,
            sessionId: 'm6-s1',
            turnId: 't-m6-1',
            leaseEpoch: acqM6a.leaseEpoch,
            reserveCents: 100,
            sealedCalls: [],
            readTraceBodies: 0,
            committedSeq: 0,
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
          } as never,
          isDelegate: false,
          isHandshake: false,
          env: {},
          rawCli: 'agy',
          engine: 'pool:agy',
          effectiveNativeRuntimeMode: 'agy-cli',
          targetContinuationKey: 'agy',
          turnIssueId: null,
          compactBoundary: 'genesis',
          compactSeq: 0,
          priorNative: null,
          pendingInboxPersist: [],
          pendingDrainSeqs: [],
          nextViewPos: 1,
          actorSyncSeq: 0,
          localRuntime: null,
          runtimeLease: null,
          delegateExec: null,
          reservationId: 'res-m6-1',
          retryPolicy: resolveTurnRetryPolicy({}),
          currentAttempt: 1,
          runtimeChanged: false,
          resumeSessionId: null,
          turnStartedAt: Date.now() - 10,
          timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() - 10 }),
          stepCollector: createTurnStepCollector(),
          stepInterrupt: si1,
          watchdogTimedOutReason: null,
          execOutcome: {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            durationMs: 10,
            primaryText: 'turn 1 ok',
            diagText: '',
            stderr: '',
            capturedSessionId: 'sid-m6',
            usageOwnerSessionId: 'sid-m6',
            // NO costCents -> triggers fallback cost estimation!
            usage: { inputTokens: 100_000, outputTokens: 10_000, usageKind: 'cumulative_session' },
            lastStepContextTokens: 0,
            sawStepUsage: false,
            accountFatal: null,
            endedByCtxPost: false,
            streamEventsCount: 1,
          },
          promptTruncations: [],
          drainedInboxSeqs: [],
          spilledTraceIds: [],
          committedSeq: 0,
          recordOutcome: async () => {},
          makeResult: (status, extra) => ({ status, ...extra } as never),
          onCommitted: () => {},
        });
        si1.dispose();

        // Subscription CLI (rawCli='agy') without explicit total_cost_usd MUST NOT
        // pollute billed `actors.spent_cents` or `messages_meta.cost_cents`; equivalent USD
        // is tracked separately in `meta.subscriptionEstimatedCents` with `billingMode: 'subscription_estimated'`.
        const turn1Spent = server.ledger.getActor('w-m6')?.spentCents ?? 0;
        assert.equal(turn1Spent, 0, 'I3778: subscription CLI without explicit cost must NOT bill actors.spent_cents');
        const m6Asst = ro2.messages.listByActor('w-m6').find((m) => m.role === 'assistant');
        assert.equal(m6Asst?.costCents, 0);
        assert.equal(m6Asst?.meta?.billingMode, 'subscription_estimated');
        assert.ok(
          typeof m6Asst?.meta?.subscriptionEstimatedCents === 'number' && m6Asst.meta.subscriptionEstimatedCents > 0,
          'I3778: subscription CLI must record positive non-billed subscriptionEstimatedCents in meta',
        );
        const wm1 = findPriorSessionCumulativeUsage(ro2, 'w-m6', 'sid-m6');
        assert.equal(wm1?.costCents, undefined);

        // Legacy backward-compat (#6): older DB rows with `costEstimated: true` prior watermark
        // still reconcile cleanly when Turn 2 reports explicit cumulative cost (zero double-billing!).
        const legacyEstWm = {
          inputTokens: 100_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 110_000,
          costCents: 35,
          costEstimated: true as const,
        };
        const rec2 = reconcileCumulativeSessionUsage(
          { inputTokens: 150_000, outputTokens: 15_000, costCents: 40, usageKind: 'cumulative_session' },
          legacyEstWm,
          true,
        );
        assert.equal(rec2.deltaApplied, true);
        assert.equal(rec2.persistedUsage.costCents, 5, '#6: Turn 2 explicit cumulative cost must subtract legacy estimated prior');
        assert.equal(rec2.sessionCumulativeUsage?.costEstimated, undefined);

        // Turn 2 reporting explicit cumulative cost LOWER than legacy estimated prior
        // MUST NOT break monotonicity or double-bill!
        const recLower = reconcileCumulativeSessionUsage(
          { inputTokens: 150_000, outputTokens: 15_000, costCents: 34, usageKind: 'cumulative_session' },
          legacyEstWm,
          true,
        );
        assert.equal(recLower.deltaApplied, true, '#6: lower explicit cost vs estimated prior must stay monotonic');
        assert.equal(recLower.persistedUsage.costCents, 0);
        assert.equal(recLower.sessionCumulativeUsage?.costCents, 35);
      } finally {
        ro2.close();
      }
    } finally {
      await bc.close();
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('persists and replays multi-session durable ledger watermarks and stays backward compatible with legacy single-watermark entries', async () => {
    const tmp = makeTmpDir('leaf-p0-3-multi-wm-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bc = new BoundaryClient(sockPath);
    await bc.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-p03', kind: 'worker', name: 'P03', status: 'idle', model: 'agy/pro', workDir: tmp, budgetCents: 1000 },
      });
      const acq = await bc.acquireTurn('w-p03', 't-p03-1');
      assert.ok(acq.ok);

      // 1. Primary commit AND spend-only fallback both fail transiently -> falls through to durable ledger
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = ro.actors.get('w-p03')!;
        const failingClient = {
          socketPath: sockPath,
          isConnected: () => false,
          commitBoundary: async () => {
            throw new ProtocolError('CLOSED', 'simulated disconnect before commit');
          },
        };
        const si = createStepBoundaryInterruptController(100, () => {});
        await assert.rejects(
          () =>
            finalizeHarnessTurnExecution({
              params: {
                actor,
                peekedInbox: [{ seq: 1, targetActorId: 'w-p03', senderId: 'user', kind: 'input', payload: { text: 'go' }, createdAt: Date.now() }],
                store: ro,
                client: failingClient,
                tracesDir,
                dbPath,
                sessionId: 'p03-s1',
                turnId: 't-p03-1',
                leaseEpoch: acq.leaseEpoch,
                reserveCents: 100,
                sealedCalls: [],
                readTraceBodies: 0,
                committedSeq: 0,
                turnAbort: new AbortController(),
                getInterrupted: () => ({ interrupted: false }),
                live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
              } as never,
              isDelegate: false,
              isHandshake: false,
              env: {},
              rawCli: 'agy',
              engine: 'pool:agy',
              effectiveNativeRuntimeMode: 'agy-cli',
              targetContinuationKey: 'agy',
              turnIssueId: null,
              compactBoundary: 'genesis',
              compactSeq: 0,
              priorNative: null,
              pendingInboxPersist: [],
              pendingDrainSeqs: [1],
              nextViewPos: 1,
              actorSyncSeq: 0,
              localRuntime: null,
              runtimeLease: null,
              delegateExec: null,
              reservationId: 'res-p03-1',
              retryPolicy: resolveTurnRetryPolicy({}),
              currentAttempt: 1,
              runtimeChanged: false,
              resumeSessionId: 'sid-A',
              turnStartedAt: Date.now() - 10,
              timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() - 10 }),
              stepCollector: createTurnStepCollector(),
              stepInterrupt: si,
              watchdogTimedOutReason: null,
              execOutcome: {
                exitCode: 0,
                timedOut: false,
                aborted: false,
                durationMs: 10,
                primaryText: 'attempt 2 ok',
                diagText: '',
                stderr: '',
                capturedSessionId: 'sid-B',
                usageOwnerSessionId: 'sid-B',
                usage: { inputTokens: 200_000, outputTokens: 2_000, costCents: 17, usageKind: 'cumulative_session' },
                discardedAttemptUsages: [
                  {
                    attemptIndex: 1,
                    usageOwnerSessionId: 'sid-A',
                    usage: { inputTokens: 100_000, outputTokens: 1_000, costCents: 11, usageKind: 'cumulative_session' },
                  },
                ],
                lastStepContextTokens: 0,
                sawStepUsage: false,
                accountFatal: null,
                endedByCtxPost: false,
                streamEventsCount: 1,
              },
              promptTruncations: [],
              drainedInboxSeqs: [],
              spilledTraceIds: [],
              committedSeq: 0,
              recordOutcome: async () => {},
              makeResult: (status, extra) => ({ status, ...extra } as never),
              onCommitted: () => {},
            }),
          /simulated disconnect/,
        );
        si.dispose();

        // Verify durable ledger captured BOTH sid-A and sid-B watermarks and exact totalCostCents === sum(spendItems)
        const inspected = inspectUnconfirmedSpendLedger(dbPath);
        assert.equal(inspected.entries.length, 1);
        const rec = inspected.entries[0]!;
        assert.equal(rec.totalCostCents, 28);
        assert.equal(rec.spendItems.length, 2);
        assert.equal(rec.sessionWatermarks?.length, 2, 'P0-3: ledger entry must persist BOTH sid-A and sid-B watermarks');
        const wmBySid = new Map(rec.sessionWatermarks!.map((w) => [w.sessionId, w.usage]));
        assert.equal(wmBySid.get('sid-A')?.costCents, 11);
        assert.equal(wmBySid.get('sid-A')?.inputTokens, 100_000);
        assert.equal(wmBySid.get('sid-B')?.costCents, 17);
        assert.equal(wmBySid.get('sid-B')?.inputTokens, 200_000);

        // Also write a legacy single-watermark entry (NO sessionWatermarks field) directly on disk
        const legacyLedgerDir = inspected.ledgerDir;
        const legacyPath = path.join(legacyLedgerDir, 'legacy-single-wm.json');
        fs.writeFileSync(
          legacyPath,
          JSON.stringify({
            version: 1,
            recordedAt: Date.now(),
            source: 'harness',
            actorId: 'w-p03',
            sessionId: 'p03-legacy',
            turnId: 't-p03-legacy',
            leaseEpoch: 1,
            totalCostCents: 6,
            spendItems: [{ accountingId: 'acct:p03-legacy:main', kind: 'main', costCents: 6, inputTokens: 50_000, outputTokens: 500 }],
            usageOwnerSessionId: 'sid-legacy',
            sessionCumulativeUsage: {
              inputTokens: 50_000,
              outputTokens: 500,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalTokens: 50_500,
              costCents: 6,
            },
            error: 'legacy_err',
          }),
          'utf8',
        );

        // Replay both entries against live Kernel
        const replayRes = await replayUnconfirmedSpendLedger(bc, dbPath);
        assert.equal(replayRes.settled, 2);
        assert.equal(replayRes.remaining, 0);
        assert.deepEqual(replayRes.errors, []);
        assert.equal(server.ledger.getActor('w-p03')?.spentCents, 34, '28c multi-session + 6c legacy');

        // Verify ALL THREE session watermarks (sid-A, sid-B, sid-legacy) exist in Kernel store!
        const wmA = findPriorSessionCumulativeUsage(ro, 'w-p03', 'sid-A');
        const wmB = findPriorSessionCumulativeUsage(ro, 'w-p03', 'sid-B');
        const wmLegacy = findPriorSessionCumulativeUsage(ro, 'w-p03', 'sid-legacy');
        assert.equal(wmA?.costCents, 11, 'P0-3: sid-A watermark must survive durable ledger replay');
        assert.equal(wmA?.inputTokens, 100_000);
        assert.equal(wmB?.costCents, 17, 'P0-3: sid-B watermark must survive durable ledger replay');
        assert.equal(wmB?.inputTokens, 200_000);
        assert.equal(wmLegacy?.costCents, 6, 'P0-3: legacy single-watermark entry must stay backward compatible');
        assert.equal(wmLegacy?.inputTokens, 50_000);

        // Next cumulative reuse on sid-A reporting 15c total must bill ONLY 4c delta (zero double-billing!)
        const nextA = reconcileCumulativeSessionUsage(
          { inputTokens: 130_000, outputTokens: 1_500, costCents: 15, usageKind: 'cumulative_session' },
          wmA,
          true,
        );
        assert.equal(nextA.deltaApplied, true);
        assert.equal(nextA.persistedUsage.costCents, 4);

        // Malformed sessionWatermarks must fail closed on write
        const badWm = recordUnconfirmedSpendLedger(dbPath, {
          source: 'harness',
          actorId: 'w-p03',
          sessionId: 's-bad',
          turnId: 't-bad',
          totalCostCents: 5,
          spendItems: [{ accountingId: 'acct-bad-wm', kind: 'main', costCents: 5 }],
          sessionWatermarks: [{ sessionId: '', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2 } }],
          error: 'err',
        });
        assert.equal(badWm.persisted, false);
      } finally {
        ro.close();
      }
    } finally {
      await bc.close();
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('throwing retry or prompt rebuild preserves Attempt 1 billable usage and watermark in both native and delegate modes', async () => {
    const tmp = makeTmpDir('leaf-p0-4-throw-retry-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    const caps: HarnessCapabilities = {
      transport: 'stdio',
      supportsPersistentSession: false,
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'none',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      attribution: 'attributed',
      queue: { durable: false },
      refusedOptions: {},
    };

    let nativeOpenCall = 0;
    const throwingRetryDriver: HarnessDriver = {
      async probe() { return { driverId: this.id, transport: this.transport, available: true }; },
      id: 'agy-stream-json',
      continuationKey: 'agy',
      transport: 'stdio',
      capabilities: () => caps,
      async open() {
        const myCall = ++nativeOpenCall;
        const observers = new Set<(rec: RawRecord) => void>();
        let seq = 0;
        const emit = (rec: Omit<Extract<RawRecord, { kind: 'frame' }>, 'seq' | 'receivedAt'>) => {
          const full = { ...rec, seq: ++seq, receivedAt: Date.now() } as RawRecord;
          for (const ob of [...observers]) ob(full);
        };
        const extSid =
          myCall === 1
            ? 'nat-sid-1'
            : myCall === 2
              ? 'nat-sid-mismatch'
              : myCall === 3
                ? 'nat-sid-retry-throw'
                : 'nat-sid-throw-after-usage';
        const spi: HarnessSessionSpi = {
          driverId: 'agy-stream-json',
          externalSessionId: extSid,
          capabilities: caps,
          async prompt(input) {
            if (myCall === 3) {
              throw new Error('native_retry_prompt_exploded');
            }
            if (myCall === 4) {
              emit({
                kind: 'frame',
                sessionId: extSid,
                agentPath: [],
                frameType: 'agy/session',
                events: [{ type: 'session_opened', resumed: false, externalSessionId: extSid }],
                native: {},
              });
              emit({
                kind: 'frame',
                sessionId: extSid,
                agentPath: [],
                frameType: 'agy/usage',
                events: [
                  {
                    type: 'usage_updated',
                    usageKind: 'cumulative_session',
                    usage: {
                      inputTokens: 30_000,
                      outputTokens: 600,
                      totalTokens: 30_600,
                      costCents: 13,
                    },
                  },
                ],
                native: {},
              });
              throw new Error('native_mid_attempt_usage_boom');
            }
            emit({
              kind: 'frame',
              sessionId: extSid,
              agentPath: [],
              frameType: 'agy/session',
              events: [{ type: 'session_opened', resumed: false, externalSessionId: extSid }],
              native: {},
            });
            emit({
              kind: 'frame',
              sessionId: extSid,
              agentPath: [],
              frameType: 'agy/result',
              events: [
                {
                  type: 'usage_updated',
                  usageKind: 'cumulative_session',
                  usage: {
                    inputTokens: myCall === 1 ? 10_000 : 25_000,
                    outputTokens: 500,
                    totalTokens: myCall === 1 ? 10_500 : 25_500,
                    costCents: myCall === 1 ? 5 : 11,
                  },
                },
                { type: 'turn_ended', outcome: 'completed', finalText: `call-${myCall}` },
              ],
              native: {},
            });
            return { ok: true, requestId: input.inputId };
          },
          async queue(input) { return { ok: true, requestId: input.inputId }; },
          async abort() { return { ok: true, requestId: 'ab' }; },
          setInteractionHandler() {},
          subscribeRaw(o) { observers.add(o); return () => observers.delete(o); },
          records() { return []; },
          async dispose() {},
        };
        return spi;
      },
    };
    const registry = new HarnessDriverRegistry();
    registry.register(throwingRetryDriver);

    let delCall = 0;
    const throwingRetryDelegate: DelegateExecutor = {
      async runDelegate() {
        delCall += 1;
        if (delCall === 1) {
          return {
            exitCode: 0,
            text: 'del turn 1',
            externalSessionId: 'del-sid-1',
            usage: { inputTokens: 10_000, outputTokens: 200, costCents: 4, usageKind: 'cumulative_session' },
          };
        }
        if (delCall === 2) {
          // Turn 2 Attempt 1: silent resume mismatch with 9c billable spend, 0 tool calls
          return {
            exitCode: 0,
            text: 'del stale mismatch',
            externalSessionId: 'del-sid-mismatch',
            usage: { inputTokens: 40_000, outputTokens: 400, costCents: 9, usageKind: 'cumulative_session' },
          };
        }
        // Turn 2 Attempt 2 throws!
        throw new Error('delegate_retry_execd_boom');
      },
    };

    try {
      const settingsPath = path.join(tmp, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

      // Part 1: Native mode throwing retry
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-p04-nat', kind: 'worker', name: 'P04Nat', status: 'idle', model: 'agy/pro', workDir, budgetCents: 1000 },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-p04-nat', senderId: 'user', kind: 'input', payload: { text: 't1' } },
      });
      const nr1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, settingsPath,
        actorId: 'w-p04-nat', sessionId: 'p04n-1', turnId: 't-p04n-1',
        harnessRegistry: registry, harnessDriverId: 'agy-stream-json',
      });
      assert.equal(nr1.status, 'completed');
      assert.equal(server.ledger.getActor('w-p04-nat')?.spentCents, 5);

      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-p04-nat', senderId: 'user', kind: 'input', payload: { text: 't2' } },
      });
      const nr2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, settingsPath,
        actorId: 'w-p04-nat', sessionId: 'p04n-2', turnId: 't-p04n-2',
        harnessRegistry: registry, harnessDriverId: 'agy-stream-json',
        retryMaxAttempts: 1,
      });
      assert.equal(nr2.status, 'failed');
      assert.equal(server.ledger.getActor('w-p04-nat')?.spentCents, 16, 'P0-4 native: Attempt 1 (11c) MUST be billed even when Attempt 2 throws');
      const natSpendRows = db.raw
        .prepare(`SELECT accounting_id, kind, cost_cents FROM provider_spend_accounting WHERE actor_id = 'w-p04-nat' ORDER BY accounting_id ASC`)
        .all() as Array<{ accounting_id: string; kind: string; cost_cents: number }>;
      assert.ok(natSpendRows.some((r) => r.accounting_id.endsWith(':a1') && r.kind === 'discarded_stale' && r.cost_cents === 11));

      // Part 2: Delegate mode throwing retry
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-p04-del', kind: 'worker', name: 'P04Del', status: 'idle', model: 'delegate:agy', workDir, budgetCents: 1000 },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-p04-del', senderId: 'user', kind: 'input', payload: { text: 'd1' } },
      });
      const dr1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath,
        actorId: 'w-p04-del', sessionId: 'p04d-1', turnId: 't-p04d-1',
        delegateExecutor: throwingRetryDelegate, requireSandboxedDelegate: true,
      });
      assert.equal(dr1.status, 'completed');
      assert.equal(server.ledger.getActor('w-p04-del')?.spentCents, 4);

      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-p04-del', senderId: 'user', kind: 'input', payload: { text: 'd2' } },
      });
      const dr2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath,
        actorId: 'w-p04-del', sessionId: 'p04d-2', turnId: 't-p04d-2',
        delegateExecutor: throwingRetryDelegate, requireSandboxedDelegate: true,
        retryMaxAttempts: 1,
      });
      assert.equal(dr2.status, 'failed');
      assert.equal(server.ledger.getActor('w-p04-del')?.spentCents, 13, 'P0-4 delegate: Attempt 1 (9c) MUST be billed even when Attempt 2 throws');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const natWm = findPriorSessionCumulativeUsage(ro, 'w-p04-nat', 'nat-sid-mismatch');
        assert.equal(natWm?.costCents, 11, 'P0-4 native: Attempt 1 cumulative watermark must be persisted');
        const delWm = findPriorSessionCumulativeUsage(ro, 'w-p04-del', 'del-sid-mismatch');
        assert.equal(delWm?.costCents, 9, 'P0-4 delegate: Attempt 1 cumulative watermark must be persisted');

        // Part 3: Direct executeNativeMode throwing during buildFreshNativePrompt attaches discardedAttemptUsages onto thrown Error + shared collector
        nativeOpenCall = 1; // Next open() is call #2 -> emits nat-sid-mismatch with 11c
        const collector: DiscardedAttemptUsage[] = [];
        const wd = createTurnWatchdog({ setupTimeoutMs: 5_000, idleNoOutputTimeoutMs: 5_000, activeToolGraceMs: 5_000, cancelGraceMs: 100, hardTurnTimeoutMs: 10_000 }, () => {});
        const si = createStepBoundaryInterruptController(100, () => {});
        const bc = new BoundaryClient(sockPath);
        await bc.connect();
        try {
          let caughtErr: unknown = null;
          try {
            await executeNativeMode({
              params: {
                actor: ro.actors.get('w-p04-nat')!,
                peekedInbox: [],
                store: ro,
                client: bc,
                tracesDir,
                sessionId: 'p04-direct',
                turnId: 't-p04-direct',
                leaseEpoch: 1,
                reserveCents: 0,
                sealedCalls: [],
                readTraceBodies: 0,
                committedSeq: 0,
                turnAbort: new AbortController(),
                getInterrupted: () => ({ interrupted: false }),
                live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
                harnessRegistry: registry,
                harnessDriverId: 'agy-stream-json',
              } as never,
              rawCli: 'agy',
              engine: 'pool:agy',
              driverId: 'agy-stream-json',
              cwd: workDir,
              env: {},
              localRuntime: null,
              resolvedModelRaw: 'agy/pro',
              resumeSessionId: 'nat-sid-1',
              prompt: 'follow-up prompt without system context',
              buildFreshNativePrompt: () => {
                throw new Error('prompt_rebuild_boom');
              },
              timeoutMs: 5_000,
              watchdog: wd,
              stepInterrupt: si,
              toolKeys: createActiveToolKeyTracker(),
              stepCollector: createTurnStepCollector(),
              toolNameByCallId: new Map(),
              watchdogTimedOutReason: () => null,
              discardedAttemptUsages: collector,
            });
          } catch (err) {
            caughtErr = err;
          }
          assert.ok(caughtErr instanceof Error && caughtErr.message.includes('prompt_rebuild_boom'));
          assert.equal(collector.length, 1);
          assert.equal(collector[0]?.usage.costCents, 11);
          assert.equal(collector[0]?.usageOwnerSessionId, 'nat-sid-mismatch');
          const fromErr = getDiscardedAttemptUsagesFromError(caughtErr);
          assert.equal(fromErr.length, 1);
          assert.equal(fromErr[0]?.usage.costCents, 11);

          // Part 4: Direct executeNativeMode throwing AFTER usage is populated in an unreturned attempt
          // must invoke recordDiscardedAttemptUsage cleanly from catch (no ReferenceError), preserve original error,
          // and attach the unreturned attempt's usage to both collector and thrown error.
          nativeOpenCall = 3; // Next open() is call #4 -> emits nat-sid-throw-after-usage with 13c then throws
          const collector2: DiscardedAttemptUsage[] = [];
          let caughtErr2: unknown = null;
          try {
            await executeNativeMode({
              params: {
                actor: ro.actors.get('w-p04-nat')!,
                peekedInbox: [],
                store: ro,
                client: bc,
                tracesDir,
                sessionId: 'p04-direct-throw-usage',
                turnId: 't-p04-direct-throw-usage',
                leaseEpoch: 1,
                reserveCents: 0,
                sealedCalls: [],
                readTraceBodies: 0,
                committedSeq: 0,
                turnAbort: new AbortController(),
                getInterrupted: () => ({ interrupted: false }),
                live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
                harnessRegistry: registry,
                harnessDriverId: 'agy-stream-json',
              } as never,
              rawCli: 'agy',
              engine: 'pool:agy',
              driverId: 'agy-stream-json',
              cwd: workDir,
              env: {},
              localRuntime: null,
              resolvedModelRaw: 'agy/pro',
              resumeSessionId: null,
              prompt: 'fresh prompt',
              buildFreshNativePrompt: () => 'fresh prompt',
              timeoutMs: 5_000,
              watchdog: wd,
              stepInterrupt: si,
              toolKeys: createActiveToolKeyTracker(),
              stepCollector: createTurnStepCollector(),
              toolNameByCallId: new Map(),
              watchdogTimedOutReason: () => null,
              discardedAttemptUsages: collector2,
            });
          } catch (err) {
            caughtErr2 = err;
          }
          assert.ok(
            caughtErr2 instanceof Error && caughtErr2.message.includes('native_mid_attempt_usage_boom'),
            `I3757: expected original error (not ReferenceError), got: ${String(caughtErr2)}`,
          );
          assert.equal(collector2.length, 1);
          assert.equal(collector2[0]?.usage.costCents, 13);
          assert.equal(collector2[0]?.usageOwnerSessionId, 'nat-sid-throw-after-usage');
          const fromErr2 = getDiscardedAttemptUsagesFromError(caughtErr2);
          assert.equal(fromErr2.length, 1);
          assert.equal(fromErr2[0]?.usage.costCents, 13);
          assert.equal(fromErr2[0]?.usageOwnerSessionId, 'nat-sid-throw-after-usage');
        } finally {
          wd.dispose();
          si.dispose();
          await bc.close();
        }
      } finally {
        ro.close();
      }
    } finally {
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('spendReconciliationOnly fallback and durable ledger replay retry with messages: [] when older LKG kernel rejects watermark messages', async () => {
    const tmp = makeTmpDir('leaf-p1-12-lkg-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bc = new BoundaryClient(sockPath);
    await bc.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-p112', kind: 'worker', name: 'P112', status: 'idle', model: 'agy/pro', workDir: tmp, budgetCents: 1000 },
      });

      // Part 1: flushHarnessSpendFallback retries with messages: [] on LKG watermark rejection
      const fallbackSeenMessagesLengths: number[] = [];
      let primaryCommitFailedOnce = false;
      const lkgWrappedFallbackClient = Object.assign(Object.create(Object.getPrototypeOf(bc)), bc, {
        commitBoundary: async (payload: Record<string, unknown>) => {
          if (!primaryCommitFailedOnce && payload.spendReconciliationOnly !== true) {
            primaryCommitFailedOnce = true;
            throw new ProtocolError('TURN_NOT_OWNED', 'lease superseded before commit');
          }
          if (payload.spendReconciliationOnly === true) {
            const msgs = Array.isArray(payload.messages) ? payload.messages : [];
            fallbackSeenMessagesLengths.push(msgs.length);
            if (msgs.length > 0) {
              throw new ProtocolError(
                'INVALID_PARAMS',
                'Invalid spendReconciliationOnly boundary.commit for actor w-p112: must carry non-empty spendItems and zero execution side effects',
              );
            }
          }
          return bc.commitBoundary(payload as never);
        },
      });

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = ro.actors.get('w-p112')!;
        const si = createStepBoundaryInterruptController(100, () => {});
        const res = await finalizeHarnessTurnExecution({
          params: {
            actor,
            peekedInbox: [],
            store: ro,
            client: lkgWrappedFallbackClient,
            tracesDir,
            dbPath,
            sessionId: 'p112-s1',
            turnId: 't-p112-1',
            leaseEpoch: 1,
            reserveCents: 100,
            sealedCalls: [],
            readTraceBodies: 0,
            committedSeq: 0,
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
          } as never,
          isDelegate: false,
          isHandshake: false,
          env: {},
          rawCli: 'agy',
          engine: 'pool:agy',
          effectiveNativeRuntimeMode: 'agy-cli',
          targetContinuationKey: 'agy',
          turnIssueId: null,
          compactBoundary: 'genesis',
          compactSeq: 0,
          priorNative: null,
          pendingInboxPersist: [],
          pendingDrainSeqs: [],
          nextViewPos: 1,
          actorSyncSeq: 0,
          localRuntime: null,
          runtimeLease: null,
          delegateExec: null,
          reservationId: 'res-p112-1',
          retryPolicy: resolveTurnRetryPolicy({}),
          currentAttempt: 1,
          runtimeChanged: false,
          resumeSessionId: null,
          turnStartedAt: Date.now() - 10,
          timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() - 10 }),
          stepCollector: createTurnStepCollector(),
          stepInterrupt: si,
          watchdogTimedOutReason: null,
          execOutcome: {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            durationMs: 10,
            primaryText: 'done',
            diagText: '',
            stderr: '',
            capturedSessionId: 'sid-lkg-fb',
            usageOwnerSessionId: 'sid-lkg-fb',
            usage: { inputTokens: 80_000, outputTokens: 1_000, costCents: 14, usageKind: 'cumulative_session' },
            lastStepContextTokens: 0,
            sawStepUsage: false,
            accountFatal: null,
            endedByCtxPost: false,
            streamEventsCount: 1,
          },
          promptTruncations: [],
          drainedInboxSeqs: [],
          spilledTraceIds: [],
          committedSeq: 0,
          recordOutcome: async () => {},
          makeResult: (status, extra) => ({ status, ...extra } as never),
          onCommitted: () => {},
        });
        si.dispose();
        assert.equal(res.status, 'interrupted');
        assert.deepEqual(fallbackSeenMessagesLengths, [1, 0], 'P1-12 fallback: must try watermark messages first, then retry with messages: []');
        assert.equal(server.ledger.getActor('w-p112')?.spentCents, 14);
        assert.equal(inspectUnconfirmedSpendLedger(dbPath).entries.length, 0, 'P1-12 fallback: confirmed retry must NOT leave ledger entry');

        // Part 2: replayUnconfirmedSpendLedger retries with messages: [] on LKG watermark rejection
        const recRes = recordUnconfirmedSpendLedger(dbPath, {
          source: 'harness',
          actorId: 'w-p112',
          sessionId: 'p112-s2',
          turnId: 't-p112-2',
          leaseEpoch: 2,
          totalCostCents: 19,
          spendItems: [
            { accountingId: 'acct:p112:a1', kind: 'discarded_stale', costCents: 7, inputTokens: 10_000, outputTokens: 100 },
            { accountingId: 'acct:p112:main', kind: 'main', costCents: 12, inputTokens: 20_000, outputTokens: 200 },
          ],
          sessionWatermarks: [
            { sessionId: 'sid-lkg-1', usage: { inputTokens: 10_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10_100, costCents: 7 } },
            { sessionId: 'sid-lkg-2', usage: { inputTokens: 20_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 20_200, costCents: 12 } },
          ],
          error: 'offline',
        });
        assert.equal(recRes.persisted, true);

        const replaySeenMessagesLengths: number[] = [];
        const lkgReplayClient: Pick<BoundaryClient, 'commitBoundary' | 'isConnected'> = {
          isConnected: () => bc.isConnected(),
          commitBoundary: async (payload) => {
            const msgs = Array.isArray(payload.messages) ? payload.messages : [];
            replaySeenMessagesLengths.push(msgs.length);
            if (payload.spendReconciliationOnly === true && msgs.length > 0) {
              throw new ProtocolError('INVALID_PARAMS', 'spendReconciliationOnly cannot carry messages');
            }
            return bc.commitBoundary(payload);
          },
        };
        const replayRes = await replayUnconfirmedSpendLedger(lkgReplayClient, dbPath);
        assert.equal(replayRes.settled, 1);
        assert.equal(replayRes.remaining, 0);
        assert.deepEqual(replayRes.errors, []);
        assert.deepEqual(replaySeenMessagesLengths, [2, 0], 'P1-12 replay: must try all watermarks first, then retry with messages: []');
        assert.equal(server.ledger.getActor('w-p112')?.spentCents, 33, '14c fallback + 19c replay');
      } finally {
        ro.close();
      }
    } finally {
      await bc.close();
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('B2 (harness-delegate-executor.ts:574): passes turnId and leaseEpoch to workerLifecycle.interruptTurn so stale aborted Turn 1 cannot disrupt Turn 2', async () => {
    const tmp = makeTmpDir('leaf-b2-del-int-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bc = new BoundaryClient(sockPath);
    await bc.connect();

    const lifecycle = new PersistentWorkerLifecycleManager({ idleHibernationMs: 60_000 });
    let closed2 = 0;
    let aborted2 = 0;
    const h2 = {
      driverId: 'agy',
      continuationKey: 'agy',
      runtimeId: null,
      worktreeRoot: tmp,
      externalSessionId: 'del-turn2-sid',
      isExited: () => false,
      abortTurn: () => { aborted2 += 1; },
      closeProcess: () => { closed2 += 1; },
    };

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-b2-del', kind: 'worker', name: 'B2Del', status: 'idle', model: 'delegate:agy', workDir: tmp, budgetCents: 1000 },
      });
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = ro.actors.get('w-b2-del')!;
        const ac1 = new AbortController();
        const fakeDelegate: DelegateExecutor = {
          async runDelegate() {
            // While Turn 1 is executing, Turn 2 (epoch 2) supersedes Turn 1 on the same lifecycle manager!
            lifecycle.beginTurn('w-b2-del', {
              turnId: 'del-t2',
              leaseEpoch: 2,
              worktreeRoot: tmp,
              forceFreshSession: true,
            });
            lifecycle.attachSessionHandle('w-b2-del', h2, { turnId: 'del-t2', leaseEpoch: 2 });
            ac1.abort('turn_abort');
            return {
              exitCode: null,
              signal: 'SIGTERM',
              aborted: true,
              timedOut: false,
              text: '',
              stderr: '',
            };
          },
        };
        const wd = createTurnWatchdog({ setupTimeoutMs: 5_000, idleNoOutputTimeoutMs: 5_000, activeToolGraceMs: 5_000, cancelGraceMs: 100, hardTurnTimeoutMs: 10_000 }, () => {});
        const si = createStepBoundaryInterruptController(100, () => {});
        try {
          const out = await executeDelegateMode({
            params: {
              actor,
              peekedInbox: [],
              store: ro,
              client: bc,
              tracesDir,
              sessionId: 'del-b2-s1',
              turnId: 'del-t1',
              leaseEpoch: 1,
              reserveCents: 0,
              sealedCalls: [],
              readTraceBodies: 0,
              committedSeq: 0,
              turnAbort: ac1,
              getInterrupted: () => ({ interrupted: true, reason: 'user_input_interrupt' }),
              live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
            } as never,
            rawCli: 'agy',
            engine: 'delegate:agy',
            workerLifecycle: lifecycle,
            wtInfo: { worktreeRoot: tmp, delegateCwd: tmp },
            env: { LEAF_KERNEL_SOCK: sockPath },
            localRuntime: null,
            delegateExec: fakeDelegate,
            resumeSessionId: null,
            prompt: '<leaf-system-context>work</leaf-system-context>',
            timeoutMs: 5_000,
            watchdog: wd,
            stepInterrupt: si,
            toolKeys: createActiveToolKeyTracker(),
            stepCollector: createTurnStepCollector(),
            toolNameByCallId: new Map(),
            watchdogTimedOutReason: () => null,
          });
          assert.equal(out.aborted, true);
          // Turn 2's active turn, activeTurnId, and handle MUST remain completely untouched!
          assert.equal(aborted2, 0, 'B2: stale Turn 1 interruptTurn must NOT abort Turn 2 handle');
          assert.equal(closed2, 0, 'B2: stale Turn 1 must NOT close Turn 2 handle');
          assert.equal(lifecycle.get('w-b2-del')?.activeTurn, true, 'B2: stale Turn 1 interruptTurn must NOT clear Turn 2 activeTurn');
          assert.equal(lifecycle.get('w-b2-del')?.activeTurnId, 'del-t2');
          assert.equal(lifecycle.getLiveSessionHandle('w-b2-del'), h2);
        } finally {
          wd.dispose();
          si.dispose();
        }
      } finally {
        ro.close();
      }
    } finally {
      await lifecycle.shutdown();
      await bc.close();
      await kc.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
