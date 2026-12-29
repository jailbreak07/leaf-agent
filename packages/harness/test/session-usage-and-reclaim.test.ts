import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  AGY_STREAM_JSON_CAPABILITIES,
  AgyStreamJsonDriver,
  MockHarnessDriver,
  StreamJsonSessionSpi,
  addUsageSnapshots,
  classifyFailure,
  createClaudeStreamLineAdapter,
  createFoldCheckpointStore,
  createHarnessDriverRegistry,
  createHarnessSession,
  createInitialFoldedState,
  createInitialSteerCancelState,
  emptyUsageSnapshot,
  normalizeAgyUsage,
  parseAgyStreamLine,
  parseClaudeStreamLine,
  reduceHarnessEvent,
  reduceSteerCancel,
  subtractUsageSnapshots,
  type CancelReason,
  type DriverInstallation,
  type FoldedSessionState,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type ProcessSpawnRequest,
  type ProcessSpawner,
  type RawRecord,
  type RuntimeEventBody,
  type SpawnedProcessHandle,
} from '../src/index.ts';
import { createOarEventMapper, createSecretScrubber } from '../src/oar/oar-event-mapper.ts';
import { buildStandaloneBwrapCommand } from '../src/oar/sandbox-policy.ts';
import { createFakeSessionSpi } from './_test-helpers.ts';

function foldHarnessEvents(
  events: readonly HarnessEvent[],
  rootSessionId: string,
  initial?: FoldedSessionState,
): FoldedSessionState {
  if (initial) {
    return events.reduce((acc, ev) => reduceHarnessEvent(acc, ev, rootSessionId), initial);
  }
  const store = createFoldCheckpointStore(rootSessionId);
  for (const ev of events) store.applyEvent(ev);
  return store.snapshot().state;
}

function foldRawRecords(records: readonly RawRecord[], rootSessionId: string): FoldedSessionState {
  const store = createFoldCheckpointStore(rootSessionId);
  for (const rec of records) store.applyRecord(rec);
  return store.snapshot().state;
}

function makeFakeChild(pid = 77001) {
  const ee = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  const child = Object.assign(ee, {
    pid,
    stdin,
    stdout,
    stderr,
    get exitCode() { return exitCode; },
    get signalCode() { return signalCode; },
  }) as unknown as ChildProcess;
  return {
    ee,
    stdin,
    stdout,
    stderr,
    child,
    setExit(code: number | null, signal: NodeJS.Signals | null = null) {
      exitCode = code;
      signalCode = signal;
    },
  };
}

function makeFakeKernelSpi(overrides: Partial<HarnessCapabilities> = {}) {
  const fake = createFakeSessionSpi({
    driverId: 'fake-kernel',
    rootSessionId: 'root-1',
    externalSessionId: 'ext-1',
    capabilities: overrides,
  });
  return {
    spi: fake.spi,
    emitFrame: (events: readonly RuntimeEventBody[], sessionId = 'root-1') => fake.emitFrame(events, { sessionId }),
    emitRecord: fake.emitRecord,
    aborts: fake.calls.abort,
    prompts: fake.calls.prompt,
    nextSeq: fake.nextSeq,
  };
}

function makeHungCancelSpi(overrides: Partial<HarnessCapabilities> = {}) {
  const fake = createFakeSessionSpi({
    driverId: 'fake-hung-cancel',
    rootSessionId: 'root-hung',
    externalSessionId: 'ext-hung',
    capabilities: overrides,
  });
  return {
    spi: fake.spi,
    emitFrame: (events: readonly RuntimeEventBody[], sessionId = 'root-hung') => fake.emitFrame(events, { sessionId }),
    aborts: fake.calls.abort,
    prompts: fake.calls.prompt,
  };
}

function makeReclaimTestSpi(onAbort?: (reason: CancelReason) => void) {
  const fake = createFakeSessionSpi({
    driverId: 'fake-reclaim-spi',
    rootSessionId: 'root-reclaim',
    externalSessionId: 'ext-reclaim',
    onAbort: onAbort ? (reason) => { onAbort(reason); } : undefined,
  });
  return {
    spi: fake.spi,
    aborts: fake.calls.abort,
    emitFrame: (events: readonly RuntimeEventBody[]) => fake.emitFrame(events),
  };
}

function makeEvent(
  seq: number,
  body: RuntimeEventBody,
  scope?: { sessionId?: string; agentPath?: readonly string[] },
): HarnessEvent {
  return {
    ...body,
    sessionId: scope?.sessionId ?? 'root-sess',
    agentPath: scope?.agentPath ?? [],
    seq,
    receivedAt: 1_700_000_000_000 + seq,
  };
}

describe('@leaf/harness SPI usage fields & OpenAI cached_input_tokens non-double-counting', () => {
  it('does NOT double-count OpenAI/Codex cached_input_tokens or prompt_tokens_details.cached_tokens while preserving Anthropic additive semantics', () => {
    // OpenAI / Codex Responses wire shape: cached_input_tokens is a SUBSET of input_tokens
    const codexUsage = normalizeAgyUsage({
      input_tokens: 100_000,
      cached_input_tokens: 95_000,
      output_tokens: 500,
    });
    assert.deepEqual(codexUsage, {
      inputTokens: 100_000,
      outputTokens: 500,
      cacheReadTokens: 95_000,
      contextTokens: 100_000,
      totalTokens: 100_500,
    });

    // OpenAI Chat Completions wire shape: prompt_tokens_details.cached_tokens + completion_tokens_details.reasoning_tokens
    // Both cached_tokens (subset of prompt_tokens) AND reasoning_tokens (subset of completion_tokens) must NOT double-count!
    const openaiChat = normalizeAgyUsage({
      prompt_tokens: 80_000,
      completion_tokens: 300,
      prompt_tokens_details: { cached_tokens: 70_000 },
      completion_tokens_details: { reasoning_tokens: 100 },
    });
    assert.deepEqual(openaiChat, {
      inputTokens: 80_000,
      outputTokens: 300,
      thinkingTokens: 100,
      cacheReadTokens: 70_000,
      contextTokens: 80_000,
      totalTokens: 80_300,
    });

    // OpenAI Responses / Chat with reasoning_tokens ONLY (no cached_tokens): still must NOT double-count reasoning_tokens
    const openaiReasoningOnly = normalizeAgyUsage({
      input_tokens: 50_000,
      output_tokens: 400,
      output_tokens_details: { reasoning_tokens: 250 },
    });
    assert.deepEqual(openaiReasoningOnly, {
      inputTokens: 50_000,
      outputTokens: 400,
      thinkingTokens: 250,
      contextTokens: 50_000,
      totalTokens: 50_400,
    });

    // Anthropic additive convention: cache_read_input_tokens + cache_creation_input_tokens are disjoint from input_tokens
    const anthropicUsage = normalizeAgyUsage({
      input_tokens: 2_128,
      cache_read_input_tokens: 7_357,
      cache_creation_input_tokens: 500,
      output_tokens: 100,
    });
    assert.deepEqual(anthropicUsage, {
      inputTokens: 2_128,
      outputTokens: 100,
      cacheReadTokens: 7_357,
      cacheWriteTokens: 500,
      contextTokens: 9_985,
      totalTokens: 10_085,
    });

    // Explicit cacheSemantics override works deterministically
    const forcedSubset = normalizeAgyUsage(
      { input_tokens: 50_000, cache_read_tokens: 40_000, output_tokens: 200 },
      undefined,
      { cacheSemantics: 'subset', usageKind: 'turn_total' },
    );
    assert.equal(forcedSubset?.contextTokens, 50_000);
    assert.equal(forcedSubset?.totalTokens, 50_200);
    assert.equal(forcedSubset?.usageKind, 'turn_total');
  });

  it('emits explicit usageKind on parseAgyStreamLine and folds cumulative_session without double-summing', () => {
    const stepLine = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'agent_response',
          text_delta: 'hi',
          usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 50 },
        },
      }),
    );
    const stepUsageEv = stepLine.events.find((e) => e.type === 'usage_updated');
    assert.ok(stepUsageEv && stepUsageEv.type === 'usage_updated');
    assert.equal(stepUsageEv.usageKind, 'step');
    assert.equal(stepUsageEv.contextTokens, 10_000);

    const resLine = parseAgyStreamLine(
      JSON.stringify({
        event: 'result',
        result: {
          response: 'done',
          usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 50 },
        },
      }),
    );
    const resUsageEv = resLine.events.find((e) => e.type === 'usage_updated');
    assert.ok(resUsageEv && resUsageEv.type === 'usage_updated');
    assert.equal(resUsageEv.usageKind, 'turn_total');
    assert.equal(resUsageEv.contextTokens, 10_000);

    // foldHarnessEvents with cumulative_session replaces instead of adding cumulative snapshots
    const folded = foldHarnessEvents(
      [
        makeEvent(1, {
          type: 'usage_updated',
          usageKind: 'cumulative_session',
          usage: { inputTokens: 12_000, outputTokens: 200, contextTokens: 12_000, totalTokens: 12_200 },
          contextTokens: 12_000,
          contextWindow: 200_000,
        }),
        makeEvent(2, {
          type: 'usage_updated',
          usageKind: 'cumulative_session',
          usage: { inputTokens: 25_000, outputTokens: 500, contextTokens: 15_000, totalTokens: 25_500 },
          contextTokens: 15_000,
          contextWindow: 200_000,
        }),
      ],
      'root-sess',
    );
    assert.equal(folded.usage.root.inputTokens, 25_000);
    assert.equal(folded.usage.root.outputTokens, 500);
    assert.equal(folded.contextUsage?.used, 15_000);
  });

  it('folds step -> turn_total without 2x inflation across single and multi-turn streams (P1-2a)', () => {
    const folded = foldHarnessEvents(
      [
        makeEvent(1, { type: 'turn_started', inputId: 't1' }),
        makeEvent(2, {
          type: 'usage_updated',
          usageKind: 'step',
          usage: { inputTokens: 1_000, outputTokens: 50, cacheReadTokens: 4_000, contextTokens: 5_000, totalTokens: 5_050 },
          contextTokens: 5_000,
        }),
        makeEvent(3, {
          type: 'usage_updated',
          usageKind: 'step',
          usage: { inputTokens: 1_500, outputTokens: 75, cacheReadTokens: 4_500, contextTokens: 6_000, totalTokens: 6_075 },
          contextTokens: 6_000,
        }),
        makeEvent(4, {
          type: 'usage_updated',
          usageKind: 'turn_total',
          usage: { inputTokens: 2_500, outputTokens: 125, cacheReadTokens: 8_500, contextTokens: 6_000, totalTokens: 11_125, costCents: 4 },
          contextTokens: 6_000,
        }),
        makeEvent(5, { type: 'turn_ended', outcome: 'completed' }),
        makeEvent(6, { type: 'turn_started', inputId: 't2' }),
        makeEvent(7, {
          type: 'usage_updated',
          usageKind: 'step',
          usage: { inputTokens: 2_000, outputTokens: 100, contextTokens: 2_000, totalTokens: 2_100 },
          contextTokens: 2_000,
        }),
        makeEvent(8, {
          type: 'usage_updated',
          usageKind: 'turn_total',
          usage: { inputTokens: 2_000, outputTokens: 100, contextTokens: 2_000, totalTokens: 2_100, costCents: 3 },
          contextTokens: 2_000,
        }),
        makeEvent(9, { type: 'turn_ended', outcome: 'completed' }),
      ],
      'root-sess',
    );
    assert.equal(folded.usage.root.inputTokens, 4_500);
    assert.equal(folded.usage.root.outputTokens, 225);
    assert.equal(folded.usage.root.cacheReadTokens, 8_500);
    assert.equal(folded.usage.root.totalTokens, 13_225);
    assert.equal(folded.usage.root.costCents, 7);
    assert.equal(folded.usage.withChildren.inputTokens, 4_500);
  });

  it('preserves root + child withChildren and omitted optional fields under cumulative_session (P1-2b)', () => {
    const folded = foldHarnessEvents(
      [
        makeEvent(1, {
          type: 'usage_updated',
          usageKind: 'cumulative_session',
          usage: { inputTokens: 12_000, outputTokens: 200, costCents: 15, contextTokens: 12_000, totalTokens: 12_200 },
          contextTokens: 12_000,
          contextWindow: 200_000,
        }),
        makeEvent(
          2,
          {
            type: 'usage_updated',
            usageKind: 'step',
            usage: { inputTokens: 3_000, outputTokens: 100, costCents: 5, totalTokens: 3_100 },
          },
          { sessionId: 'child-sess', agentPath: ['child-1'] },
        ),
        // Root cumulative_session #2 intentionally omits costCents and totalTokens
        makeEvent(3, {
          type: 'usage_updated',
          usageKind: 'cumulative_session',
          usage: { inputTokens: 25_000, outputTokens: 500, contextTokens: 15_000 },
          contextTokens: 15_000,
        }),
      ],
      'root-sess',
    );
    assert.equal(folded.usage.root.inputTokens, 25_000);
    assert.equal(folded.usage.root.outputTokens, 500);
    assert.equal(folded.usage.root.costCents, 15, 'omitted costCents must be preserved');
    assert.equal(folded.usage.root.totalTokens, 25_500, 'omitted totalTokens must be computed accurately');
    assert.equal(folded.usage.root.contextTokens, 15_000);
    assert.equal(folded.usage.withChildren.inputTokens, 28_000, 'child usage must NOT be wiped by root cumulative_session');
    assert.equal(folded.usage.withChildren.outputTokens, 600);
    assert.equal(folded.usage.withChildren.costCents, 20);
    assert.equal(folded.usage.withChildren.totalTokens, 28_600);

    // Child cumulative_session must NOT wipe root usage either
    const withChildCum = foldHarnessEvents(
      [
        makeEvent(
          4,
          {
            type: 'usage_updated',
            usageKind: 'cumulative_session',
            usage: { inputTokens: 5_000, outputTokens: 200, costCents: 8, totalTokens: 5_200 },
          },
          { sessionId: 'child-sess', agentPath: ['child-1'] },
        ),
      ],
      'root-sess',
      folded,
    );
    assert.equal(withChildCum.usage.root.inputTokens, 25_000);
    assert.equal(withChildCum.usage.withChildren.inputTokens, 30_000);
    assert.equal(withChildCum.usage.withChildren.outputTokens, 700);
    assert.equal(withChildCum.usage.withChildren.costCents, 23);
    assert.equal(withChildCum.usage.withChildren.totalTokens, 30_700);
  });

  it('addUsageSnapshots does NOT 2x inflate totalTokens when delta has subset contextTokens and omits totalTokens (P1-2d)', () => {
    const merged = addUsageSnapshots(emptyUsageSnapshot(), {
      inputTokens: 120_000,
      outputTokens: 600,
      cacheReadTokens: 110_000,
      contextTokens: 120_000,
    });
    assert.equal(merged.totalTokens, 120_600, 'must preserve subset semantics instead of summing input + cacheRead');
    assert.equal(merged.contextTokens, 120_000);

    // Additive Anthropic snapshot with explicit contextTokens also computes accurately
    const additiveMerged = addUsageSnapshots(emptyUsageSnapshot(), {
      inputTokens: 2_128,
      outputTokens: 100,
      cacheReadTokens: 7_357,
      cacheWriteTokens: 500,
      contextTokens: 9_985,
    });
    assert.equal(additiveMerged.totalTokens, 10_085);
  });

  it('preserves thinkingTokens, cache tokens, and multi-step turn_total without 0-contextTokens pollution (P1-1R)', () => {
    // 1. Derived contextTokens = input + cacheRead + cacheWrite with omitted totalTokens must NOT drop thinkingTokens
    const withThinking = addUsageSnapshots(emptyUsageSnapshot(), {
      inputTokens: 1_000,
      cacheReadTokens: 1_500,
      cacheWriteTokens: 500,
      outputTokens: 200,
      thinkingTokens: 300,
      contextTokens: 3_000,
    });
    assert.equal(withThinking.totalTokens, 3_500, 'thinkingTokens must not be dropped when contextTokens is present');

    // 2. cumulative_session first frame omitting contextTokens/totalTokens must NOT drop cacheRead/cacheWrite/thinking
    const cumFirstFrame = foldHarnessEvents(
      [
        makeEvent(1, {
          type: 'usage_updated',
          usageKind: 'cumulative_session',
          usage: {
            inputTokens: 1_000,
            cacheReadTokens: 400,
            cacheWriteTokens: 100,
            outputTokens: 200,
            thinkingTokens: 100,
          },
        }),
      ],
      'root-sess',
    );
    assert.equal(cumFirstFrame.usage.root.totalTokens, 1_800, 'first cumulative_session frame must include cache and thinking tokens');
    assert.equal(cumFirstFrame.usage.root.contextTokens, undefined, 'must not inherit contextTokens=0 from emptyUsageSnapshot');

    // 3. step (no contextTokens) -> turn_total (no contextTokens/totalTokens) must NOT be polluted by 0
    const stepNoCtxToTurnTotal = foldHarnessEvents(
      [
        makeEvent(1, { type: 'turn_started', inputId: 't1' }),
        makeEvent(2, {
          type: 'usage_updated',
          usageKind: 'step',
          usage: { inputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 20, outputTokens: 100 },
        }),
        makeEvent(3, {
          type: 'usage_updated',
          usageKind: 'turn_total',
          usage: { inputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 20, outputTokens: 100 },
        }),
        makeEvent(4, { type: 'turn_ended', outcome: 'completed' }),
      ],
      'root-sess',
    );
    assert.equal(stepNoCtxToTurnTotal.usage.root.totalTokens, 720, 'turn_total must not be polluted by contextTokens=0');

    // 4. Multi-step additive turn: step1(ctx=1100) + step2(ctx=1300) -> turn_total(in=200, cr=2200, out=100, no total/ctx)
    const multiStepAdditive = foldHarnessEvents(
      [
        makeEvent(1, { type: 'turn_started', inputId: 't1' }),
        makeEvent(2, {
          type: 'usage_updated',
          usageKind: 'step',
          usage: { inputTokens: 100, cacheReadTokens: 1_000, outputTokens: 50, contextTokens: 1_100 },
          contextTokens: 1_100,
        }),
        makeEvent(3, {
          type: 'usage_updated',
          usageKind: 'step',
          usage: { inputTokens: 100, cacheReadTokens: 1_200, outputTokens: 50, contextTokens: 1_300 },
          contextTokens: 1_300,
        }),
        makeEvent(4, {
          type: 'usage_updated',
          usageKind: 'turn_total',
          usage: { inputTokens: 200, cacheReadTokens: 2_200, outputTokens: 100 },
        }),
        makeEvent(5, { type: 'turn_ended', outcome: 'completed' }),
      ],
      'root-sess',
    );
    assert.equal(
      multiStepAdditive.usage.root.totalTokens,
      2_500,
      'carried single-step contextTokens=1300 must not undercount multi-step additive turn_total to 1400',
    );
    assert.equal(multiStepAdditive.usage.root.contextTokens, 1_300, 'latest step contextTokens should still be preserved');
  });

  it('supports driver self-declared matchesModel/normalizeModel and orthogonal sandboxMode in HarnessDriverRegistry', async () => {
    const capturedOpenOpts: HarnessOpenOptions[] = [];
    const codexCaps: HarnessCapabilities = {
      transport: 'stdio',
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'cancel_resend',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      supportsNativeSandbox: true,
      attribution: 'none',
      queue: { durable: false },
      refusedOptions: {},
    };
    const stubCodexDriver: HarnessDriver = {
      id: 'oar-codex',
      transport: 'stdio',
      continuationKey: 'codex',
      matchesModel: (model) => model.trim().toLowerCase().startsWith('codex/'),
      normalizeModel: (model) => model.trim().replace(/^codex\//i, ''),
      probe: async (): Promise<DriverInstallation> => ({ driverId: 'oar-codex', transport: 'stdio', available: true }),
      capabilities: () => codexCaps,
      open: async (options): Promise<HarnessSessionSpi> => {
        capturedOpenOpts.push(options);
        return await new MockHarnessDriver().open({ ...options, model: 'mock/codex-stub' });
      },
    };

    const reg = createHarnessDriverRegistry({
      drivers: [{ driver: stubCodexDriver, aliases: ['codex', 'codex-cli'] }],
    });

    const resolvedByModel = reg.resolve({ model: 'codex/gpt-6.3-astra' });
    assert.equal(resolvedByModel?.id, 'oar-codex');
    assert.equal(resolvedByModel?.normalizeModel?.('codex/gpt-6.3-astra'), 'gpt-6.3-astra');

    const resolvedBySpec = reg.resolve('codex/gpt-6.3-astra');
    assert.equal(resolvedBySpec?.id, 'oar-codex');

    const agy = reg.require('agy') as AgyStreamJsonDriver;
    assert.equal(agy.matchesModel('agy/gemini-4-neon'), true);
    assert.equal(agy.matchesModel('codex/gpt-6.3-astra'), false);
    assert.equal(agy.normalizeModel('agy/gemini-4-neon'), 'gemini-4-neon');
    assert.equal(agy.capabilities({ driverId: agy.id, transport: 'stdio', available: true }).supportsNativeSandbox, false);

    const spi = await resolvedByModel!.open({
      cwd: process.cwd(),
      model: 'gpt-6.3-astra',
      sandboxMode: 'read_only',
      permissionMode: 'auto',
    });
    await spi.dispose();
    assert.equal(capturedOpenOpts[0]?.sandboxMode, 'read_only');
    assert.equal(capturedOpenOpts[0]?.permissionMode, 'auto');
  });
});

describe('session, failure, and usage hardening', () => {
  it('[P0-1] settles StreamJsonSessionSpi and fold-state to idle when prompt() is aborted mid-spawn', async () => {
    let resolveSpawn1!: (h: SpawnedProcessHandle) => void;
    let spawnCount = 0;
    const spawner: ProcessSpawner = {
      kind: 'local',
      spawn(): Promise<SpawnedProcessHandle> {
        spawnCount += 1;
        if (spawnCount === 1) {
          return new Promise<SpawnedProcessHandle>((resolve) => { resolveSpawn1 = resolve; });
        }
        const f = makeFakeChild(77002);
        f.stdin.on('data', () => {
          f.stdout.write(`${JSON.stringify({ event: 'result', result: { response: 'second ok' } })}\n`);
          f.setExit(0, null);
          f.stdout.end();
          f.stderr.end();
          f.ee.emit('exit', 0, null);
          f.ee.emit('close', 0, null);
        });
        return Promise.resolve({
          child: f.child,
          pid: 77002,
          effectiveCwd: process.cwd(),
          async killTree() {},
          async cleanup() {},
        });
      },
    };

    const spi = new StreamJsonSessionSpi({
      driverId: 'p0-1-test',
      capabilities: AGY_STREAM_JSON_CAPABILITIES,
      spawner,
      buildTurnSpawn: (ctx) => ({
        bin: 'fake-bin',
        args: [],
        cwd: process.cwd(),
        env: {},
        stdio: 'pipe-all',
        stdinPayload: `${ctx.input.text}\n`,
      }),
      createLineAdapter: () => ({ parseLine: (line, nowMs) => parseAgyStreamLine(line, { nowMs }) }),
    });
    const session = createHarnessSession(spi, { rootSessionId: 'p0-1-test' });

    // Start prompt #1; spawn() is in-flight
    const p1Promise = session.prompt({ inputId: 'in-spawn-1', text: 'first' });
    assert.equal(session.status().value.state, 'running');
    assert.equal(session.status().value.turnState, 'starting');

    // Abort while spawn() is still pending -> bumps abortGeneration and transitions fold-state to cancelling
    const abortRes = await session.abort('stop');
    assert.equal(abortRes.ok, true);
    assert.equal(session.status().value.turnState, 'cancelling');

    // Now spawn() resolves late
    const fake1 = makeFakeChild(77001);
    let killed = 0;
    let cleaned = 0;
    resolveSpawn1({
      child: fake1.child,
      pid: 77001,
      effectiveCwd: process.cwd(),
      async killTree() { killed += 1; },
      async cleanup() { cleaned += 1; },
    });

    const p1Outcome = await p1Promise;
    assert.equal(p1Outcome.ok, false);
    assert.equal(p1Outcome.code, 'cancelled');
    assert.equal(killed, 1);
    assert.equal(cleaned, 1);

    // Must have emitted response(rejected) AND turn_ended(cancelled) and settled lifecycle to idle!
    const recs = session.records();
    const rejResp = recs.find(
      (r) => r.kind === 'response' && r.requestId === 'in-spawn-1' && r.body.status === 'rejected',
    );
    assert.ok(rejResp && rejResp.kind === 'response' && rejResp.body.status === 'rejected');
    assert.equal(rejResp.body.code, 'unreachable');
    assert.equal(rejResp.body.failure?.kind, 'cancelled');

    const endFrame = recs.find(
      (r) => r.kind === 'frame' && r.frameType === 'stream-json/turn_ended' && r.events.some((e) => e.type === 'turn_ended' && e.outcome === 'cancelled'),
    );
    assert.ok(endFrame, 'stream-json/turn_ended(cancelled) frame must be emitted');

    assert.equal(session.status().value.state, 'idle');
    assert.equal(session.status().value.turnState, 'cancelled');
    assert.equal(session.status().value.phase, 'idle');

    // Session must NOT be wedged: prompt #2 runs and completes cleanly
    const turn2Done = new Promise<HarnessEvent>((resolve) => {
      const unsub = session.events((ev) => {
        if (ev.type === 'turn_ended') { unsub(); resolve(ev); }
      });
    });
    const d2 = await session.deliver({ inputId: 'in-spawn-2', text: 'second' });
    assert.deepEqual(d2, { landed: 'prompted', inputId: 'in-spawn-2' });
    const ev2 = await turn2Done;
    assert.equal(ev2.type, 'turn_ended');
    assert.equal(ev2.outcome, 'completed');
    assert.equal(session.status().value.state, 'idle');

    await session.dispose();
  });

  it('[P0-1] fold-state settles lifecycle to idle when root prompt receives response(rejected) in starting or cancelling', () => {
    const failObj = classifyFailure({ message: 'spawn failed' });
    const cancelObj = classifyFailure({ aborted: true, message: 'aborted' });

    // Rejected while starting -> idle / failed
    const startingFold = foldRawRecords(
      [
        {
          kind: 'request', sessionId: 'root', agentPath: [], seq: 1, receivedAt: 10,
          id: 'p1', direction: 'toRuntime', body: { op: 'prompt', inputId: 'p1', text: 'hi' },
        },
        {
          kind: 'response', sessionId: 'root', agentPath: [], seq: 2, receivedAt: 20,
          requestId: 'p1', body: { status: 'rejected', code: 'unreachable', message: 'spawn failed', failure: failObj },
        },
      ],
      'root',
    );
    assert.equal(startingFold.lifecycle, 'idle');
    assert.equal(startingFold.turnState, 'failed');
    assert.equal(startingFold.phase, 'idle');
    assert.equal(startingFold.activeInputId, undefined);
    assert.equal(startingFold.lastTurnOutcome, 'failed');
    assert.equal(startingFold.lastFailure?.message, 'spawn failed');

    // Rejected while cancelling -> idle / cancelled
    const cancellingFold = foldRawRecords(
      [
        {
          kind: 'request', sessionId: 'root', agentPath: [], seq: 1, receivedAt: 10,
          id: 'p2', direction: 'toRuntime', body: { op: 'prompt', inputId: 'p2', text: 'hi' },
        },
        {
          kind: 'request', sessionId: 'root', agentPath: [], seq: 2, receivedAt: 15,
          id: 'ab-1', direction: 'toRuntime', body: { op: 'abort', reason: 'stop' },
        },
        {
          kind: 'response', sessionId: 'root', agentPath: [], seq: 3, receivedAt: 20,
          requestId: 'p2', body: { status: 'rejected', code: 'unreachable', message: 'aborted', failure: cancelObj },
        },
      ],
      'root',
    );
    assert.equal(cancellingFold.lifecycle, 'idle');
    assert.equal(cancellingFold.turnState, 'cancelled');
    assert.equal(cancellingFold.phase, 'idle');
    assert.equal(cancellingFold.activeInputId, undefined);
    assert.equal(cancellingFold.lastTurnOutcome, 'cancelled');

    // Unrelated response(rejected) (e.g. withdraw) MUST NOT settle an active prompt
    const unrelatedFold = foldRawRecords(
      [
        {
          kind: 'request', sessionId: 'root', agentPath: [], seq: 1, receivedAt: 10,
          id: 'p3', direction: 'toRuntime', body: { op: 'prompt', inputId: 'p3', text: 'hi' },
        },
        {
          kind: 'response', sessionId: 'root', agentPath: [], seq: 2, receivedAt: 15,
          requestId: 'other-withdraw-id', body: { status: 'rejected', code: 'not_queued', message: 'not queued' },
        },
      ],
      'root',
    );
    assert.equal(unrelatedFold.lifecycle, 'running');
    assert.equal(unrelatedFold.turnState, 'starting');
    assert.equal(unrelatedFold.activeInputId, 'p3');
  });

  it('[P1-3] emits usageKind: step unconditionally on reconciled agy result deltas even when effectiveContext is undefined', async () => {
    const frames = [
      // Step 1 & Step 2 report output_tokens + cost_usd only (no input_tokens/cache -> contextTokens is undefined)
      { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'A', usage: { output_tokens: 40, cost_usd: 0.01 } } },
      { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'B', usage: { output_tokens: 30, cost_usd: 0.01 } } },
      // Result reconciles to 100 output_tokens and $0.035 (delta: +30 output_tokens, +1.5 cents), also with no context_tokens
      { event: 'result', result: { response: 'AB', usage: { output_tokens: 100 }, total_cost_usd: 0.035 } },
    ];
    const spawner: ProcessSpawner = {
      kind: 'local',
      async spawn(req) {
        const f = makeFakeChild(77010);
        f.stdin.on('data', () => {
          for (const frame of frames) f.stdout.write(`${JSON.stringify(frame)}\n`);
          f.setExit(0, null);
          f.stdout.end();
          f.stderr.end();
          f.ee.emit('exit', 0, null);
          f.ee.emit('close', 0, null);
        });
        return { child: f.child, pid: 77010, effectiveCwd: req.cwd, async killTree() {}, async cleanup() {} };
      },
    };
    const driver = new AgyStreamJsonDriver({ bin: 'agy-fake', spawner });
    const session = createHarnessSession(await driver.open({ cwd: process.cwd() }), { cwd: process.cwd() });

    const usageEvents: Extract<HarnessEvent, { type: 'usage_updated' }>[] = [];
    const done = new Promise<void>((resolve) => {
      session.events((ev) => {
        if (ev.type === 'usage_updated') usageEvents.push(ev);
        if (ev.type === 'turn_ended') resolve();
      });
    });
    await session.deliver({ inputId: 'p1-3', text: 'test delta' });
    await done;

    // Reconciled result frame emits usageKind: 'cumulative_session' so fold-state replaces
    // cleanly without wiping steps 1 & 2, without quadratic inflation across warm turns,
    // and without falsely claiming usageKind: 'step' when effectiveContext is undefined.
    assert.equal(usageEvents.length, 3);
    assert.equal(usageEvents[2]!.usageKind, 'cumulative_session');
    assert.equal(usageEvents[2]!.contextTokens, undefined);
    assert.equal(usageEvents[2]!.usage.outputTokens, 100);
    assert.equal(usageEvents[2]!.usage.costCents, 3.5);

    const folded = session.usage().value.root;
    assert.equal(folded.outputTokens, 100);
    assert.equal(folded.costCents, 3.5);

    await session.dispose();
  });

  it('[P1-4] tracks per-messageId high-water counters in createClaudeStreamLineAdapter so message_start never suppresses message_delta/assistant output_tokens', () => {
    const adapter = createClaudeStreamLineAdapter({ contextWindow: 200_000 });
    const lines = [
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: {
            id: 'msg_hw_1',
            usage: { input_tokens: 1_000, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 200, output_tokens: 1 },
          },
        },
      }),
      // message_delta arrives with updated output_tokens (no message.id on event — binds to currentMessageId)
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'message_delta', usage: { output_tokens: 120 } },
      }),
      // Subsequent split assistant frames repeat the same high-water totals -> must emit zero duplicate usage!
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_hw_1',
          content: [{ type: 'text', text: 'Hello' }],
          usage: { input_tokens: 1_000, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 200, output_tokens: 120 },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_hw_1',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'a.ts' } }],
          usage: { input_tokens: 1_000, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 200, output_tokens: 120 },
        },
      }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] } }),
      // Second message without message_delta: message_start (output=2) -> assistant (output=60, thinking=15) -> duplicate assistant
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { id: 'msg_hw_2', usage: { input_tokens: 1_500, cache_read_input_tokens: 5_000, output_tokens: 2 } },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_hw_2',
          content: [{ type: 'text', text: 'World' }],
          usage: { input_tokens: 1_500, cache_read_input_tokens: 5_000, output_tokens: 60, thinking_tokens: 15 },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_hw_2',
          content: [{ type: 'text', text: 'World' }],
          usage: { input_tokens: 1_500, cache_read_input_tokens: 5_000, output_tokens: 60, thinking_tokens: 15 },
        },
      }),
    ];

    let seq = 0;
    const harnessEvents: HarnessEvent[] = [];
    for (const line of lines) {
      const parsed = adapter.parseLine(line, 1_000 + seq);
      for (const ev of parsed.events) {
        seq += 1;
        harnessEvents.push({ ...ev, sessionId: 'root', agentPath: [], seq, receivedAt: 1_000 + seq });
      }
    }

    const usageEvents = harnessEvents.filter((e) => e.type === 'usage_updated');
    // msg_hw_1: start + message_delta (+119 output); msg_hw_2: start + assistant (+58 output, +15 thinking)
    assert.equal(usageEvents.length, 4);
    assert.equal(usageEvents[1]!.usage.outputTokens, 119);
    assert.equal(usageEvents[1]!.usage.inputTokens, 0);
    assert.equal(usageEvents[3]!.usage.outputTokens, 58);
    assert.equal(usageEvents[3]!.usage.thinkingTokens, 15);

    const folded = foldHarnessEvents(harnessEvents, 'root');
    assert.equal(folded.usage.root.inputTokens, 2_500);
    assert.equal(folded.usage.root.cacheReadTokens, 9_000);
    assert.equal(folded.usage.root.cacheWriteTokens, 200);
    assert.equal(folded.usage.root.outputTokens, 180);
    assert.equal(folded.usage.root.thinkingTokens, 15);
    assert.equal(folded.usage.root.totalTokens, 11_895);
    assert.equal(folded.usage.root.contextTokens, 6_500);
  });

  it('[P1-5] prevents idle activeReason latching, syncs steerState on spontaneous running frames, dispatches abort, and handles dispatch_prompt on interrupt', async () => {
    // 1) Pure steer-cancel reducer: idle/settled request_cancel must NOT latch activeReason
    const idleCancel = reduceSteerCancel(createInitialSteerCancelState(), {
      type: 'request_cancel',
      reason: 'stop',
      nowMs: 100,
    });
    assert.equal(idleCancel.state.activeReason, null);
    assert.deepEqual(idleCancel.effects, []);

    const steerAfterIdleCancel = reduceSteerCancel(idleCancel.state, {
      type: 'request_steer',
      inputId: 's-1',
      text: 'go',
      mode: 'cancel_resend',
      nowMs: 110,
    });
    assert.equal(steerAfterIdleCancel.effects[0]?.type, 'dispatch_prompt');

    // Settled state also must NOT latch activeReason
    let st = reduceSteerCancel(createInitialSteerCancelState(), { type: 'turn_started', inputId: 't-1' }).state;
    st = reduceSteerCancel(st, { type: 'turn_settled', inputId: 't-1' }).state;
    assert.equal(st.phase, 'settled');
    const settledCancel = reduceSteerCancel(st, { type: 'request_cancel', reason: 'close', nowMs: 200 });
    assert.equal(settledCancel.state.activeReason, null);

    // 2) Kernel: idle abort('stop') does NOT poison subsequent spontaneous turn or interrupt
    const fake = makeFakeKernelSpi();
    const kernel = createHarnessSession(fake.spi, { rootSessionId: 'root-1' });

    const idleAbort = await kernel.abort('stop');
    assert.equal(idleAbort.ok, true);
    assert.equal(idleAbort.code, 'no_active_turn');
    assert.deepEqual(fake.aborts, []);

    // Spontaneous root text_delta without preceding request(prompt) or turn_started
    fake.emitFrame([{ type: 'text_delta', text: 'spontaneous output' }]);
    assert.equal(kernel.status().value.state, 'running');

    // abort('stop') MUST dispatch spi.abort('stop') instead of claiming cancellation already dispatched
    const liveAbort = await kernel.abort('stop');
    assert.equal(liveAbort.ok, true);
    assert.deepEqual(fake.aborts, ['stop']);

    // Second abort for same active turn preserves single-cancel invariant
    await kernel.abort('stop');
    assert.deepEqual(fake.aborts, ['stop']);

    // End spontaneous turn
    fake.emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);
    assert.equal(kernel.status().value.state, 'idle');

    // 3) Spontaneous turn interrupted via deliver({ when: 'interrupt' }) works cleanly
    fake.emitFrame([{ type: 'thinking_delta', text: 'spontaneous turn 2' }]);
    assert.equal(kernel.status().value.state, 'running');
    const interruptP = kernel.deliver({ inputId: 'pivot-1', text: 'new direction', when: 'interrupt' });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(fake.aborts, ['stop', 'steer']);
    fake.emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);
    const interruptRes = await interruptP;
    assert.deepEqual(interruptRes, { landed: 'interrupted_and_prompted', inputId: 'pivot-1' });
    assert.equal(fake.prompts.at(-1), 'pivot-1');

    // 4) deliver({ when: 'interrupt' }) handles effect.type === 'dispatch_prompt' cleanly without hanging
    // Simulate a running fold-state whose steerState is out-of-sync (idle/settled) by ending turn while a root tool is cleared right before steer
    fake.emitFrame([{ type: 'turn_ended', outcome: 'completed' }]);
    // Force a root request(prompt) without going through kernel.prompt, then reject or keep fold running while steerState is settled
    // Direct test: emit a frame with active tool, then settle steerState via a spontaneous turn_ended followed by a race where lifecycle transitions
    const fake2 = makeFakeKernelSpi();
    const kernel2 = createHarnessSession(fake2.spi, { rootSessionId: 'root-1' });
    // Emit request(abort) while idle -> stays idle; emit raw request(prompt) so fold is running/starting while steerState is active,
    // then force steerState into settled via response(rejected) with mismatched lifecycle check? Instead test the exact dispatch_prompt path:
    // If steerState is manually idle while status is running (via an external request without matching steerState), deliver({when:'interrupt'}) gets dispatch_prompt.
    (kernel2 as unknown as { steerState: ReturnType<typeof createInitialSteerCancelState> }).steerState =
      createInitialSteerCancelState();
    fake2.emitRecord({
      kind: 'request', sessionId: 'root-1', agentPath: [], seq: fake2.nextSeq(), receivedAt: 2000,
      id: 'ext-req', direction: 'toRuntime', body: { op: 'prompt', inputId: 'ext-req', text: 'hi' },
    });
    // Force steerState back to idle to deterministically exercise both abort() fallback and deliver() dispatch_prompt branch
    (kernel2 as unknown as { steerState: ReturnType<typeof createInitialSteerCancelState> }).steerState =
      createInitialSteerCancelState();
    assert.equal(kernel2.status().value.state, 'running');
    const dispRes = await kernel2.deliver({ inputId: 'dp-1', text: 'direct prompt', when: 'interrupt' });
    assert.deepEqual(dispRes, { landed: 'prompted', inputId: 'dp-1' });

    // Also test abort() fallback when status is running and cancelDispatchedForInputId === null
    (kernel2 as unknown as { steerState: ReturnType<typeof createInitialSteerCancelState> }).steerState =
      createInitialSteerCancelState();
    const fallbackAbort = await kernel2.abort('stop');
    assert.equal(fallbackAbort.ok, true);
    assert.deepEqual(fake2.aborts, ['stop']);

    await kernel.dispose();
    await kernel2.dispose();
  });

  it('[P1-6] prevents free-text cancellation prose from hijacking account_fatal, billing, auth, or provider failures', () => {
    // Structured HTTP / domain errors containing "cancelled" / "canceled" / "aborted" MUST NOT become 'cancelled'
    const sub403 = classifyFailure({ httpStatus: 403, message: 'subscription cancelled' });
    assert.equal(sub403.kind, 'account_fatal');
    assert.equal(sub403.retryable, false);

    const sub402 = classifyFailure({ httpStatus: 402, message: 'subscription has been canceled' });
    assert.equal(sub402.kind, 'billing');
    assert.equal(sub402.retryable, false);

    const subText = classifyFailure({ message: 'Your subscription has been canceled' });
    assert.equal(subText.kind, 'billing');

    const conn502 = classifyFailure({ httpStatus: 502, message: 'Connection aborted by peer' });
    assert.equal(conn502.kind, 'provider');
    assert.equal(conn502.retryable, true);

    const connCode = classifyFailure({ code: 'ECONNABORTED', message: 'Connection aborted by peer' });
    assert.equal(connCode.kind, 'provider');
    assert.equal(connCode.retryable, true);

    const auth401 = classifyFailure({ httpStatus: 401, message: 'API token canceled by administrator' });
    assert.equal(auth401.kind, 'auth');

    const rate429 = classifyFailure({ httpStatus: 429, message: 'Rate limit exceeded; request cancelled' });
    assert.equal(rate429.kind, 'rate_limited');

    // Explicit cancellation signals MUST still fast-path to 'cancelled'
    assert.equal(classifyFailure({ aborted: true, httpStatus: 502, message: 'aborted' }).kind, 'cancelled');
    assert.equal(classifyFailure({ code: 'ABORT_ERR', message: 'aborted' }).kind, 'cancelled');
    assert.equal(classifyFailure({ code: 'ERR_CANCELED', message: 'canceled' }).kind, 'cancelled');

    // Pure free-text cancellation prose with no higher-priority error still classifies as 'cancelled'
    assert.equal(classifyFailure({ message: 'Operation cancelled by user' }).kind, 'cancelled');
    assert.equal(classifyFailure({ message: 'Turn interrupted by caller' }).kind, 'cancelled');
  });

  it('[P1-7] classifies result frames with structured error object or non-empty errors[] even without is_error and preserves cancelled outcome in agy', () => {
    // agy: structured object error without is_error -> failed
    const agyObjErr = parseAgyStreamLine(
      JSON.stringify({ event: 'result', result: { error: { message: 'HTTP 429 Too Many Requests', status: 429 } } }),
    );
    assert.equal(agyObjErr.failure?.kind, 'rate_limited');
    assert.deepEqual(
      agyObjErr.events.find((e) => e.type === 'turn_ended'),
      { type: 'turn_ended', outcome: 'failed', failure: agyObjErr.failure },
    );

    // agy: non-empty errors[] without is_error -> failed
    const agyArrErr = parseAgyStreamLine(
      JSON.stringify({ type: 'result', errors: [{ message: 'Account disabled', status: 403 }] }),
    );
    assert.equal(agyArrErr.failure?.kind, 'account_fatal');
    assert.equal(agyArrErr.events.find((e) => e.type === 'turn_ended')?.outcome, 'failed');

    // agy: error classified as cancelled MUST emit outcome: 'cancelled' (not hardcoded 'failed')
    const agyCancelErr = parseAgyStreamLine(
      JSON.stringify({ event: 'result', result: { error: { code: 'ABORT_ERR', message: 'Aborted by caller' } } }),
    );
    assert.equal(agyCancelErr.failure?.kind, 'cancelled');
    assert.equal(agyCancelErr.events.find((e) => e.type === 'turn_ended')?.outcome, 'cancelled');

    // agy: empty errors: [] is NOT an error
    const agyEmptyErr = parseAgyStreamLine(
      JSON.stringify({ event: 'result', result: { errors: [], response: 'all good' } }),
    );
    assert.equal(agyEmptyErr.failure, undefined);
    assert.equal(agyEmptyErr.events.find((e) => e.type === 'turn_ended')?.outcome, 'completed');

    // claude: structured object error without is_error / error_* subtype
    const claudeObjErr = parseClaudeStreamLine(
      JSON.stringify({ type: 'result', error: { message: 'HTTP 503 service unavailable', status: 503 } }),
    );
    assert.equal(claudeObjErr.failure?.kind, 'overloaded');
    assert.equal(claudeObjErr.events.find((e) => e.type === 'turn_ended')?.outcome, 'failed');

    // claude: non-empty errors[] without is_error / error_* subtype
    const claudeArrErr = parseClaudeStreamLine(
      JSON.stringify({ type: 'result', errors: [{ message: 'Payment required', status: 402 }] }),
    );
    assert.equal(claudeArrErr.failure?.kind, 'billing');
    assert.equal(claudeArrErr.events.find((e) => e.type === 'turn_ended')?.outcome, 'failed');

    // claude: cancelled structured error -> outcome: 'cancelled'
    const claudeCancelErr = parseClaudeStreamLine(
      JSON.stringify({ type: 'result', error: { code: 'ERR_CANCELED', message: 'Request canceled' } }),
    );
    assert.equal(claudeCancelErr.failure?.kind, 'cancelled');
    assert.equal(claudeCancelErr.events.find((e) => e.type === 'turn_ended')?.outcome, 'cancelled');

    // claude: empty errors: [] is NOT an error
    const claudeEmptyErr = parseClaudeStreamLine(
      JSON.stringify({ type: 'result', errors: [], result: 'clean' }),
    );
    assert.equal(claudeEmptyErr.failure, undefined);
    assert.equal(claudeEmptyErr.events.find((e) => e.type === 'turn_ended')?.outcome, 'completed');
  });

  it('[P2-3] detaches stdout/stderr listeners and destroys child pipes in finalizeTurn() after EXIT_CLOSE_FALLBACK_MS', async () => {
    const fake = makeFakeChild(77023);
    const spawner: ProcessSpawner = {
      kind: 'local',
      async spawn(req) {
        fake.stdin.on('data', () => {
          fake.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'done' } })}\n`);
          fake.stdout.write(`${JSON.stringify({ event: 'result', result: { response: 'done' } })}\n`);
          // Simulate leader exiting while an escaped grandchild keeps stdout/stderr open (no 'close' event!)
          fake.setExit(0, null);
          fake.ee.emit('exit', 0, null);
        });
        return { child: fake.child, pid: 77023, effectiveCwd: req.cwd, async killTree() {}, async cleanup() {} };
      },
    };
    const driver = new AgyStreamJsonDriver({ bin: 'agy-fake', spawner });
    const session = createHarnessSession(await driver.open({ cwd: process.cwd() }), { cwd: process.cwd() });

    const done = new Promise<void>((resolve) => {
      session.events((ev) => { if (ev.type === 'turn_ended') resolve(); });
    });
    await session.deliver({ inputId: 'p2-3', text: 'spawn grandchild' });
    await done;

    // Wait past EXIT_CLOSE_FALLBACK_MS (500ms) for finalizeTurn() to fire
    await new Promise((r) => setTimeout(r, 650));

    assert.equal(fake.stdin.destroyed, true, 'stdin must be destroyed on finalizeTurn');
    assert.equal(fake.stdout.destroyed, true, 'stdout must be destroyed on finalizeTurn');
    assert.equal(fake.stderr.destroyed, true, 'stderr must be destroyed on finalizeTurn');
    assert.equal(fake.stdout.listenerCount('data'), 0, 'stdout data listener must be detached');
    assert.equal(fake.stderr.listenerCount('data'), 0, 'stderr data listener must be detached');

    // Late grandchild output emitted after finalizeTurn MUST NOT flip fold-state back to running
    fake.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'zombie' } })}\n`));
    fake.stderr.emit('data', Buffer.from('late zombie stderr\n'));
    assert.equal(session.status().value.state, 'idle');

    await session.dispose();
  });

  it('[P2-4] preserves 6-decimal fractional cents in normalizeAgyUsage without zeroing sub-cent costs', () => {
    const subCent = normalizeAgyUsage({ input_tokens: 100, output_tokens: 20, total_cost_usd: 0.0049 });
    assert.equal(subCent?.costCents, 0.49);

    const exactInt = normalizeAgyUsage({ input_tokens: 100, output_tokens: 20, total_cost_usd: 0.05 });
    assert.equal(exactInt?.costCents, 5);

    const extraCostOnly = normalizeAgyUsage(null, 0.0049);
    assert.equal(extraCostOnly?.costCents, 0.49);

    const sixDec = normalizeAgyUsage({ input_tokens: 10, output_tokens: 5, cost_usd: 0.00001234 });
    assert.equal(sixDec?.costCents, 0.001234);
  });

});

describe('linear warm-session accounting, OAR cost extraction, and interrupt reclaim', () => {
  it('1. warm multi-turn AgyStreamJsonDriver stays strictly linear (zero O(N^2) inflation) and strips 0-step abort contextTokens', async () => {
    // Turn 1: +10k in, +100k cr, +200 out (ctx=110k), cum result = (10k, 100k, 200)
    // Turn 2: +20k in, +200k cr, +300 out (ctx=220k), cum result = (30k, 300k, 500)
    // Turn 3: +15k in, +150k cr, +250 out (ctx=165k), cum result = (45k, 450k, 750)
    // Turn 4: 0-step user_abort echoing cum result = (45k, 450k, 750) with NO step_update and NO explicit context_tokens
    const scriptedTurns = [
      [
        { event: 'init', session_id: 'agy-warm-linear-1' },
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'T1', usage: { input_tokens: 10_000, cache_read_tokens: 100_000, output_tokens: 200 } } },
        { event: 'result', result: { conversation_id: 'agy-warm-linear-1', response: 'T1', usage: { input_tokens: 10_000, cache_read_tokens: 100_000, output_tokens: 200 } } },
      ],
      [
        { event: 'init', session_id: 'agy-warm-linear-1', resumed: true },
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'T2', usage: { input_tokens: 20_000, cache_read_tokens: 200_000, output_tokens: 300 } } },
        { event: 'result', result: { conversation_id: 'agy-warm-linear-1', response: 'T2', usage: { input_tokens: 30_000, cache_read_tokens: 300_000, output_tokens: 500 } } },
      ],
      [
        { event: 'init', session_id: 'agy-warm-linear-1', resumed: true },
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'T3', usage: { input_tokens: 15_000, cache_read_tokens: 150_000, output_tokens: 250 } } },
        { event: 'result', result: { conversation_id: 'agy-warm-linear-1', response: 'T3', usage: { input_tokens: 45_000, cache_read_tokens: 450_000, output_tokens: 750 } } },
      ],
      [
        { event: 'init', session_id: 'agy-warm-linear-1', resumed: true },
        { event: 'result', result: { conversation_id: 'agy-warm-linear-1', cancelled: true, usage: { input_tokens: 45_000, cache_read_tokens: 450_000, output_tokens: 750 } } },
      ],
    ];
    let spawnIdx = 0;
    const spawner: ProcessSpawner = {
      kind: 'local',
      async spawn(req): Promise<SpawnedProcessHandle> {
        const frames = scriptedTurns[spawnIdx++] ?? [];
        const f = makeFakeChild(88000 + spawnIdx);
        f.stdin.on('data', () => {
          for (const frame of frames) f.stdout.write(`${JSON.stringify(frame)}\n`);
          f.setExit(0, null);
          f.stdout.end();
          f.stderr.end();
          f.ee.emit('exit', 0, null);
          f.ee.emit('close', 0, null);
        });
        return { child: f.child, pid: 88000 + spawnIdx, effectiveCwd: req.cwd, async killTree() {}, async cleanup() {} };
      },
    };

    const driver = new AgyStreamJsonDriver({ bin: 'agy-fake', spawner });
    const session = createHarnessSession(await driver.open({ cwd: process.cwd() }), { cwd: process.cwd() });

    const runTurn = async (id: string) => {
      const done = new Promise<void>((resolve) => {
        const unsub = session.events((ev) => {
          if (ev.type === 'turn_ended') { unsub(); resolve(); }
        });
      });
      await session.prompt({ inputId: id, text: id });
      await done;
      return session.usage().value.root;
    };

    try {
      const u1 = await runTurn('t1');
      assert.equal(u1.inputTokens, 10_000);
      assert.equal(u1.cacheReadTokens, 100_000);
      assert.equal(u1.outputTokens, 200);
      assert.equal(u1.contextTokens, 110_000);

      const u2 = await runTurn('t2');
      // Previously quadratic bug produced 40_000 inputTokens (2*10k + 20k) instead of 30_000!
      assert.equal(u2.inputTokens, 30_000);
      assert.equal(u2.cacheReadTokens, 300_000);
      assert.equal(u2.outputTokens, 500);
      assert.equal(u2.contextTokens, 220_000);

      const u3 = await runTurn('t3');
      // Previously quadratic bug produced 85_000 inputTokens instead of 45_000!
      assert.equal(u3.inputTokens, 45_000);
      assert.equal(u3.cacheReadTokens, 450_000);
      assert.equal(u3.outputTokens, 750);
      assert.equal(u3.contextTokens, 165_000);

      const u4 = await runTurn('t4-abort');
      // 0-step abort MUST keep cumulative total at 45k/450k/750 (NOT double to 90k/900k!) and strip contextTokens
      assert.equal(u4.inputTokens, 45_000);
      assert.equal(u4.cacheReadTokens, 450_000);
      assert.equal(u4.outputTokens, 750);
      assert.equal(u4.contextTokens, undefined, '0-step abort must not inherit prior turn contextTokens or synthesize 495k');
      assert.equal(u4.costCents, undefined, 'emptyUsageSnapshot must not inject bogus costCents=0');
    } finally {
      await session.dispose();
    }
  });

  it('2. fold-state treats turn_total after cumulative_session safely and emptyUsageSnapshot omits costCents', () => {
    assert.equal(emptyUsageSnapshot().costCents, undefined);
    const base = { sessionId: 'root', agentPath: [] as readonly string[], receivedAt: 1000 };
    const folded = foldHarnessEvents(
      [
        { ...base, seq: 1, type: 'turn_started', inputId: 't1' },
        { ...base, seq: 2, type: 'usage_updated', usageKind: 'cumulative_session', usage: { inputTokens: 10_000, outputTokens: 100, contextTokens: 10_000 }, contextTokens: 10_000 },
        { ...base, seq: 3, type: 'turn_ended', outcome: 'completed' },
        { ...base, seq: 4, type: 'turn_started', inputId: 't2' },
        { ...base, seq: 5, type: 'usage_updated', usageKind: 'turn_total', usage: { inputTokens: 15_000, outputTokens: 150 } },
        { ...base, seq: 6, type: 'turn_ended', outcome: 'completed' },
      ],
      'root',
    );
    assert.equal(folded.usage.root.inputTokens, 15_000, 'must merge cumulative instead of adding 10k + 15k = 25k');
    assert.equal(folded.usage.root.outputTokens, 150);
    assert.equal(folded.usage.root.contextTokens, undefined, 'must not leak Turn 1 contextTokens into Turn 2');

    // NB-R1: cumulative_session (Turn 1) -> step (Turn 2) -> turn_total (Turn 2) must still merge cumulatively
    const foldedWithStep = foldHarnessEvents(
      [
        { ...base, seq: 1, type: 'turn_started', inputId: 't1' },
        { ...base, seq: 2, type: 'usage_updated', usageKind: 'cumulative_session', usage: { inputTokens: 10_000, outputTokens: 100, contextTokens: 10_000 }, contextTokens: 10_000 },
        { ...base, seq: 3, type: 'turn_ended', outcome: 'completed' },
        { ...base, seq: 4, type: 'turn_started', inputId: 't2' },
        { ...base, seq: 5, type: 'usage_updated', usageKind: 'step', usage: { inputTokens: 1_200, outputTokens: 20, contextTokens: 11_200, usageKind: 'step' }, contextTokens: 11_200 },
        { ...base, seq: 6, type: 'usage_updated', usageKind: 'turn_total', usage: { inputTokens: 15_000, outputTokens: 150 } },
        { ...base, seq: 7, type: 'turn_ended', outcome: 'completed' },
      ],
      'root',
    );
    assert.equal(foldedWithStep.usage.root.inputTokens, 15_000, 'NB-R1: cumulative -> step -> turn_total must not double-count Turn 1');
    assert.equal(foldedWithStep.usage.root.outputTokens, 150);
    assert.equal(foldedWithStep.usage.root.contextTokens, 11_200, 'NB-R1: must carry Turn-2 step contextTokens when turn_total omits it');
  });

  it('3. oar-event-mapper extracts extended upstream cost fields and leaves costCents undefined when absent', () => {
    const mapper = createOarEventMapper({
      scrubber: createSecretScrubber({}),
      fromOarInputId: (id) => id,
    });
    const noCost = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 5000, output: 200, cacheRead: 10000 } } },
      { sessionId: 's1', agentPath: [], isRoot: true, receivedAt: 1000, native: {}, frameHasTurnEnded: false },
    );
    assert.ok(noCost && noCost.type === 'usage_updated');
    assert.equal(noCost.usage.costCents, undefined);

    const withReportCost = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 6000, output: 300 }, cost: { totalUsd: 0.1234 } } },
      { sessionId: 's1', agentPath: [], isRoot: true, receivedAt: 2000, native: {}, frameHasTurnEnded: false },
    );
    assert.ok(withReportCost && withReportCost.type === 'usage_updated');
    assert.equal(withReportCost.usage.costCents, 12.34);
  });

  it('4. deliver({ when: "interrupt" }) unblocks on AbortSignal and triggers reclaim_timeout + bounded timeout on hung driver', async () => {
    // 4a. AbortSignal cancels waitForTurnSettled() immediately
    {
      const { spi, aborts } = makeHungCancelSpi();
      const kernel = createHarnessSession(spi, { cancelGraceMs: 5_000 });
      await kernel.prompt({ inputId: 't1', text: 'first' });

      const ac = new AbortController();
      const deliverPromise = kernel.deliver({
        inputId: 't2-sig',
        text: 'interrupt me',
        when: 'interrupt',
        maxWaitForSettleMs: 10_000,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort('caller_cancelled'), 25);

      const started = Date.now();
      const outcome = await deliverPromise;
      const elapsed = Date.now() - started;

      assert.equal(outcome.landed, 'rejected');
      assert.equal(outcome.code, 'cancelled');
      assert.equal(outcome.inputId, 't2-sig');
      assert.ok(elapsed < 1_000, `expected immediate signal abort, took ${elapsed}ms`);
      assert.deepEqual(aborts, ['steer']);
      await kernel.dispose();
    }

    // 4b. AbortSignal cancels waitForRootToolsIdle() immediately
    {
      const { spi, emitFrame } = makeHungCancelSpi();
      const kernel = createHarnessSession(spi, { cancelGraceMs: 5_000 });
      await kernel.prompt({ inputId: 't1', text: 'first' });
      emitFrame([{ type: 'tool_started', callId: 'c1', toolName: 'bash' }]);

      const ac = new AbortController();
      const deliverPromise = kernel.deliver({
        inputId: 't2-tool-sig',
        text: 'interrupt tool',
        when: 'interrupt',
        maxWaitForToolsMs: 10_000,
        maxWaitForSettleMs: 10_000,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort('tool_wait_abort'), 25);

      const started = Date.now();
      const outcome = await deliverPromise;
      const elapsed = Date.now() - started;

      assert.equal(outcome.landed, 'rejected');
      assert.equal(outcome.code, 'cancelled');
      assert.ok(elapsed < 1_000, `expected immediate abort during tool wait, took ${elapsed}ms`);
      await kernel.dispose();
    }

    // 4c. Hung driver hits reclaim_timeout (escalates to spi.abort('stop')) and resolves bounded rejection (no deadlock!)
    {
      const { spi, aborts } = makeHungCancelSpi();
      const kernel = createHarnessSession(spi, { cancelGraceMs: 60 });
      await kernel.prompt({ inputId: 't1', text: 'hung turn' });

      const started = Date.now();
      const outcome = await kernel.deliver({
        inputId: 't2-timeout',
        text: 'interrupt hung turn',
        when: 'interrupt',
        maxWaitForSettleMs: 150,
      });
      const elapsed = Date.now() - started;

      assert.equal(outcome.landed, 'rejected');
      assert.equal(outcome.code, 'unreachable');
      assert.equal(outcome.inputId, 't2-timeout');
      assert.ok(elapsed < 1_500, `expected bounded settle timeout, took ${elapsed}ms`);
      assert.ok(aborts.includes('steer'), `expected initial steer abort, got ${JSON.stringify(aborts)}`);
      assert.ok(aborts.includes('stop'), `expected reclaim_timeout escalation to stop abort, got ${JSON.stringify(aborts)}`);
      await kernel.dispose();
    }
  });

  it('5. buildStandaloneBwrapCommand mounts writable ancestors before ro-bind cwd and skips non-/tmp symlink dest binds', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bwrap-order-'));
    const cwdDir = path.join(tmpRoot, 'child-cwd');
    const binFile = path.join(tmpRoot, 'mock-bin');
    fs.mkdirSync(cwdDir, { recursive: true });
    fs.writeFileSync(binFile, 'mock');
    try {
      const cmd = buildStandaloneBwrapCommand(
        {
          targetBin: binFile,
          prefixArgs: [],
          bwrapReadOnly: {
            bwrapBin: '/usr/bin/bwrap',
            cwd: cwdDir,
            writablePaths: [tmpRoot],
            readOnlyPaths: [],
          },
        },
        [],
        [],
        {},
      );
      const realTmpRoot = fs.realpathSync(tmpRoot);
      const realCwd = fs.realpathSync(cwdDir);
      let bindTmpIdx = -1;
      let roCwdIdx = -1;
      for (let i = 0; i < cmd.args.length - 2; i += 1) {
        if (cmd.args[i] === '--bind' && cmd.args[i + 1] === realTmpRoot) bindTmpIdx = i;
        if (cmd.args[i] === '--ro-bind' && cmd.args[i + 1] === realCwd) roCwdIdx = i;
      }
      assert.ok(bindTmpIdx !== -1, `expected --bind for writable ancestor ${realTmpRoot}`);
      assert.ok(roCwdIdx !== -1, `expected --ro-bind for read_only cwd ${realCwd}`);
      assert.ok(bindTmpIdx < roCwdIdx, `writable ancestor --bind (${bindTmpIdx}) must precede cwd --ro-bind (${roCwdIdx})`);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('6. [B3] agy-stream-json stamps usageKind="step" on ev.usage, fold-state synchronizes curScope.total.usageKind, and warm Turn 2 step-abort does not double-bill Turn 1', async () => {
    // 6a. parseAgyStreamLine sets usageKind: 'step' on BOTH ev.usageKind AND ev.usage.usageKind
    const parsedStep = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'agent_response',
          text_delta: 'working',
          usage: { input_tokens: 1_200, output_tokens: 150, cache_read_tokens: 5_000, cost_usd: 0.04 },
        },
      }),
    );
    const stepEv = parsedStep.events.find((e) => e.type === 'usage_updated');
    assert.ok(stepEv && stepEv.type === 'usage_updated');
    assert.equal(stepEv.usageKind, 'step');
    assert.equal(stepEv.usage.usageKind, 'step');

    // 6b. foldHarnessEvents propagates event.usageKind even if event.usage.usageKind is omitted
    const folded = foldHarnessEvents(
      [
        {
          type: 'usage_updated',
          seq: 1,
          receivedAt: 1000,
          sessionId: 'root-b3',
          agentPath: [],
          usageKind: 'cumulative_session',
          usage: { inputTokens: 10_000, outputTokens: 200, cacheReadTokens: 100_000, totalTokens: 110_200, costCents: 10, usageKind: 'cumulative_session' },
        },
        {
          type: 'usage_updated',
          seq: 2,
          receivedAt: 2000,
          sessionId: 'root-b3',
          agentPath: [],
          usageKind: 'step',
          // Deliberately omit usage.usageKind to prove fold-state synchronizes from event.usageKind
          usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 2_000, totalTokens: 2_350, costCents: 2 },
        },
      ],
      'root-b3',
    );
    assert.equal(folded.usage.root.usageKind, 'step');
    assert.equal(folded.usage.root.inputTokens, 10_300);

    // 6c. Warm HarnessSession reuse: Turn 1 completes with cumulative_session T1,
    // Turn 2 emits step_update S2 and aborts (no result frame). subtractUsageSnapshots(root, T1) == S2 (zero T1 double-bill).
    let spawnIdx = 0;
    const spawner: ProcessSpawner = {
      kind: 'local',
      async spawn(req): Promise<SpawnedProcessHandle> {
        spawnIdx += 1;
        const f = makeFakeChild(89100 + spawnIdx);
        const turnNum = spawnIdx;
        f.stdin.on('data', () => {
          if (turnNum === 1) {
            f.stdout.write(`${JSON.stringify({ event: 'init', session_id: 'agy-warm-b3' })}\n`);
            f.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'T1', usage: { input_tokens: 10_000, cache_read_tokens: 100_000, output_tokens: 200, cost_usd: 0.10 } } })}\n`);
            f.stdout.write(`${JSON.stringify({ event: 'result', result: { conversation_id: 'agy-warm-b3', response: 'T1', usage: { input_tokens: 10_000, cache_read_tokens: 100_000, output_tokens: 200, cost_usd: 0.10 } } })}\n`);
            f.setExit(0, null);
            f.stdout.end();
            f.stderr.end();
            f.ee.emit('exit', 0, null);
            f.ee.emit('close', 0, null);
          } else {
            f.stdout.write(`${JSON.stringify({ event: 'init', session_id: 'agy-warm-b3', resumed: true })}\n`);
            f.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'T2 partial', usage: { input_tokens: 300, cache_read_tokens: 2_000, output_tokens: 50, cost_usd: 0.02 } } })}\n`);
            // Abort before result frame
            f.setExit(null, 'SIGTERM');
            f.stdout.end();
            f.stderr.end();
            f.ee.emit('exit', null, 'SIGTERM');
            f.ee.emit('close', null, 'SIGTERM');
          }
        });
        return { child: f.child, pid: 89100 + spawnIdx, effectiveCwd: req.cwd, async killTree() {}, async cleanup() {} };
      },
    };

    const driver = new AgyStreamJsonDriver({ bin: 'agy-fake', spawner });
    const session = createHarnessSession(await driver.open({ cwd: process.cwd() }), { cwd: process.cwd() });
    try {
      const waitTurn = async (id: string) => {
        const done = new Promise<void>((resolve) => {
          const unsub = session.events((ev) => {
            if (ev.type === 'turn_ended') { unsub(); resolve(); }
          });
        });
        await session.prompt({ inputId: id, text: id });
        await done;
      };

      await waitTurn('warm-t1');
      const preTurn2 = session.usage().value.root;
      assert.equal(preTurn2.usageKind, 'cumulative_session');
      assert.equal(preTurn2.inputTokens, 10_000);

      await waitTurn('warm-t2-abort');
      const postTurn2 = session.usage().value.root;
      assert.equal(postTurn2.usageKind, 'step', 'step_update on Turn 2 must flip root.usageKind to step');
      const turn2Delta = subtractUsageSnapshots(postTurn2, preTurn2);
      assert.equal(turn2Delta.usageKind, 'step');
      assert.equal(turn2Delta.inputTokens, 300, 'Turn 1 must NOT be double-billed on Turn 2 step-abort');
      assert.equal(turn2Delta.cacheReadTokens, 2_000);
      assert.equal(turn2Delta.outputTokens, 50);
      assert.equal(turn2Delta.costCents, 2);
    } finally {
      await session.dispose();
    }
  });
});

describe('HarnessSessionKernel.reclaimTimer re-arms on 1ms early setTimeout wakeup', () => {
  it('re-arms reclaimTimer and escalates to stop when first timer callback wakes 1ms before reclaimDeadlineMs', async () => {
    let escalatedResolve!: () => void;
    const escalated = new Promise<void>((resolve) => {
      escalatedResolve = resolve;
    });

    const { spi, aborts } = makeReclaimTestSpi((reason) => {
      if (reason === 'stop') escalatedResolve();
    });

    // Deterministic clock:
    // - abort('close') computes reclaimDeadlineMs = 10_000 + 50 = 10_050, armReclaimTimer reads 10_000 (delay 50ms)
    // - First timer callback fires 1ms early: triggerReclaimTimeout reads 10_049 (< 10_050),
    //   reduceSteerCancel stays in phase='cancelling', armReclaimTimer(1) reads 10_049 (delay 1ms)
    // - Second timer callback fires on time: triggerReclaimTimeout reads 10_050 (>= 10_050) -> escalates to stop!
    const clockTicks = [10_000, 10_000, 10_049, 10_049, 10_050];
    let tickIdx = 0;
    const now = () => clockTicks[Math.min(tickIdx++, clockTicks.length - 1)]!;

    const session = createHarnessSession(spi, { cancelGraceMs: 50, now });
    try {
      await session.prompt({ inputId: 'p1', text: 'stuck turn' });
      await session.abort('close');
      assert.deepEqual(aborts, ['close']);

      await Promise.race([
        escalated,
        new Promise((_, reject) => setTimeout(() => reject(new Error('reclaimTimer stalled after 1ms early wakeup')), 1_500)),
      ]);
      assert.deepEqual(aborts, ['close', 'stop']);
      assert.ok(tickIdx >= 5, `expected re-armed timer to consume at least 5 clock reads, got ${tickIdx}`);
    } finally {
      await session.dispose();
    }
  });

  it('keeps re-arming across multiple early wakeups and cancels cleanly if turn settles before deadline', async () => {
    // 1. Multiple early wakeups (-2ms, -1ms) then deadline reached -> escalates exactly once
    {
      let escalatedResolve!: () => void;
      const escalated = new Promise<void>((resolve) => {
        escalatedResolve = resolve;
      });
      const { spi, aborts } = makeReclaimTestSpi((reason) => {
        if (reason === 'stop') escalatedResolve();
      });

      const clockTicks = [20_000, 20_000, 20_048, 20_048, 20_049, 20_049, 20_050];
      let tickIdx = 0;
      const session = createHarnessSession(spi, {
        cancelGraceMs: 50,
        now: () => clockTicks[Math.min(tickIdx++, clockTicks.length - 1)]!,
      });
      try {
        await session.prompt({ inputId: 'p1', text: 'stuck turn' });
        await session.abort('close');
        await Promise.race([
          escalated,
          new Promise((_, reject) => setTimeout(() => reject(new Error('reclaimTimer stalled after repeated early wakeups')), 1_500)),
        ]);
        await new Promise((r) => setTimeout(r, 30));
        assert.deepEqual(aborts, ['close', 'stop']);
      } finally {
        await session.dispose();
      }
    }

    // 2. Turn settles after an early wakeup -> re-armed timer is cleared and never escalates to stop
    {
      const { spi, aborts, emitFrame } = makeReclaimTestSpi();
      let nowMs = 30_000;
      const session = createHarnessSession(spi, {
        cancelGraceMs: 50,
        now: () => nowMs,
      });
      try {
        await session.prompt({ inputId: 'p2', text: 'cancelling turn' });
        await session.abort('close');
        nowMs = 30_049;
        await new Promise((r) => setTimeout(r, 65));
        // Still before deadline; turn now settles cleanly
        emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);
        nowMs = 30_100;
        await new Promise((r) => setTimeout(r, 40));
        assert.deepEqual(aborts, ['close']);
      } finally {
        await session.dispose();
      }
    }
  });
});
