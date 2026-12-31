import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { makeBoundaryClient } from './helpers/contracts.ts';
import { createDelegateAdapter } from '../../execd/src/index.ts';
import type { HarnessDriver, HarnessOpenOptions } from '../../harness/src/contracts/driver.ts';
import type { RawRecord, RuntimeEventBody } from '../../harness/src/contracts/records.ts';
import type { ControlOutcome, HarnessSessionSpi, ResolvedPromptInput } from '../../harness/src/contracts/session.ts';
import {
  AgyStreamJsonDriver,
  HarnessDriverRegistry,
  createHarnessDriverRegistry,
  createHarnessSession,
  normalizeAgyUsage,
  parseAgyStreamLine,
  type DriverInstallation,
  type HarnessCapabilities,
  type HarnessEvent,
  type ProcessSpawner,
  type SpawnedProcessHandle as SpawnedProcess,
  type UsageKind,
} from '../../harness/src/index.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  type LiveEvent,
} from '../../kernel/src/index.ts';
import { evaluateConservationInvariants } from '../../kernel/src/protocol/handlers/diagnostics-invariants.ts';
import { ReadOnlyLocalStore, workspaceBudget } from '../../store/src/index.ts';
import {
  INTERNAL_WORKLOG_META,
  LiveEventPublisher,
  resolveLiveTurnIssueId,
} from '../src/boundary-client.ts';
import { createOarEventMapper } from '../../harness/src/oar/oar-event-mapper.ts';
import { settleHarnessTurnHealth } from '../src/harness-turn-settlement.ts';
import { buildAgyContinuityHistory } from '../src/harness-session-continuity.ts';
import { executeNativeMode, toStructuredTurnFailure } from '../src/harness-turn-executors.ts';
import { executeDelegateMode } from '../src/harness-delegate-executor.ts';
import { resolveFinalDelegateUsageAndFailure } from '../src/harness-delegate-executor/usage-and-diagnostics.ts';
import { extractDelegateUsage } from '../src/harness-usage-and-fatal.ts';
import {
  createTurnStepCollector,
  forwardDelegateEventToLive,
  type AgyCliProcessExecutor,
  type DelegateExecutor,
} from '../src/harness-turn-helpers.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import {
  PersistentWorkerLifecycleManager,
  buildHarnessTurnAssistantPayload,
  createTurnTimingTracker,
  findPriorAgySession,
} from '../src/index.ts';
import {
  DeterministicMockProvider,
  PiAiModelProvider,
  createModelProvider,
  type PiAiRuntime,
} from '../src/pi-core/provider.ts';
import { buildSystemPrompt } from '../src/prompt-builder.ts';
import {
  classifyTurnErrorCode,
  computeEarliestInboxCreatedAtMs,
  mergeIntervalsMs,
  mergePromptTruncations,
  resolveEffectiveTurnIssueId,
  type PromptTruncationInfo,
} from '../src/turn-telemetry.ts';
import { createActiveToolKeyTracker, createStepBoundaryInterruptController, createTurnWatchdog, resolveTurnTimeoutPolicy } from '../src/turn-watchdog.ts';
import {
  buildApiStepUsageTelemetry,
  computeCacheHitRate,
  computePromptInputTokens,
  estimateFallbackTurnCostCents,
  findPriorSessionCumulativeUsage,
  inferPricingKind,
  isCumulativeSessionUsage,
  normalizeCliForAccounting,
  reconcileCumulativeSessionUsage,
  reconcileUsageAndCost,
  resolveAccountingTarget,
} from '../src/usage-accounting.ts';
import { createSequenceDriver } from './helpers/drivers.ts';
import { makeTmpDir } from './helpers/tmp.ts';

describe('agy-cli cumulative session delta persistence & pi-core cache hit ratio', () => {
  it('persists exact per-turn deltas [100k, 110k, 120k, 130k, 140k] summing to 600k (not 1,700k), preserves contextTokens, and resets on new externalSessionId', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3537-a1-cum-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    // 5 resumed turns on sess-agy-1 emitting cumulative totals [100k, 210k, 330k, 460k, 600k],
    // followed by Turn 6 on a brand-new session sess-agy-2 emitting fresh 50k.
    const scriptedTurns = [
      { sid: 'sess-agy-1', cumIn: 100_000, cumOut: 1_000, cumCache: 0, cumCost: 10, ctx: 100_000 },
      { sid: 'sess-agy-1', cumIn: 210_000, cumOut: 2_100, cumCache: 90_000, cumCost: 21, ctx: 110_000 },
      { sid: 'sess-agy-1', cumIn: 330_000, cumOut: 3_300, cumCache: 195_000, cumCost: 33, ctx: 120_000 },
      { sid: 'sess-agy-1', cumIn: 460_000, cumOut: 4_600, cumCache: 310_000, cumCost: 46, ctx: 130_000 },
      { sid: 'sess-agy-1', cumIn: 600_000, cumOut: 6_000, cumCache: 435_000, cumCost: 60, ctx: 140_000 },
      { sid: 'sess-agy-2', cumIn: 50_000, cumOut: 500, cumCache: 10_000, cumCost: 5, ctx: 60_000 },
    ];
    let turnIdx = 0;

    const fakeExec: AgyCliProcessExecutor = async (req) => {
      const t = scriptedTurns[turnIdx++]!;
      req.onEvent({ type: 'session', sessionId: t.sid, ts: Date.now() });
      req.onEvent({
        type: 'result',
        sessionId: t.sid,
        text: `Turn ${turnIdx} reply`,
        usage: {
          inputTokens: t.cumIn,
          outputTokens: t.cumOut,
          cacheReadTokens: t.cumCache,
          totalTokens: t.cumIn + t.cumOut + t.cumCache,
          contextTokens: t.ctx,
          usageKind: 'cumulative_session',
          costCents: t.cumCost,
        },
        ts: Date.now(),
      });
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-cum',
          kind: 'root',
          name: 'Master',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      for (let i = 1; i <= scriptedTurns.length; i += 1) {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent-cum', senderId: 'user', kind: 'input', payload: { text: `msg ${i}` } },
        });
        const res = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent-cum',
          sessionId: `cum-turn-${i}`,
          settingsPath,
          agyCliExecutor: fakeExec,
        });
        assert.equal(res.status, 'completed');
      }

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('agent-cum').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 6);

        // First 5 turns (same externalSessionId): per-turn input deltas MUST be [100k, 110k, 120k, 130k, 140k]
        const first5Inputs = asst.slice(0, 5).map((m) => Number(m.meta?.inputTokens));
        assert.deepEqual(first5Inputs, [100_000, 110_000, 120_000, 130_000, 140_000]);
        assert.equal(first5Inputs.reduce((a, b) => a + b, 0), 600_000, 'sum of 5 turn deltas must equal 600k, not 1,700k');

        // Output deltas: [1000, 1100, 1200, 1300, 1400] -> sum 6,000
        const first5Outputs = asst.slice(0, 5).map((m) => Number(m.meta?.outputTokens));
        assert.deepEqual(first5Outputs, [1_000, 1_100, 1_200, 1_300, 1_400]);

        // Cost deltas: [10, 11, 12, 13, 14] -> sum 60 (NOT 170!)
        const first5Costs = asst.slice(0, 5).map((m) => m.costCents);
        assert.deepEqual(first5Costs, [10, 11, 12, 13, 14]);

        // Point-in-time contextTokens MUST be preserved without differencing!
        const first5Ctx = asst.slice(0, 5).map((m) => Number(m.meta?.contextTokens));
        assert.deepEqual(first5Ctx, [100_000, 110_000, 120_000, 130_000, 140_000]);

        // Watermark on Turn 5 records raw cumulative 600k
        const wm5 = asst[4]?.meta?.sessionCumulativeUsage as { inputTokens?: number; costCents?: number } | undefined;
        assert.equal(wm5?.inputTokens, 600_000);
        assert.equal(wm5?.costCents, 60);

        // Turn 6 (new externalSessionId sess-agy-2): resets cleanly to fresh 50k input, 60k contextTokens, 5c cost
        assert.equal(asst[5]?.meta?.inputTokens, 50_000);
        assert.equal(asst[5]?.meta?.outputTokens, 500);
        assert.equal(asst[5]?.meta?.contextTokens, 60_000);
        assert.equal(asst[5]?.costCents, 5);

        // Actor spent_cents equals 60 + 5 = 65 cents (NOT O(N^2) 175 cents!)
        const actor = ro.actors.get('agent-cum');
        assert.equal(actor?.spentCents, 65);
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

  it('fails safe on session reset (current < prior) and never double-differences turn_total/step drivers (Claude, Codex)', async () => {
    // 1. Unit fail-safe: current < prior treats current as fresh delta (no negatives)
    const reset = reconcileCumulativeSessionUsage(
      { inputTokens: 15_000, outputTokens: 200, cacheReadTokens: 5_000, contextTokens: 20_000, costCents: 2, usageKind: 'cumulative_session' },
      { inputTokens: 300_000, outputTokens: 4_000, cacheReadTokens: 200_000, cacheWriteTokens: 0, totalTokens: 504_000, costCents: 30 },
      true,
    );
    assert.equal(reset.deltaApplied, false);
    assert.equal(reset.persistedUsage.inputTokens, 15_000);
    assert.equal(reset.persistedUsage.costCents, 2);
    assert.equal(reset.persistedUsage.contextTokens, 20_000);
    assert.equal(reset.sessionCumulativeUsage?.inputTokens, 15_000);

    // 2. End-to-end Claude turn_total driver: two resumed turns with growing per-turn counts MUST NOT be differenced
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3537-a1-claude-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    const claudeDriver = createSequenceDriver({
      id: 'oar-claude',
      continuationKey: 'claude',
      modelPrefix: 'claude',
      turns: [
        {
          sessionId: 'claude-sess-1',
          usage: { inputTokens: 2_000, outputTokens: 300, cacheReadTokens: 18_000, contextTokens: 20_000, costCents: 4, usageKind: 'turn_total' },
        },
        {
          sessionId: 'claude-sess-1',
          usage: { inputTokens: 5_000, outputTokens: 600, cacheReadTokens: 45_000, contextTokens: 50_000, costCents: 9, usageKind: 'turn_total' },
        },
      ],
    });
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'oar-claude',
      drivers: [{ driver: claudeDriver, aliases: ['claude', 'claude-cli'] }],
    });

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'claude-a1', kind: 'worker', name: 'Claude', status: 'idle', model: 'claude/sonnet', workDir: tmpDir, budgetCents: 5_000 },
      });
      const settingsPath = path.join(tmpDir, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({ dailyBudgetCents: 4 }));
      for (const sid of ['c1', 'c2']) {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'claude-a1', senderId: 'user', kind: 'user', payload: { text: `turn ${sid}` } },
        });
        const r = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'claude-a1', sessionId: sid, harnessRegistry: registry, settingsPath,
          env: { HOME: tmpDir, LEAF_MODE: 'server', ANTHROPIC_API_KEY: sid === 'c2' ? 'test-key' : '' } });
        assert.equal(r.status, 'completed');
      }
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('claude-a1').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 2);
        assert.equal(asst[0]?.meta?.inputTokens, 2_000);
        assert.equal(asst[1]?.meta?.inputTokens, 5_000, 'turn_total Claude driver must NOT be differenced');
        assert.equal(asst[1]?.meta?.cacheReadTokens, 45_000);
        assert.equal(asst[0]?.costCents, 0);
        assert.equal(asst[0]?.meta?.billingMode, 'subscription_estimated');
        assert.equal(asst[0]?.meta?.subscriptionEstimatedCents, 4);
        // Subscription CLI turns strip ambient ANTHROPIC_API_KEY before turnBillingMode,
        // so claude/sonnet stays subscription_estimated (0c billed, 9c estimated) and is not blocked by API dailyBudgetCents.
        assert.equal(asst[1]?.meta?.billingMode, 'subscription_estimated');
        assert.equal(asst[1]?.costCents, 0);
        assert.equal(asst[1]?.meta?.subscriptionEstimatedCents, 9);
        const totals = workspaceBudget(kdb.raw, { dailyBudgetCents: 10, monthlyBudgetCents: 10 });
        assert.equal(totals.daily.spentCents, 0);
        assert.equal(totals.monthly.spentCents, 0);
        assert.equal(asst[1]?.meta?.sessionCumulativeUsage, undefined);
        assert.equal(ro.actors.get('claude-a1')?.spentCents, 0);
        for (const key of ['test-key', '']) {
          await kClient.request({
            op: 'inbox.post',
            message: { targetActorId: 'claude-a1', senderId: 'user', kind: 'user', payload: { text: `after cap ${key || 'oauth'}` } },
          });
          const result = await runTurnLoop({
            dbPath, tracesDir, socketPath: sockPath, actorId: 'claude-a1', sessionId: key ? 'ambient-key' : 'oauth',
            harnessRegistry: registry, settingsPath, env: { HOME: tmpDir, LEAF_MODE: 'server', ANTHROPIC_API_KEY: key },
          });
          assert.equal(result.status, 'completed', result.reason);
        }
        assert.equal(ro.actors.get('claude-a1')?.spentCents, 0);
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

  it('computes ~93.6% cache hit ratio on real-shaped pi-core usage (fixing 45% double-count denominator bug) across PiAiModelProvider and runner-loop', async () => {
    // 1. Direct PiAiModelProvider test with real-shaped pi-ai usage (6.4k uncached + 93.6k cacheRead = 100k prompt -> 93.6%)
    const fakePiAi = (rawUsage: { input: number; output: number; cacheRead: number; cacheWrite: number }): PiAiRuntime => ({
      normalizeContext: (ctx) => ctx,
      loadApi: async () => ({
        stream: () => {
          const iter = {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text_delta', delta: 'ok' };
            },
            async result() {
              return {
                stopReason: 'stop',
                content: [{ type: 'text', text: 'ok' }],
                usage: rawUsage,
              };
            },
          };
          return iter;
        },
      }),
    });

    const provider1 = new PiAiModelProvider({
      kind: 'anthropic', api: 'anthropic-messages',
      apiKey: 'test-key',
      piAiRuntime: fakePiAi({ input: 6_400, output: 1_200, cacheRead: 93_600, cacheWrite: 0 }),
    });
    const res1 = await provider1.generate({
      model: 'claude-sonnet-4-5',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    assert.equal(res1.usage.inputTokens, 100_000);
    assert.equal(res1.usage.uncachedInputTokens, 6_400);
    assert.equal(res1.usage.cacheReadTokens, 93_600);
    assert.equal(res1.usage.cacheWriteTokens, 0);
    assert.ok(Math.abs((res1.usage.cacheHitRate ?? 0) - 0.936) < 1e-6, `expected 93.6% hit rate, got ${res1.usage.cacheHitRate}`);

    // With non-zero cacheWrite (4k uncached + 93.6k cacheRead + 2.4k cacheWrite = 100k -> 93.6%, NOT 93.6/196 = 47.8%)
    const provider2 = new PiAiModelProvider({
      kind: 'anthropic', api: 'anthropic-messages',
      apiKey: 'test-key',
      piAiRuntime: fakePiAi({ input: 4_000, output: 1_200, cacheRead: 93_600, cacheWrite: 2_400 }),
    });
    const res2 = await provider2.generate({
      model: 'claude-sonnet-4-5',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    assert.equal(res2.usage.inputTokens, 100_000);
    assert.equal(res2.usage.uncachedInputTokens, 4_000);
    assert.ok(Math.abs((res2.usage.cacheHitRate ?? 0) - 0.936) < 1e-6);

    // 2. Unified computePromptInputTokens / computeCacheHitRate across subset (pi-core), legacy pi-core, and additive (agy-cli)
    const legacyPiCore = { inputTokens: 100_000, outputTokens: 1_200, cacheReadTokens: 93_600, cacheWriteTokens: 0, totalTokens: 101_200 };
    assert.equal(computePromptInputTokens(legacyPiCore), 100_000);
    assert.ok(Math.abs(computeCacheHitRate(legacyPiCore) - 0.936) < 1e-6);

    const additiveAgy = { inputTokens: 6_400, outputTokens: 1_200, cacheReadTokens: 93_600, cacheWriteTokens: 0, contextTokens: 100_000, cacheSemantics: 'additive' as const };
    assert.equal(computePromptInputTokens(additiveAgy), 100_000);
    assert.ok(Math.abs(computeCacheHitRate(additiveAgy) - 0.936) < 1e-6);

    const telemetry = buildApiStepUsageTelemetry(res2.usage);
    assert.equal(telemetry.contextTokens, 100_000);
    assert.equal(telemetry.uncachedInputTokens, 4_000);
    assert.equal(telemetry.inputTokensIncludesCache, true);
    assert.ok(Math.abs(telemetry.cacheHitRate - 0.936) < 1e-6);

    // 3. End-to-end runner-loop persistence of pi-core usage
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3537-a1-example-core-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'api-a1', kind: 'worker', name: 'API', status: 'idle', model: 'api:anthropic/claude-sonnet-4-5', workDir: tmpDir, budgetCents: 5_000 },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'api-a1', senderId: 'user', kind: 'user', payload: { text: 'hello' } },
      });
      const mockProvider = new DeterministicMockProvider({
        steps: [{ text: 'cached reply', usage: { inputTokens: 100_000, outputTokens: 1_200, cacheReadTokens: 93_600, cacheWriteTokens: 0, costCents: 3 } }],
      });
      const turnRes = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'api-a1',
        sessionId: 'api-s1',
        provider: mockProvider,
      });
      assert.equal(turnRes.status, 'completed');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('api-a1').find((m) => m.role === 'assistant');
        assert.ok(asst);
        assert.equal(asst.meta?.contextTokens, 100_000);
        assert.equal(asst.meta?.uncachedInputTokens, 6_400);
        assert.ok(Math.abs(Number(asst.meta?.cacheHitRate) - 0.936) < 1e-6);
        assert.equal((asst.meta?.usage as { inputTokensIncludesCache?: boolean })?.inputTokensIncludesCache, true);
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

  it('Blocking Defect 1: resumed agy-cli turn running ctx compact mid-turn still subtracts prior watermark without crossing pre-turn compactBoundary', async () => {
    // 1. Unit check for findPriorSessionCumulativeUsage with compactedInTurn & stopAtCompactId
    const fakeStore = {
      messages: {
        listByActor: () => [
          {
            id: 'm0',
            role: 'assistant',
            kind: 'assistant',
            costCents: 5,
            meta: {
              agySessionId: 'sess-old',
              sessionCumulativeUsage: { inputTokens: 50_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 50_500, costCents: 5 },
            },
          },
          { id: 'cmp-prev', role: 'system', kind: 'compact', costCents: 0, meta: { content: 'prior compact' } },
          {
            id: 'm1',
            role: 'assistant',
            kind: 'assistant',
            costCents: 10,
            meta: {
              agySessionId: 'sess-active',
              sessionCumulativeUsage: { inputTokens: 100_000, outputTokens: 1_000, cacheReadTokens: 40_000, cacheWriteTokens: 0, totalTokens: 141_000, costCents: 10 },
            },
          },
          { id: 'cmp-mid-turn', role: 'system', kind: 'compact', costCents: 0, meta: { content: 'mid-turn compact' } },
        ],
      },
    } as unknown as Pick<ReadOnlyLocalStore, 'messages'>;

    // Without compactedInTurn, stops at cmp-mid-turn -> null
    assert.equal(findPriorSessionCumulativeUsage(fakeStore, 'a1', 'sess-active'), null);
    // With compactedInTurn + stopAtCompactId: 'cmp-prev', scans past cmp-mid-turn and finds m1
    const foundActive = findPriorSessionCumulativeUsage(fakeStore, 'a1', 'sess-active', {
      compactedInTurn: true,
      stopAtCompactId: 'cmp-prev',
    });
    assert.equal(foundActive?.inputTokens, 100_000);
    assert.equal(foundActive?.costCents, 10);
    // Must NEVER cross pre-turn compactBoundary ('cmp-prev') to reach m0 ('sess-old')
    const blockedOld = findPriorSessionCumulativeUsage(fakeStore, 'a1', 'sess-old', {
      compactedInTurn: true,
      stopAtCompactId: 'cmp-prev',
    });
    assert.equal(blockedOld, null);

    // 2. End-to-end resumed agy-cli turn that inserts a compact row mid-turn before settlement
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3537-a1-compact-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    let turnNum = 0;
    const fakeExec: AgyCliProcessExecutor = async (req) => {
      turnNum += 1;
      if (turnNum === 1) {
        req.onEvent({ type: 'session', sessionId: 'sess-cmp-1', ts: Date.now() });
        req.onEvent({
          type: 'result',
          sessionId: 'sess-cmp-1',
          text: 'Turn 1 done',
          usage: {
            inputTokens: 100_000,
            outputTokens: 1_000,
            cacheReadTokens: 20_000,
            totalTokens: 121_000,
            contextTokens: 120_000,
            usageKind: 'cumulative_session',
            costCents: 10,
          },
          ts: Date.now(),
        });
      } else if (turnNum === 2) {
        assert.ok(req.args.includes('sess-cmp-1'), 'Turn 2 must resume sess-cmp-1');
        // Simulate `ctx compact` executing mid-turn and writing a kind='compact' row BEFORE settlement
        await kClient.request({
          op: 'compact.commit',
          compact: {
            actorId: 'agent-cmp',
            turnId: req.env.LEAF_TURN_ID,
            leaseEpoch: Number(req.env.LEAF_LEASE_EPOCH),
            notes: [{ content: 'Mid-turn handoff summary' }],

          },
        });
        req.onEvent({ type: 'session', sessionId: 'sess-cmp-1', ts: Date.now() });
        req.onEvent({
          type: 'result',
          sessionId: 'sess-cmp-1',
          text: 'Compacted mid-turn and done',
          usage: {
            inputTokens: 220_000,
            outputTokens: 2_200,
            cacheReadTokens: 115_000,
            totalTokens: 337_200,
            contextTokens: 135_000,
            usageKind: 'cumulative_session',
            costCents: 22,
          },
          ts: Date.now(),
        });
      }
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-cmp',
          kind: 'root',
          name: 'CompactMaster',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      for (let i = 1; i <= 2; i += 1) {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent-cmp', senderId: 'user', kind: 'input', payload: { text: `compact msg ${i}` } },
        });
        const res = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent-cmp',
          sessionId: `cmp-turn-${i}`,
          settingsPath,
          agyCliExecutor: fakeExec,
        });
        assert.equal(res.status, 'completed');
      }

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('agent-cmp').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 2);
        assert.equal(asst[0]?.meta?.inputTokens, 100_000);
        assert.equal(asst[0]?.costCents, 10);

        // Turn 2 compacted mid-turn: MUST bill only the per-turn delta (120k input, 1.2k output, 95k cacheRead, 12c cost)
        assert.equal(asst[1]?.meta?.compactedInTurn, true);
        assert.equal(asst[1]?.meta?.inputTokens, 120_000, 'compactedInTurn must subtract prior watermark, not bill 220k');
        assert.equal(asst[1]?.meta?.outputTokens, 1_200);
        assert.equal(asst[1]?.meta?.cacheReadTokens, 95_000);
        assert.equal(asst[1]?.costCents, 12);
        assert.equal(asst[1]?.meta?.agySessionId, undefined);
        assert.equal(
          (asst[1]?.meta?.sessionCumulativeUsage as { inputTokens?: number; costCents?: number } | undefined)?.inputTokens,
          220_000,
          'P0-4: compactedInTurn must still preserve reconciled sessionCumulativeUsage watermark while clearing resume SID',
        );
        assert.equal(
          (asst[1]?.meta?.sessionCumulativeUsage as { inputTokens?: number; costCents?: number } | undefined)?.costCents,
          22,
        );
        assert.equal(ro.actors.get('agent-cmp')?.spentCents, 22, 'total spent must be 10 + 12 = 22c, not 32c');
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

  it('Blocking Defect 2: failed/aborted partial step usage preserves prior watermark downward, and omitted costCents/thinkingTokens carry forward', async () => {
    // 1. Unit check: !turnSucceeded + non-monotonic partial usage preserves priorWatermark
    const priorWm = {
      inputTokens: 200_000,
      outputTokens: 2_000,
      thinkingTokens: 500,
      cacheReadTokens: 150_000,
      cacheWriteTokens: 0,
      totalTokens: 352_500,
      costCents: 20,
    };
    const failedPartial = reconcileCumulativeSessionUsage(
      { inputTokens: 12_000, outputTokens: 150, cacheReadTokens: 5_000, usageKind: 'cumulative_session' },
      priorWm,
      true,
      { turnSucceeded: false },
    );
    assert.equal(failedPartial.deltaApplied, false);
    assert.deepEqual(failedPartial.sessionCumulativeUsage, priorWm, 'failed partial turn must preserve priorWatermark without overwriting downward');

    // 2. Unit check: Turn 2 omitting optional costCents & thinkingTokens carries them forward to Turn 3
    const t2Omit = reconcileCumulativeSessionUsage(
      { inputTokens: 310_000, outputTokens: 3_100, cacheReadTokens: 240_000, usageKind: 'cumulative_session' },
      priorWm,
      true,
      { turnSucceeded: true },
    );
    assert.equal(t2Omit.deltaApplied, true);
    assert.equal(t2Omit.persistedUsage.costCents, undefined);
    assert.equal(t2Omit.persistedUsage.thinkingTokens, undefined);
    assert.equal(t2Omit.sessionCumulativeUsage?.costCents, 20, 'prior costCents watermark must carry forward');
    assert.equal(t2Omit.sessionCumulativeUsage?.thinkingTokens, 500, 'prior thinkingTokens watermark must carry forward');

    const t3Resume = reconcileCumulativeSessionUsage(
      { inputTokens: 430_000, outputTokens: 4_300, thinkingTokens: 850, cacheReadTokens: 340_000, costCents: 43, usageKind: 'cumulative_session' },
      t2Omit.sessionCumulativeUsage!,
      true,
      { turnSucceeded: true },
    );
    assert.equal(t3Resume.deltaApplied, true);
    assert.equal(t3Resume.persistedUsage.thinkingTokens, 350, 'Turn 3 must subtract carried-forward thinkingTokens (850 - 500 = 350)');
    assert.equal(t3Resume.persistedUsage.costCents, 23, 'Turn 3 must subtract carried-forward costCents (43 - 20 = 23)');

    // 3. End-to-end: Turn 1 succeeds -> Turn 2 fails with partial step usage -> Turn 3 succeeds (omitting cost/thinking) -> Turn 4 succeeds
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3537-a1-partial-'));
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
      req.onEvent({ type: 'session', sessionId: 'sess-part-1', ts: Date.now() });
      if (callIdx === 1) {
        req.onEvent({
          type: 'result',
          sessionId: 'sess-part-1',
          text: 'Turn 1 ok',
          usage: {
            inputTokens: 100_000,
            outputTokens: 1_000,
            thinkingTokens: 500,
            cacheReadTokens: 80_000,
            totalTokens: 181_500,
            contextTokens: 180_000,
            usageKind: 'cumulative_session',
            costCents: 10,
          },
          ts: Date.now(),
        });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
      }
      if (callIdx === 2) {
        // Interrupted/failed turn before `result` arrives: emits only partial step usage < prior watermark
        req.onEvent({
          type: 'usage',
          scope: 'step',
          usage: {
            inputTokens: 12_000,
            outputTokens: 150,
            cacheReadTokens: 5_000,
            totalTokens: 17_150,
            contextTokens: 17_000,
          },
          ts: Date.now(),
        });
        return { exitCode: 1, signal: null, timedOut: false, aborted: false, stderr: 'process crashed mid-turn', durationMs: 10 };
      }
      if (callIdx === 3) {
        // Resumed turn succeeds, omitting optional costCents & thinkingTokens
        req.onEvent({
          type: 'result',
          sessionId: 'sess-part-1',
          text: 'Turn 3 ok',
          usage: {
            inputTokens: 210_000,
            outputTokens: 2_100,
            cacheReadTokens: 170_000,
            totalTokens: 382_100,
            contextTokens: 190_000,
            usageKind: 'cumulative_session',
          },
          ts: Date.now(),
        });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
      }
      // Turn 4 resumes and emits thinkingTokens + costCents again
      req.onEvent({
        type: 'result',
        sessionId: 'sess-part-1',
        text: 'Turn 4 ok',
        usage: {
          inputTokens: 330_000,
          outputTokens: 3_300,
          thinkingTokens: 850,
          cacheReadTokens: 275_000,
          totalTokens: 609_150,
          contextTokens: 205_000,
          usageKind: 'cumulative_session',
          costCents: 33,
        },
        ts: Date.now(),
      });
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-part',
          kind: 'root',
          name: 'PartialMaster',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      // Turn 1
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-part', senderId: 'user', kind: 'input', payload: { text: 'msg 1' } },
      });
      const r1 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'agent-part', sessionId: 'p-1', settingsPath, agyCliExecutor: fakeExec });
      assert.equal(r1.status, 'completed');

      // Turn 2 (fails with partial step usage; retryMaxAttempts=1 so inbox drains or keep retry)
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-part', senderId: 'user', kind: 'input', payload: { text: 'msg 2' } },
      });
      const r2 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'agent-part', sessionId: 'p-2', settingsPath, agyCliExecutor: fakeExec, retryMaxAttempts: 1 });
      assert.equal(r2.status, 'failed');

      // Turn 3 (resumes sess-part-1; omits costCents & thinkingTokens)
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-part', senderId: 'user', kind: 'input', payload: { text: 'msg 3' } },
      });
      const r3 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'agent-part', sessionId: 'p-3', settingsPath, agyCliExecutor: fakeExec });
      assert.equal(r3.status, 'completed');

      // Turn 4 (resumes sess-part-1; includes costCents & thinkingTokens)
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-part', senderId: 'user', kind: 'input', payload: { text: 'msg 4' } },
      });
      const r4 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'agent-part', sessionId: 'p-4', settingsPath, agyCliExecutor: fakeExec });
      assert.equal(r4.status, 'completed');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('agent-part').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 4);

        // Turn 2 (failed partial): watermark preserved at Turn 1's 100k (NOT overwritten down to 12k!)
        const wm2 = asst[1]?.meta?.sessionCumulativeUsage as { inputTokens?: number; costCents?: number; thinkingTokens?: number } | undefined;
        assert.equal(wm2?.inputTokens, 100_000);
        assert.equal(wm2?.costCents, 10);
        assert.equal(wm2?.thinkingTokens, 500);

        // Turn 3: exact delta from Turn 1's 100k -> 110k input (NOT 198k or 210k!), and carried forward costCents=10 & thinkingTokens=500
        assert.equal(asst[2]?.meta?.inputTokens, 110_000);
        assert.equal(asst[2]?.meta?.outputTokens, 1_100);
        assert.equal(asst[2]?.meta?.cacheReadTokens, 90_000);
        assert.equal(asst[2]?.costCents, 0);
        const wm3 = asst[2]?.meta?.sessionCumulativeUsage as { inputTokens?: number; costCents?: number; thinkingTokens?: number } | undefined;
        assert.equal(wm3?.inputTokens, 210_000);
        assert.equal(wm3?.costCents, 10);
        assert.equal(wm3?.thinkingTokens, 500);

        // Turn 4: exact delta from carried-forward thinkingTokens (350) and costCents (23) -> total spent 10 + 0 + 0 + 23 = 33c
        assert.equal(asst[3]?.meta?.inputTokens, 120_000);
        assert.equal(asst[3]?.meta?.thinkingTokens, 350);
        assert.equal(asst[3]?.costCents, 23);
        assert.equal(ro.actors.get('agent-part')?.spentCents, 33);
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

  it('Blocking Defect 3: step+result (or legacy) row followed by agy 1.5.25 result-only row (total_tokens excluding cache_read_tokens) still applies delta cleanly', () => {
    // Turn 1: step+result or legacy row where totalTokens INCLUDES cacheReadTokens (10k + 1k + 90k = 101k)
    const turn1Watermark = {
      inputTokens: 10_000,
      outputTokens: 1_000,
      cacheReadTokens: 90_000,
      cacheWriteTokens: 0,
      totalTokens: 101_000,
      costCents: 10,
    };
    // Turn 2: real agy 1.5.25 result-only row where total_tokens = input + output = 17k (excludes 180k cache_read_tokens)
    const turn2 = reconcileCumulativeSessionUsage(
      {
        inputTokens: 15_000,
        outputTokens: 2_000,
        cacheReadTokens: 180_000,
        cacheWriteTokens: 0,
        totalTokens: 17_000,
        contextTokens: 195_000,
        usageKind: 'cumulative_session',
        costCents: 18,
      },
      turn1Watermark,
      true,
    );
    assert.equal(turn2.deltaApplied, true, 'incompatible totalTokens convention must NOT break monotonicity');
    assert.equal(turn2.persistedUsage.inputTokens, 5_000);
    assert.equal(turn2.persistedUsage.outputTokens, 1_000);
    assert.equal(turn2.persistedUsage.cacheReadTokens, 90_000);
    assert.equal(turn2.persistedUsage.totalTokens, 96_000, 'persisted delta totalTokens computed cleanly from component deltas');
    assert.equal(turn2.persistedUsage.costCents, 8);
    assert.equal(turn2.persistedUsage.contextTokens, 195_000);

    // Reverse transition: Turn 2 (total=17k, excluding cache) -> Turn 3 step+result (total=290k, including cache)
    const turn3 = reconcileCumulativeSessionUsage(
      {
        inputTokens: 22_000,
        outputTokens: 3_000,
        cacheReadTokens: 265_000,
        cacheWriteTokens: 0,
        totalTokens: 290_000,
        contextTokens: 287_000,
        usageKind: 'cumulative_session',
        costCents: 27,
      },
      turn2.sessionCumulativeUsage!,
      true,
    );
    assert.equal(turn3.deltaApplied, true);
    assert.equal(turn3.persistedUsage.inputTokens, 7_000);
    assert.equal(turn3.persistedUsage.outputTokens, 1_000);
    assert.equal(turn3.persistedUsage.cacheReadTokens, 85_000);
    // Must be component delta (7k + 1k + 85k = 93k), NOT 290k - 17k = 273k!
    assert.equal(turn3.persistedUsage.totalTokens, 93_000);
    assert.equal(turn3.persistedUsage.costCents, 9);
  });

  it('resumed cumulative session (10c -> 22c) hitting EXTERNAL compact in Turn 2 bills delta 12c (total 22c, NOT 32c)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r3-p02-ext-cmp-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ model: 'agy/gemini-4-neon', runtimeMode: 'agy-cli' }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1 });
    await server.start();
    const kClient = new KernelClient(sockPath);

    let callCount = 0;
    const fakeExec: AgyCliProcessExecutor = async (req) => {
      callCount += 1;
      if (callCount === 1) {
        req.onEvent({ type: 'session', sessionId: 'agy-ext-cmp-session-1', ts: Date.now() });
        req.onEvent({
          type: 'result',
          sessionId: 'agy-ext-cmp-session-1',
          text: 'Turn 1 complete.',
          usage: {
            inputTokens: 100_000,
            outputTokens: 1_000,
            cacheReadTokens: 80_000,
            cacheWriteTokens: 0,
            totalTokens: 181_000,
            contextTokens: 100_000,
            costCents: 10,
            usageKind: 'cumulative_session',
          },
          ts: Date.now(),
        });
        return { exitCode: 0, signal: null, stderr: '', durationMs: 20, aborted: false, timedOut: false };
      }
      // Turn 2: an EXTERNAL compact (no turnId / leaseEpoch receipt!) lands while Turn 2 is running!
      await kClient.request({
        op: 'compact.commit',
        compact: {
          actorId: 'agent-ext-cmp',
          notes: [{ content: 'External admin compaction mid-Turn-2', sources: ['ext-1'] }],

        },
      });
      req.onEvent({ type: 'session', sessionId: 'agy-ext-cmp-session-1', ts: Date.now() });
      req.onEvent({
        type: 'result',
        sessionId: 'agy-ext-cmp-session-1',
        text: 'Turn 2 after external compact.',
        usage: {
          inputTokens: 220_000,
          outputTokens: 2_200,
          cacheReadTokens: 175_000,
          cacheWriteTokens: 0,
          totalTokens: 397_200,
          contextTokens: 120_000,
          costCents: 22,
          usageKind: 'cumulative_session',
        },
        ts: Date.now(),
      });
      return { exitCode: 0, signal: null, stderr: '', durationMs: 20, aborted: false, timedOut: false };
    };

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-ext-cmp',
          kind: 'root',
          name: 'ExtCmpMaster',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      // Turn 1: bills 10c
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-ext-cmp', senderId: 'user', kind: 'input', payload: { text: 'turn 1 work' } },
      });
      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent-ext-cmp',
        sessionId: 'ext-cmp-turn-1',
        settingsPath,
        agyCliExecutor: fakeExec,
      });
      assert.equal(r1.status, 'completed');

      // Turn 2: external compact occurs -> conflict aborts semantic completion, AND MUST bill ONLY delta 12c (total 22c, NOT 32c)!
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-ext-cmp', senderId: 'user', kind: 'input', payload: { text: 'turn 2 work' } },
      });
      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent-ext-cmp',
        sessionId: 'ext-cmp-turn-2',
        settingsPath,
        agyCliExecutor: fakeExec,
      });
      assert.equal(r2.status, 'interrupted');
      assert.equal(r2.reason, 'context_compacted_conflict');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('agent-ext-cmp').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 2);
        assert.equal(asst[0]?.costCents, 10);
        assert.equal(asst[1]?.costCents, 12, 'Turn 2 with external compact MUST bill delta 12c, NOT full 22c');
        assert.equal(asst[1]?.meta?.inputTokens, 120_000, 'Turn 2 MUST subtract Turn 1 cumulative watermark');
        assert.equal(ro.actors.get('agent-ext-cmp')?.spentCents, 22, 'total spent MUST be 22c, NOT 32c');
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

  it('silent resume mismatch with side effects (requested A=10c, upstream opened B=22c) bills B full 22c against B watermark, NOT 12c against A', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r5-p0-n5-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ runtime: { mode: 'agy-cli' } }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-mismatch-bill',
          kind: 'root',
          name: 'MismatchBill',
          status: 'idle',
          model: 'agy/gemini-3-pro',
          budgetCents: 1000,
        },
      });

      const requestedResumeIds: Array<string | undefined> = [];
      let seqCounter = 0;
      let openCount = 0;
      const caps: HarnessCapabilities = {
        transport: 'in-process',
        supportsResume: true,
        supportsFork: false,
        supportsSteer: 'cancel_resend',
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: false,
        supportsLiveModelSwitch: false,
        supportsLiveEffortSwitch: false,
        supportsLivePermissionSwitch: false,
        supportsNativeSandbox: true,
        attribution: 'none',
        queue: { durable: false },
        refusedOptions: {},
      };
      const mismatchDriver: HarnessDriver = {
        id: 'agy-stream-json',
        transport: 'in-process',
        continuationKey: 'agy',
        probe: async (): Promise<DriverInstallation> => ({ driverId: 'agy-stream-json', transport: 'in-process', available: true }),
        capabilities: () => caps,
        matchesModel: (model) => model.toLowerCase().startsWith('agy/'),
        normalizeModel: (model) => model.replace(/^agy\//i, ''),
        async open(openOpts: HarnessOpenOptions): Promise<HarnessSessionSpi> {
          openCount += 1;
          requestedResumeIds.push(openOpts.sessionId);
          const isTurn1 = openCount === 1;
          // Turn 1 opens sess-A (10c). Turn 2 receives resume='sess-A' but silently opens fresh 'sess-B' (22c) + tool side effect!
          const actualSid = isTurn1 ? 'sess-A' : 'sess-B';
          const usage = isTurn1
            ? { inputTokens: 100_000, outputTokens: 1_000, cacheReadTokens: 0, totalTokens: 101_000, contextTokens: 100_000, costCents: 10, usageKind: 'cumulative_session' as const }
            : { inputTokens: 220_000, outputTokens: 2_200, cacheReadTokens: 0, totalTokens: 222_200, contextTokens: 220_000, costCents: 22, usageKind: 'cumulative_session' as const };
          const retained: RawRecord[] = [];
          const observers = new Set<(rec: RawRecord) => void>();
          const emit = (rec: RawRecord) => {
            retained.push(rec);
            for (const fn of [...observers]) fn(rec);
          };
          return {
            driverId: 'agy-stream-json',
            externalSessionId: actualSid,
            capabilities: caps,
            setInteractionHandler: () => {},
            records: () => retained,
            subscribeRaw: (obs) => {
              observers.add(obs);
              return () => observers.delete(obs);
            },
            prompt: async (input) => {
              emit({
                kind: 'frame',
                sessionId: actualSid,
                agentPath: [],
                seq: ++seqCounter,
                receivedAt: Date.now(),
                frameType: 'agy/init',
                native: {},
                events: [{ type: 'session_opened', externalSessionId: actualSid, resumed: false }],
              });
              if (!isTurn1) {
                // Emit a real tool side-effect so silent resume mismatch keeps Turn 2's result & clears future resume!
                emit({
                  kind: 'frame',
                  sessionId: actualSid,
                  agentPath: [],
                  seq: ++seqCounter,
                  receivedAt: Date.now(),
                  frameType: 'agy/tool',
                  native: {},
                  events: [
                    { type: 'tool_started', callId: 'tc-b1', toolName: 'bash', input: { raw: { command: 'echo side-effect' } } },
                    { type: 'tool_ended', callId: 'tc-b1', toolName: 'bash', output: { raw: 'side-effect' } },
                  ],
                });
              }
              emit({
                kind: 'frame',
                sessionId: actualSid,
                agentPath: [],
                seq: ++seqCounter,
                receivedAt: Date.now(),
                frameType: 'agy/result',
                native: { usage },
                events: [
                  { type: 'usage_updated', usage, usageKind: usage.usageKind, contextTokens: usage.contextTokens },
                  { type: 'turn_ended', outcome: 'completed', finalText: isTurn1 ? 'reply-A' : 'reply-B-side-effect' },
                ],
              });
              return { ok: true, requestId: input.inputId };
            },
            abort: async () => ({ ok: true, requestId: 'abort' }),
            queue: async ({ inputId }) => ({ ok: false, requestId: inputId }),
            dispose: async () => {},
          };
        },
      };
      const harnessRegistry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'agy-stream-json',
        drivers: [{ driver: mismatchDriver, aliases: ['agy', 'agy-cli'] }],
      });

      // Turn 1: establishes session A with 10c cumulative watermark
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-mismatch-bill', senderId: 'user', kind: 'input', payload: { text: 'turn 1 on A' } },
      });
      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent-mismatch-bill',
        sessionId: 'mm-turn-1',
        settingsPath,
        harnessRegistry,
      });
      assert.equal(r1.status, 'completed');

      // Turn 2: requests resume of A, upstream silently opens B (22c) with tool side effects
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-mismatch-bill', senderId: 'user', kind: 'input', payload: { text: 'turn 2 mismatch to B' } },
      });
      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent-mismatch-bill',
        sessionId: 'mm-turn-2',
        settingsPath,
        harnessRegistry,
      });
      assert.equal(r2.status, 'completed');
      assert.deepEqual(requestedResumeIds, [undefined, 'sess-A'], 'Turn 2 must have requested resume of sess-A');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('agent-mismatch-bill').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 2);
        assert.equal(asst[0]?.costCents, 10);
        assert.equal(asst[0]?.meta?.agySessionId, 'sess-A');
        assert.equal(asst[1]?.meta?.agySessionId, undefined, 'mismatched session B MUST NOT be persisted for future resume');
        assert.equal(asst[1]?.meta?.usageOwnerSessionId, 'sess-B', 'usageOwnerSessionId MUST track actual upstream session B');
        assert.equal(asst[1]?.costCents, 22, 'Session B MUST be billed full 22c against B watermark (0), NOT 12c against A watermark (10c)');
        assert.equal(asst[1]?.meta?.inputTokens, 220_000, 'Session B inputTokens MUST NOT subtract A baseline');
        assert.equal(ro.actors.get('agent-mismatch-bill')?.spentCents, 32, 'total actor spend MUST be 10c + 22c = 32c');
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

describe('Runner Turn Telemetry (5-stage timing, issueId inheritance, errorCode, promptTruncation)', () => {
  it('merges overlapping parallel tool intervals without double-counting and satisfies stage sum invariant', () => {
    // Parallel tools: [1000, 1400] and [1200, 1600] -> union [1000, 1600] = 600ms (NOT 800ms)
    // Plus disjoint tool [1800, 2000] = 200ms -> total toolExecMs = 800ms
    assert.equal(
      mergeIntervalsMs([
        [1000, 1400],
        [1200, 1600],
        [1800, 2000],
      ]),
      800,
    );
    assert.equal(mergeIntervalsMs([]), 0);

    const tracker = createTurnTimingTracker({
      turnStartedAtMs: 10_000,
      earliestInboxCreatedAtMs: 9_250,
    });
    tracker.markSpawnReady(10_120);
    tracker.markPromptDispatched(10_150);
    tracker.markFirstStreamEvent(10_350);
    // Two overlapping parallel tool calls
    tracker.onToolStart('c1', 10_400);
    tracker.onToolStart('c2', 10_500);
    tracker.onToolEnd('c1', 10_800);
    tracker.onToolEnd('c2', 10_900);
    // Disjoint third tool call
    tracker.onToolStart('c3', 11_100);
    tracker.onToolEnd('c3', 11_300);

    const timing = tracker.finalize({ turnEndedAtMs: 12_000 });
    assert.equal(timing.inboxQueueWaitMs, 750);
    assert.equal(timing.harnessSpawnMs, 120);
    assert.equal(timing.llmTtftMs, 200); // 10350 - 10150
    assert.equal(timing.toolExecMs, 700); // [10400,10900]=500 + [11100,11300]=200
    assert.equal(timing.turnWallMs, 2000);
    assert.equal(timing.thinkingMs, 2000 - 120 - 700); // 1180
    assert.equal(timing.harnessSpawnMs + timing.thinkingMs + timing.toolExecMs, timing.turnWallMs);
    assert.equal(timing.toolCallCount, 3);
  });

  it('sets llmTtftMs to null when a turn exits before emitting any model or tool event', () => {
    const tracker = createTurnTimingTracker({
      turnStartedAtMs: 5_000,
      earliestInboxCreatedAtMs: null,
    });
    tracker.markSpawnReady(5_050);
    tracker.markPromptDispatched(5_060);
    const timing = tracker.finalize({ turnEndedAtMs: 5_400 });
    assert.equal(timing.inboxQueueWaitMs, 0);
    assert.equal(timing.harnessSpawnMs, 50);
    assert.equal(timing.llmTtftMs, null);
    assert.equal(timing.toolExecMs, 0);
    assert.equal(timing.thinkingMs, 350);
    assert.equal(timing.turnWallMs, 400);
    assert.equal(timing.toolCallCount, 0);
  });

  it('ignores scheduled timer sleep (deliverAt > createdAt) when computing inboxQueueWaitMs', () => {
    const createdAt = 1_000_000;
    const deliverAt = createdAt + 3 * 3_600_000; // scheduled 3 hours later
    const earliest = computeEarliestInboxCreatedAtMs([{ createdAt, deliverAt }]);
    assert.equal(earliest, deliverAt);
    const tracker = createTurnTimingTracker({
      turnStartedAtMs: deliverAt + 125,
      earliestInboxCreatedAtMs: earliest,
    });
    const timing = tracker.finalize({ turnEndedAtMs: deliverAt + 625 });
    assert.equal(timing.inboxQueueWaitMs, 125, 'must measure wait from deliverAt, not 3h timer sleep');
  });

  it('B3: resetAttempt resets attempt anchor and spawn/dispatch/TTFT markers while preserving inboxQueueWaitMs', () => {
    const tracker = createTurnTimingTracker({
      turnStartedAtMs: 10_000,
      earliestInboxCreatedAtMs: 9_800,
    });
    // Attempt 1 fails after spawning and running a tool
    tracker.markSpawnReady(10_500);
    tracker.markPromptDispatched(10_600);
    tracker.markFirstStreamEvent(10_900);
    tracker.onToolStart('old-tool', 11_000);
    tracker.onToolEnd('old-tool', 11_500);

    // Retry Attempt 2 starts at 12_000
    tracker.resetAttempt(12_000);
    tracker.markSpawnReady(12_100);
    tracker.markPromptDispatched(12_150);
    tracker.markFirstStreamEvent(12_350);
    tracker.onToolStart('new-tool', 12_400);
    tracker.onToolEnd('new-tool', 12_600);

    const timing = tracker.finalize({ turnEndedAtMs: 13_000, durationMs: 1_000 });
    assert.equal(timing.inboxQueueWaitMs, 200, 'inboxQueueWaitMs must stay anchored to original turnStartedAtMs');
    assert.equal(timing.harnessSpawnMs, 100, 'Attempt 2 spawn must be measured from attemptStartedAtMs (12100-12000)');
    assert.equal(timing.llmTtftMs, 200, 'Attempt 2 TTFT must honor Attempt 2 markPromptDispatched (12350-12150)');
    assert.equal(timing.toolExecMs, 200, 'Attempt 1 tool interval must be cleared');
    assert.equal(timing.toolCallCount, 1);
    assert.equal(timing.thinkingMs, 700);
    assert.equal(timing.harnessSpawnMs + timing.thinkingMs + timing.toolExecMs, timing.turnWallMs);
  });

  it('records clipped-only continuity truncation (keptClippedEntries > 0, droppedEntries === 0) via Head60/Tail40 and tight maxBytes', () => {
    const dir = makeTmpDir('leaf-i3586-nb6-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('nb6-actor', 'worker', 'NB6', NULL, NULL, 'idle', 'agy/gemini-4-neon', '/tmp', -1, 0, ?)`,
          )
          .run(now);
        kdb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
             VALUES ('m-nb6', 'nb6-actor', 't1', 'user', 'user', ?, NULL, 100, 0, ?, '{}')`,
          )
          .run(`HEAD_NB6_${'X'.repeat(1800)}_TAIL_NB6`, now);
      });
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        // 1. Head60/Tail40 clipping under bounded maxBytes fires onTruncation with droppedEntries === 0
        const truncs: PromptTruncationInfo[] = [];
        const hist = buildAgyContinuityHistory(ro, 'nb6-actor', {
          maxBytes: 512,
          onTruncation: (info) => truncs.push(info),
        });
        assert.ok(hist && hist.includes('HEAD_NB6_') && hist.includes('_TAIL_NB6'));
        assert.match(hist, /…\[omitted \d+ bytes; use ctx show m-nb6\]…/);
        assert.equal(truncs.length, 1, 'clipped-only Head60/Tail40 entry must fire onTruncation');
        assert.equal(truncs[0]!.truncated, true);
        assert.equal(truncs[0]!.droppedEntries, 0);
        const merged = mergePromptTruncations(truncs);
        assert.ok(merged && merged.truncated === true, 'mergePromptTruncations must preserve clipped-only truncation');

        // 2. Ultra-tight maxBytes (<256B body budget) tail-trimming also preserves ellipsis & onTruncation telemetry
        const tightTruncs: PromptTruncationInfo[] = [];
        const tightHist = buildAgyContinuityHistory(ro, 'nb6-actor', {
          maxBytes: 120,
          onTruncation: (info) => tightTruncs.push(info),
        });
        assert.ok(tightHist && tightHist.includes('…') && tightHist.includes('_TAIL_NB6'));
        assert.equal(tightTruncs.length, 1);
        assert.equal(tightTruncs[0]!.truncated, true);
        assert.equal(tightTruncs[0]!.droppedEntries, 0);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('inherits issueId from actor.issueId and drained inbox refId/payload', () => {
    // 1. Actor-bound delegate worker with plain inbox message (no refId/payload.issueId)
    assert.equal(
      resolveEffectiveTurnIssueId({
        actor: { issueId: 'i3586' },
        peekedInbox: [
          {
            seq: 1,
            targetActorId: 'del-worker-1',
            senderId: 'proj-1',
            kind: 'delegate',
            refId: null,
            payload: { goal: 'implement phase 2' },
            readUrgency: 'now',
            deliverAt: 1000,
            dedupKey: null,
            drainedAt: null,
            createdAt: 1000,
          },
        ],
      }),
      'I3586',
    );

    // 2. Explicit inbox refId wins when consistent
    assert.equal(
      resolveEffectiveTurnIssueId({
        actor: { issueId: 'I1000' },
        peekedInbox: [
          {
            seq: 2,
            targetActorId: 'del-worker-1',
            senderId: 'proj-1',
            kind: 'issue_say',
            refId: 'I2222',
            payload: { text: 'follow-up' },
            readUrgency: 'now',
            deliverAt: 1000,
            dedupKey: null,
            drainedAt: null,
            createdAt: 1000,
          },
        ],
      }),
      'I2222',
    );

    // 3. Fallback scan ignores non-issue piggyback when one issue-bearing item exists
    assert.equal(
      resolveEffectiveTurnIssueId({
        actor: { issueId: null },
        peekedInbox: [
          {
            seq: 3,
            targetActorId: 'proj-1',
            senderId: 'root',
            kind: 'message',
            refId: null,
            payload: { text: 'ping' },
            readUrgency: 'now',
            deliverAt: 1000,
            dedupKey: null,
            drainedAt: null,
            createdAt: 1000,
          },
          {
            seq: 4,
            targetActorId: 'proj-1',
            senderId: 'root',
            kind: 'goal',
            refId: 'I3586',
            payload: { text: 'ship it' },
            readUrgency: 'now',
            deliverAt: 1001,
            dedupKey: null,
            drainedAt: null,
            createdAt: 1001,
          },
        ],
      }),
      'I3586',
    );
  });

  it('classifies structured errorCode deterministically across failure modes', () => {
    assert.equal(classifyTurnErrorCode({ mode: 'harness', rawCli: 'agy', exitCode: 0 }), undefined);
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        exitCode: 1,
        promptRejectCode: 'busy',
        text: 'turn_already_active: another turn is running',
      }),
      'turn_already_active',
    );
    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'agy', exitCode: 1, failed: true, text: 'crash' }),
      'agy_cli_exit_1',
    );
    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'claude', exitCode: 2, failed: true }),
      'harness_nonzero_exit',
    );
    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'agy', timedOut: true, streamEventsCount: 0 }),
      'ttft_timeout',
    );
    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'agy', timedOut: true, streamEventsCount: 4 }),
      'timeout',
    );
    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'agy', aborted: true, interruptReason: 'user_input_interrupt' }),
      'user_abort',
    );
    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'agy', accountFatal: { errorCode: 'HTTP_403' } }),
      'account_fatal',
    );
    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'agy', isQuotaOrRateLimit: true }),
      'rate_limited',
    );
    assert.equal(
      classifyTurnErrorCode({ mode: 'api', failed: true, httpStatus: 503, reason: 'provider_error: 503' }),
      'provider_5xx',
    );
  });

  it('records promptTruncation for continuity history and pinned memory caps', () => {
    const dir = makeTmpDir('leaf-i3586-trunc-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, issue_id, updated_at)
             VALUES ('del-1', 'worker', 'Worker', 'root', 'root', 'idle', 'agy/gemini-4-neon', '/tmp', -1, 0, 'I3586', ?)`,
          )
          .run(now);
        const insMsg = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES (?, 'del-1', 't1', ?, ?, ?, NULL, 100, 0, ?, '{}')`,
        );
        for (let i = 0; i < 6; i += 1) {
          insMsg.run(`m-${i}`, i % 2 === 0 ? 'user' : 'assistant', i % 2 === 0 ? 'user' : 'assistant', `Entry ${i}: ${'A'.repeat(400)}`, now + i);
        }
        const insNote = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES (?, 'del-1', NULL, 'system', 'note', ?, NULL, 100, 0, ?, ?)`,
        );
        for (let i = 0; i < 4; i += 1) {
          insNote.run(
            `note-${i}`,
            `Memory body ${i}: ${'M'.repeat(200)}`,
            now + 100 + i,
            JSON.stringify({ systemPin: true, scope: 'all', topic: `Topic ${i}`, content: `Memory body ${i}: ${'M'.repeat(200)}` }),
          );
        }
      });

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = ro.actors.get('del-1');
        assert.equal(actor?.issueId, 'I3586');

        const historyTruncs: PromptTruncationInfo[] = [];
        const hist = buildAgyContinuityHistory(ro, 'del-1', {
          maxBytes: 900,
          onTruncation: (info) => historyTruncs.push(info),
        });
        assert.ok(hist && Buffer.byteLength(hist, 'utf8') <= 900);
        assert.equal(historyTruncs.length, 1);
        assert.equal(historyTruncs[0]!.truncated, true);
        assert.ok(historyTruncs[0]!.rawBytes > historyTruncs[0]!.keptBytes);
        assert.ok(historyTruncs[0]!.droppedEntries >= 3);

        const memTruncs: PromptTruncationInfo[] = [];
        const rootCoord = { ...actor!, id: 'root', kind: 'root' as const, parentId: null, projectId: null };
        buildSystemPrompt({
          actor: rootCoord,
          model: 'agy/gemini-4-neon',
          store: ro,
          maxMemoryChars: 350,
          onTruncation: (info) => memTruncs.push(info),
        });
        assert.equal(memTruncs.length, 1);
        assert.equal(memTruncs[0]!.truncated, true);
        assert.ok(memTruncs[0]!.droppedEntries >= 2);

        const merged = mergePromptTruncations([...historyTruncs, ...memTruncs]);
        assert.ok(merged);
        assert.equal(merged.truncated, true);
        assert.equal(merged.droppedEntries, historyTruncs[0]!.droppedEntries + memTruncs[0]!.droppedEntries);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists meta.timing, inherited meta.issueId, and meta.errorCode end-to-end in native harness and API turns', async () => {
    const dir = makeTmpDir('leaf-i3586-e2e-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sock = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sock,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    await server.start();
    const admin = new KernelClient(sock);
    await admin.connect();

    try {
      const inboxCreatedAt = Date.now() - 250;
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: dir, budgetCents: 10000, spentCents: 0 },
      });
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'del-sim-worker', kind: 'worker', name: 'Agy Worker', parentId: 'root', projectId: 'root', status: 'idle', model: 'agy/gemini-4-neon', workDir: dir, budgetCents: 10000, spentCents: 0 },
      });
      db.raw.prepare(`UPDATE actors SET issue_id = 'I3586' WHERE id = 'del-sim-worker'`).run();
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('del-sim-worker', 'root', 'delegate', NULL, '{"goal":"do work"}', 'now', ?, ?)`,
        )
        .run(inboxCreatedAt, inboxCreatedAt);

      // 1. Completed native harness turn with parallel tool calls & TTFT
      const okRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'del-sim-worker',
        sessionId: 'sess-agy-ok',
        runtimeMode: 'agy-cli',
        env: { ...process.env, LEAF_AGY_SEED_HOME: dir },
        agyCliExecutor: async (req) => {
          const t0 = Date.now();
          req.onEvent({ type: 'thinking', text: 'planning', ts: t0 + 25 });
          req.onEvent({ type: 'tool_start', toolName: 'bash', callId: 't1', input: { cmd: 'ls' }, ts: t0 + 40 });
          req.onEvent({ type: 'tool_start', toolName: 'read', callId: 't2', input: { path: 'a.ts' }, ts: t0 + 60 });
          req.onEvent({ type: 'tool_end', toolName: 'bash', callId: 't1', output: 'ok', ts: t0 + 100 });
          req.onEvent({ type: 'tool_end', toolName: 'read', callId: 't2', output: 'ok', ts: t0 + 140 });
          req.onEvent({ type: 'text_delta', text: 'Done!', ts: t0 + 150 });
          req.onEvent({
            type: 'usage',
            usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0, costCents: 0 },
          });
          req.onEvent({ type: 'result', text: 'Done!' });
          return { exitCode: 0, stderr: '', durationMs: 10_000 };
        },
      });
      assert.equal(okRes.status, 'completed', `expected completed, got ${okRes.status} (${okRes.reason})`);

      const rowOk = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = 'msg:sess-agy-ok:a1'`)
        .get() as { meta: string };
      const metaOk = JSON.parse(rowOk.meta) as Record<string, any>;
      assert.equal(metaOk.issueId, 'I3586', 'must inherit actor.issue_id onto messages_meta.meta');
      assert.equal(metaOk.errorCode, undefined);
      assert.ok(metaOk.timing, 'must persist meta.timing');
      assert.ok(metaOk.timing.inboxQueueWaitMs >= 200);
      assert.equal(metaOk.timing.toolExecMs, 100, 'parallel [40,100] U [60,140] = 100ms');
      assert.equal(metaOk.timing.toolCallCount, 2);
      assert.equal(typeof metaOk.timing.llmTtftMs, 'number');
      assert.equal(
        metaOk.timing.harnessSpawnMs + metaOk.timing.thinkingMs + metaOk.timing.toolExecMs,
        metaOk.timing.turnWallMs,
      );

      // 2. Failed native harness turn (exitCode=1) records errorCode='agy_cli_exit_1' and llmTtftMs=null
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('del-sim-worker', 'root', 'message', NULL, '{"text":"fail now"}', 'now', ?, ?)`,
        )
        .run(Date.now(), Date.now());
      const failRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'del-sim-worker',
        sessionId: 'sess-agy-fail',
        runtimeMode: 'agy-cli',
        env: { ...process.env, LEAF_AGY_SEED_HOME: dir },
        agyCliExecutor: async () => ({
          exitCode: 1,
          stderr: 'unexpected CLI failure',
          durationMs: 120,
        }),
      });
      assert.equal(failRes.status, 'failed');
      const rowFail = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = 'msg:sess-agy-fail:a1'`)
        .get() as { meta: string };
      const metaFail = JSON.parse(rowFail.meta) as Record<string, any>;
      assert.equal(metaFail.errorCode, 'agy_cli_exit_1');
      assert.equal(metaFail.timing.llmTtftMs, null);
      assert.equal(metaFail.issueId, 'I3586');

      // 3. API turn (pi-core provider) records meta.timing with llmTtftMs and inherited issueId
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'api-worker', kind: 'worker', name: 'API Worker', parentId: 'root', projectId: 'root', status: 'idle', model: 'mock/test', workDir: dir, budgetCents: 10000, spentCents: 0 },
      });
      db.raw.prepare(`UPDATE actors SET issue_id = 'I3599' WHERE id = 'api-worker'`).run();
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('api-worker', 'root', 'message', NULL, '{"text":"hello api"}', 'now', ?, ?)`,
        )
        .run(Date.now() - 100, Date.now() - 100);
      const apiRes = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'api-worker',
        sessionId: 'sess-api-1',
        runtimeMode: 'api',
        provider: createModelProvider({
          kind: 'mock',
          stepDelayMs: 15,
          steps: [{ text: 'API reply', costCents: 2 }],
        }),
      });
      assert.equal(apiRes.status, 'completed');
      const rowApi = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = 'msg:sess-api-1:a1'`)
        .get() as { meta: string };
      const metaApi = JSON.parse(rowApi.meta) as Record<string, any>;
      assert.equal(metaApi.issueId, 'I3599');
      assert.ok(metaApi.timing);
      assert.ok(metaApi.timing.inboxQueueWaitMs >= 80);
      assert.equal(typeof metaApi.timing.llmTtftMs, 'number');
      assert.equal(
        metaApi.timing.harnessSpawnMs + metaApi.timing.thinkingMs + metaApi.timing.toolExecMs,
        metaApi.timing.turnWallMs,
      );

      // 4. delegate emitting only start + stderr + provisional text_delta + exit(timedOut) => streamEventsCount===0 & ttft_timeout
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'del-stream-timeout', kind: 'worker', name: 'Del Timeout', parentId: 'root', projectId: 'root', status: 'idle', model: 'delegate:agy/gemini-4-neon', workDir: dir, budgetCents: 10000, spentCents: 0 },
      });
      db.raw.prepare(`UPDATE actors SET issue_id = 'I3586' WHERE id = 'del-stream-timeout'`).run();
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('del-stream-timeout', 'root', 'delegate', NULL, '{"goal":"noise only then timeout"}', 'now', ?, ?)`,
        )
        .run(Date.now(), Date.now());
      const delExecTtftTimeout: DelegateExecutor = {
        async runDelegate(_req, onEvent) {
          onEvent?.({ type: 'start' });
          onEvent?.({ type: 'stderr', text: 'booting...' });
          onEvent?.({ type: 'text_delta', text: 'provisional', provisional: true });
          onEvent?.({ type: 'exit', exitCode: null });
          return { exitCode: null, timedOut: true, text: '', stderr: 'ttft timeout', durationMs: 300 };
        },
      };
      const delTtftRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'del-stream-timeout',
        sessionId: 'sess-del-ttft-timeout',
        delegateExecutor: delExecTtftTimeout,
        env: { ...process.env, LEAF_DELEGATE_AGY_SEED_HOME: dir },
      });
      assert.equal(delTtftRes.status, 'failed');
      assert.equal(delTtftRes.streamEventsCount ?? 0, 0, 'R2-B2: start/stderr/provisional/exit must not count as streamed content');
      const rowDelTtft = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = 'msg:sess-del-ttft-timeout:delegate1'`)
        .get() as { meta: string };
      const metaDelTtft = JSON.parse(rowDelTtft.meta) as Record<string, any>;
      assert.equal(metaDelTtft.errorCode, 'ttft_timeout', 'R2-B2: zero-content delegate timeout must classify as ttft_timeout');
      assert.equal(metaDelTtft.timing.llmTtftMs, null, 'R2-B2: provisional text_delta must not set llmTtftMs');

      // 5. delegate emitting start + real text_delta + exit(timedOut) => streamEventsCount===1 & timeout
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'del-stream-timeout-2', kind: 'worker', name: 'Del Timeout 2', parentId: 'root', projectId: 'root', status: 'idle', model: 'delegate:agy/gemini-4-neon', workDir: dir, budgetCents: 10000, spentCents: 0 },
      });
      db.raw.prepare(`UPDATE actors SET issue_id = 'I3586' WHERE id = 'del-stream-timeout-2'`).run();
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('del-stream-timeout-2', 'root', 'delegate', NULL, '{"goal":"stream then timeout"}', 'now', ?, ?)`,
        )
        .run(Date.now(), Date.now());
      const delExecTimeout: DelegateExecutor = {
        async runDelegate(_req, onEvent) {
          onEvent?.({ type: 'start' });
          onEvent?.({ type: 'text_delta', text: 'partial progress' });
          onEvent?.({ type: 'exit', exitCode: null });
          return { exitCode: null, timedOut: true, text: '', stderr: 'hard timeout', durationMs: 300 };
        },
      };
      const delTimeoutRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'del-stream-timeout-2',
        sessionId: 'sess-del-timeout',
        delegateExecutor: delExecTimeout,
        env: { ...process.env, LEAF_DELEGATE_AGY_SEED_HOME: dir },
      });
      assert.equal(delTimeoutRes.status, 'failed');
      assert.equal(delTimeoutRes.streamEventsCount, 1, 'R2-B2: only real content event counts (start/exit excluded)');
      const rowDelTo = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = 'msg:sess-del-timeout:delegate1'`)
        .get() as { meta: string };
      const metaDelTo = JSON.parse(rowDelTo.meta) as Record<string, any>;
      assert.equal(metaDelTo.errorCode, 'timeout', 'B1: timed-out delegate after streamed events must be timeout, not ttft_timeout');
      assert.equal(typeof metaDelTo.timing.llmTtftMs, 'number');
      assert.equal(metaDelTo.issueId, 'I3586');
    } finally {
      await admin.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function makeFakeSpawner(linesPerSpawn: readonly (readonly string[])[]): ProcessSpawner {
  let idx = 0;
  return {
    kind: 'local',
    async spawn(req): Promise<SpawnedProcess> {
      const lines = linesPerSpawn[idx] ?? [];
      idx += 1;
      const emitter = new EventEmitter();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = new PassThrough();
      let closed = false;
      const child = Object.assign(emitter, {
        pid: 40_000 + idx,
        stdin,
        stdout,
        stderr,
        killed: false,
        kill: () => true,
      }) as unknown as SpawnedProcess['child'];

      setImmediate(() => {
        for (const l of lines) stdout.write(`${l}\n`);
        stdout.end();
        stderr.end();
        if (!closed) {
          closed = true;
          emitter.emit('close', 0, null);
        }
      });

      return {
        child, effectiveCwd: req.cwd,
        pid: 40_000 + idx,
        killTree: async () => {
          if (!closed) {
            closed = true;
            emitter.emit('close', null, 'SIGTERM');
          }
        },
        cleanup: async () => {},
      };
    },
  };
}

describe('agy-cli 0-step interrupted cumulative contextTokens & non-monotonic failure zeroing', () => {
  it('distinguishes explicit context_tokens from synthesized sums and strips synthesized contextTokens on 0-step AgyStreamJsonDriver result frames', async () => {
    // 1. normalizeAgyUsage synthesizeContextTokens: false only preserves explicit context_tokens
    const withoutExplicit = normalizeAgyUsage(
      { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 0 },
      undefined,
      { synthesizeContextTokens: false },
    );
    assert.equal(withoutExplicit?.contextTokens, undefined);

    const withExplicit = normalizeAgyUsage(
      { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 0, context_tokens: 142_000 },
      undefined,
      { synthesizeContextTokens: false },
    );
    assert.equal(withExplicit?.contextTokens, 142_000);

    // 2. parseAgyStreamLine exposes explicitContextTokens accurately
    const parsedImplicit = parseAgyStreamLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'agy-s-1',
          usage: { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 0 },
        },
      }),
    );
    assert.equal(parsedImplicit.usageScope, 'result');
    assert.equal(parsedImplicit.explicitContextTokens, false);

    const parsedExplicit = parseAgyStreamLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'agy-s-1',
          usage: { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 0, context_tokens: 142_000 },
        },
      }),
    );
    assert.equal(parsedExplicit.explicitContextTokens, true);

    // 3. AgyStreamJsonDriver (createTurnLineAdapter) strips synthesized 3.52M contextTokens on 0-step result frame
    const spawner = makeFakeSpawner([
      [
        JSON.stringify({ event: 'init', session_id: 'agy-zero-step-1' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'agy-zero-step-1',
            cancelled: true,
            usage: { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 0 },
          },
        }),
      ],
      [
        JSON.stringify({ event: 'init', session_id: 'agy-zero-step-1' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'agy-zero-step-1',
            usage: { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 10, context_tokens: 148_000 },
          },
        }),
      ],
    ]);

    const driver = new AgyStreamJsonDriver({ bin: 'agy', spawner });
    const spi = await driver.open({ cwd: process.cwd(), model: 'agy/gemini-4-neon' });
    const sess = createHarnessSession(spi, { cwd: process.cwd() });

    const runAndCollect = async (id: string) => {
      const evs: HarnessEvent[] = [];
      const done = new Promise<void>((resolve) => {
        const unsub = sess.events((ev) => {
          evs.push(ev);
          if (ev.type === 'turn_ended') {
            unsub();
            resolve();
          }
        });
      });
      await sess.prompt({ inputId: id, text: 'hello' });
      await done;
      return evs;
    };

    try {
      const turn1Evs = await runAndCollect('t1');
      const u1 = turn1Evs.find((e) => e.type === 'usage_updated');
      assert.ok(u1 && u1.type === 'usage_updated');
      assert.equal(u1.contextTokens, undefined, '0-step result without explicit context_tokens must NOT emit 3.52M contextTokens');
      assert.equal(u1.usage.contextTokens, undefined);

      const turn2Evs = await runAndCollect('t2');
      const u2 = turn2Evs.find((e) => e.type === 'usage_updated');
      assert.ok(u2 && u2.type === 'usage_updated');
      assert.equal(u2.contextTokens, 148_000, 'explicit provider context_tokens must still be preserved');
      assert.equal(u2.usage.contextTokens, 148_000);
    } finally {
      await sess.dispose();
    }
  });

  it('zeros non-monotonic failed partial cumulative usage and prevents 0-step inbox_interrupt from injecting false <harness-context-threshold>', async () => {
    // 1. Unit check: non-monotonic failed/cancelled turn (s31:a1 repro: 1.24M in / 31.97M cacheRead < prior 1.5M / 35M)
    const priorWm = {
      inputTokens: 1_500_000,
      outputTokens: 20_000,
      thinkingTokens: 5_000,
      cacheReadTokens: 35_000_000,
      cacheWriteTokens: 0,
      totalTokens: 36_525_000,
      costCents: 50,
    };
    const nonMonotonicFailed = reconcileCumulativeSessionUsage(
      {
        inputTokens: 1_244_149,
        outputTokens: 15_000,
        thinkingTokens: 3_000,
        cacheReadTokens: 31_977_395,
        cacheWriteTokens: 0,
        totalTokens: 33_239_544,
        contextTokens: 33_221_544,
        costCents: 40,
        usageKind: 'cumulative_session',
      },
      priorWm,
      true,
      { turnSucceeded: false, sawStepUsage: false },
    );
    assert.equal(nonMonotonicFailed.deltaApplied, false);
    assert.equal(nonMonotonicFailed.persistedUsage.inputTokens, 0);
    assert.equal(nonMonotonicFailed.persistedUsage.outputTokens, 0);
    assert.equal(nonMonotonicFailed.persistedUsage.cacheReadTokens, 0);
    assert.equal(nonMonotonicFailed.persistedUsage.totalTokens, 0);
    assert.equal(nonMonotonicFailed.persistedUsage.costCents, 0);
    assert.equal(nonMonotonicFailed.persistedUsage.contextTokens, undefined);
    assert.deepEqual(nonMonotonicFailed.sessionCumulativeUsage, priorWm);

    // Ensure buildHarnessTurnAssistantPayload does NOT resurrect rawUsage.contextTokens (33.2M) onto zeroed usage
    const zeroPayload = buildHarnessTurnAssistantPayload({
      isDelegate: false,
      rawCli: 'agy',
      engine: 'agy-cli',
      effectiveNativeRuntimeMode: 'agy-cli',
      targetContinuationKey: 'agy',
      turnId: 'turn-s31-repro',
      exitCode: 1,
      effectiveDurationMs: 1270,
      turnIssueId: null,
      effectiveTimedOut: false,
      effectiveInterrupted: false,
      replyText: 'context canceled',
      stderr: 'context canceled',
      streamEventsCount: 0,
      toolCallDuringHandshake: false,
      isQuotaOrRateLimit: false,
      persistedSteps: [],
      compactedInTurn: false,
      postTurnCompactId: 'genesis',
      persistedSessionId: 'agy-sess-i3641',
      sessionCumulativeUsage: nonMonotonicFailed.sessionCumulativeUsage,
      runtimeId: 'rt-1',
      isFailedExit: true,
      accountFatal: null,
      endedByCtxPost: false,
      usage: nonMonotonicFailed.persistedUsage,
      rawUsage: {
        inputTokens: 1_244_149,
        outputTokens: 15_000,
        cacheReadTokens: 31_977_395,
        contextTokens: 33_221_544,
        usageKind: 'cumulative_session',
      },
      sawStepUsage: false,
      lastStepContextTokens: 0,
      resumeSessionId: 'agy-sess-i3641',
      deltaAlreadyApplied: nonMonotonicFailed.deltaApplied,
      timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() - 1270 }),
      promptTruncations: [],
    });
    assert.equal(zeroPayload.meta.inputTokens, 0);
    assert.equal(zeroPayload.meta.contextTokens, undefined);
    assert.equal((zeroPayload.meta.usage as { contextTokens?: number }).contextTokens, undefined);

    // 2. End-to-end runTurnLoop across 3 turns (s12:a1 / s14:a1 repro):
    //    Turn 1: real multi-step turn (last step context=142,000, cumulative 186,275 in + 3,338,819 cacheRead = 3.52M)
    //    Turn 2: 0-step inbox_interrupt with cumulative result 186,275 in + 3,338,819 cacheRead (NO step_update, NO explicit context_tokens)
    //    Turn 3: resumed normal turn -> must read 142,000 (NOT 3.52M) and NOT inject <harness-context-threshold> (threshold=250,000)!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3641-e2e-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 250_000 }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    const seenPrompts: string[] = [];
    let turnIdx = 0;
    const fakeExec: AgyCliProcessExecutor = async (req) => {
      turnIdx += 1;
      const parsedStdin = req.stdin ? (JSON.parse(req.stdin.trim()) as { message?: { content?: string } }) : {};
      seenPrompts.push(parsedStdin.message?.content ?? '');
      req.onEvent({ type: 'session', sessionId: 'agy-sess-i3641', ts: Date.now() });

      if (turnIdx === 1) {
        // Real last step = 142,000 context tokens; cumulative result = 186,275 in + 3,338,819 cacheRead = 3,525,094
        req.onEvent({
          type: 'usage',
          scope: 'step',
          usage: { inputTokens: 12_000, outputTokens: 200, cacheReadTokens: 130_000, contextTokens: 142_000 },
          ts: Date.now(),
        });
        req.onEvent({
          type: 'usage',
          scope: 'result',
          usage: { inputTokens: 186_275, outputTokens: 2_500, cacheReadTokens: 3_338_819, totalTokens: 3_527_594, contextTokens: 3_525_094 },
          ts: Date.now(),
        });
        req.onEvent({ type: 'result', text: 'Turn 1 done', ts: Date.now() });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 25 };
      }

      if (turnIdx === 2) {
        // 0-step interrupted turn: NO step usage, ONLY cumulative result echoing 186,275 / 3,338,819 with synthesized 3,525,094
        req.onEvent({
          type: 'usage',
          scope: 'result',
          usage: { inputTokens: 186_275, outputTokens: 2_500, cacheReadTokens: 3_338_819, totalTokens: 3_527_594, contextTokens: 3_525_094 },
          ts: Date.now(),
        });
        return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: '', durationMs: 15 };
      }

      // Turn 3 normal completion
      req.onEvent({
        type: 'usage',
        scope: 'step',
        usage: { inputTokens: 10_000, outputTokens: 150, cacheReadTokens: 140_000, contextTokens: 150_000 },
        ts: Date.now(),
      });
      req.onEvent({
        type: 'usage',
        scope: 'result',
        usage: { inputTokens: 196_275, outputTokens: 2_650, cacheReadTokens: 3_478_819, totalTokens: 3_677_744 },
        ts: Date.now(),
      });
      req.onEvent({ type: 'result', text: 'Turn 3 done', ts: Date.now() });
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 20 };
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent1',
          kind: 'root',
          name: 'Agent1',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      const runMsg = async (sid: string, text: string) => {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'user_message', payload: { text } },
        });
        return runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent1',
          sessionId: sid,
          settingsPath,
          agyCliExecutor: fakeExec,
          env: { ...process.env, LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1' },
        });
      };

      const s1 = await runMsg('i3641-t1', 'hello 1');
      assert.equal(s1.status, 'completed');

      const s2 = await runMsg('i3641-t2', 'interrupted 2');
      assert.equal(s2.status, 'interrupted');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asstAfter2 = ro.messages.listByActor('agent1').filter((m) => m.role === 'assistant');
        assert.equal(asstAfter2.length, 2);
        assert.equal(asstAfter2[0]!.meta?.contextTokens, 142_000);
        assert.equal(asstAfter2[1]!.meta?.inputTokens, 0);
        assert.equal(
          asstAfter2[1]!.meta?.contextTokens,
          undefined,
          '0-step interrupted turn must NOT persist 3,525,094 cumulative contextTokens',
        );

        // findPriorAgySession must cleanly fall back to Turn 1's 142,000 contextTokens!
        const prior = findPriorAgySession(ro, 'agent1', 'agy');
        assert.equal(prior?.sessionId, 'agy-sess-i3641');
        assert.equal(prior?.lastInputTokens, 142_000);
      } finally {
        ro.close();
      }

      // Turn 3 must NOT inject false <harness-context-threshold> (142,000 < 250,000)
      // Clear atomic retry quarantine from interrupted Turn 2 so Turn 3 can acquire immediately
      await kClient.request({ op: 'actor.resume', actorId: 'agent1' });
      const s3 = await runMsg('i3641-t3', 'resume 3');
      assert.equal(s3.status, 'completed');
      assert.equal(seenPrompts.length, 3);
      assert.ok(
        !seenPrompts[2]!.includes('<harness-context-threshold>'),
        `Turn 3 must NOT receive false <harness-context-threshold>, got: ${seenPrompts[2]}`,
      );

      // End-to-end telemetry_conservation check on DB must be OK
      const inv = evaluateConservationInvariants(kdb.raw, { actorId: 'agent1', actorKind: 'root' }, Date.now());
      const tel = inv.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(tel.status, 'ok', tel.summary);
      assert.equal(tel.count, 0);
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles Turn Shape (b) warm-session deltas, cache-only warm deltas, and 0-input step usage edge case', async () => {
    // 1. Turn Shape (b): sawStepUsage === false, warm session Turn 2 delta input=5k, cacheRead=245k (cumulative 500k)
    //    -> MUST persist delta contextTokens=250k (NOT cumulative 500k)!
    const priorWarm = {
      inputTokens: 10_000,
      outputTokens: 500,
      thinkingTokens: 0,
      cacheReadTokens: 240_000,
      cacheWriteTokens: 0,
      totalTokens: 250_500,
      costCents: 12,
    };
    const turn2Reconciled = reconcileCumulativeSessionUsage(
      {
        inputTokens: 15_000,
        outputTokens: 900,
        cacheReadTokens: 485_000,
        cacheWriteTokens: 0,
        totalTokens: 500_900,
        contextTokens: 500_000, // synthesized cumulative 15k + 485k
        costCents: 24,
        usageKind: 'turn_total',
      },
      priorWarm,
      true,
      { turnSucceeded: true, sawStepUsage: false },
    );
    assert.equal(turn2Reconciled.deltaApplied, true);
    assert.equal(turn2Reconciled.persistedUsage.inputTokens, 5_000);
    assert.equal(turn2Reconciled.persistedUsage.cacheReadTokens, 245_000);
    assert.equal(
      turn2Reconciled.persistedUsage.contextTokens,
      undefined,
      'I3692: Turn Shape (b) without step usage MUST NOT fabricate contextTokens from cumulative or turn delta',
    );

    // 2. Warm-cache delta with inputTokens=0, cacheReadTokens=100k without step usage -> contextTokens remains undefined
    const cacheOnlyDelta = reconcileCumulativeSessionUsage(
      {
        inputTokens: 15_000,
        outputTokens: 1_000,
        cacheReadTokens: 585_000,
        cacheWriteTokens: 0,
        totalTokens: 601_000,
        contextTokens: 600_000,
        costCents: 28,
        usageKind: 'turn_total',
      },
      turn2Reconciled.sessionCumulativeUsage ?? null,
      true,
      { turnSucceeded: true, sawStepUsage: false },
    );
    assert.equal(cacheOnlyDelta.persistedUsage.inputTokens, 0);
    assert.equal(cacheOnlyDelta.persistedUsage.cacheReadTokens, 100_000);
    assert.equal(cacheOnlyDelta.persistedUsage.contextTokens, undefined);

    // 3. 0-input step_update followed by result delta with no explicit context_tokens must NOT emit usageKind='step'
    const spawnerNb4 = makeFakeSpawner([
      [
        JSON.stringify({ event: 'init', session_id: 'agy-nb4-1' }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            step_type: 'agent_response',
            text_delta: 'hi',
            usage: { input_tokens: 0, output_tokens: 5 },
          },
        }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'agy-nb4-1',
            response: 'hi',
            usage: { input_tokens: 1_000, cache_read_tokens: 9_000, output_tokens: 20 },
          },
        }),
      ],
    ]);
    const drvNb4 = new AgyStreamJsonDriver({ bin: 'agy', spawner: spawnerNb4 });
    const spiNb4 = await drvNb4.open({ cwd: process.cwd(), model: 'agy/gemini-4-neon' });
    const sessNb4 = createHarnessSession(spiNb4, { cwd: process.cwd() });
    try {
      const evs: HarnessEvent[] = [];
      const done = new Promise<void>((resolve) => {
        const unsub = sessNb4.events((ev) => {
          evs.push(ev);
          if (ev.type === 'turn_ended') { unsub(); resolve(); }
        });
      });
      await sessNb4.prompt({ inputId: 'nb4-t1', text: 'hello' });
      await done;
      const usageEvs = evs.filter((e): e is Extract<HarnessEvent, { type: 'usage_updated' }> => e.type === 'usage_updated');
      assert.equal(usageEvs.length, 2);
      assert.equal(usageEvs[1]!.contextTokens, undefined);
      assert.notEqual(
        usageEvs[1]!.usageKind,
        'step',
        'result delta without effectiveContext must NOT claim usageKind="step"',
      );
    } finally {
      await sessNb4.dispose();
    }
  });

  it('executeNativeMode (AgyStreamJsonDriver): handles Turn Shape (b), explicit provider context_tokens, and thinking_delta+abort without cumulative inflation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3641-native-e2e-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 300_000 }), 'utf8');

    const spawner = makeFakeSpawner([
      // Turn 1: result-only with text_delta, cumulative 10k in + 240k cacheRead = 250k (no explicit context_tokens)
      [
        JSON.stringify({ event: 'init', session_id: 'agy-native-1' }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Turn 1 ok' } }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'agy-native-1',
            response: 'Turn 1 ok',
            usage: { input_tokens: 10_000, cache_read_tokens: 240_000, output_tokens: 300 },
          },
        }),
      ],
      // Turn 2 (Turn Shape b): result-only warm session, cumulative 15k in + 485k cacheRead = 500k (delta = 5k + 245k = 250k)
      [
        JSON.stringify({ event: 'init', session_id: 'agy-native-1' }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Turn 2 ok' } }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'agy-native-1',
            response: 'Turn 2 ok',
            usage: { input_tokens: 15_000, cache_read_tokens: 485_000, output_tokens: 600 },
          },
        }),
      ],
      // Turn 3: result-only warm session WITH explicit provider context_tokens=180_000
      [
        JSON.stringify({ event: 'init', session_id: 'agy-native-1' }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', text_delta: 'thinking...' } }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'agy-native-1',
            response: 'Turn 3 explicit ctx',
            usage: { input_tokens: 20_000, cache_read_tokens: 700_000, output_tokens: 900, context_tokens: 180_000 },
          },
        }),
      ],
      // Turn 4: thinking_delta before cancelled cumulative result echoing Turn 3 totals (0-step delta, no explicit context_tokens)
      [
        JSON.stringify({ event: 'init', session_id: 'agy-native-1' }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', text_delta: 'about to cancel' } }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'agy-native-1',
            cancelled: true,
            usage: { input_tokens: 20_000, cache_read_tokens: 700_000, output_tokens: 900 },
          },
        }),
      ],
    ]);

    const registry = new HarnessDriverRegistry();
    registry.register(new AgyStreamJsonDriver({ id: 'agy', bin: 'agy', spawner }));

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent1',
          kind: 'root',
          name: 'Agent1',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      const runNative = async (sid: string, text: string) => {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'user_message', payload: { text } },
        });
        return runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent1',
          sessionId: sid,
          settingsPath,
          harnessRegistry: registry,
          env: { ...process.env, LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1' },
        });
      };

      assert.equal((await runNative('nat-1', 'one')).status, 'completed');
      assert.equal((await runNative('nat-2', 'two')).status, 'completed');
      assert.equal((await runNative('nat-3', 'three')).status, 'completed');
      assert.equal((await runNative('nat-4', 'four')).status, 'interrupted');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('agent1').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 4);
        // Turn 1 & Turn 2 emitted cumulative result-only frames with no step usage and no explicit context_tokens -> contextTokens stays undefined (never fabricated!)
        assert.equal(asst[0]!.meta?.contextTokens, undefined);
        assert.equal(asst[1]!.meta?.inputTokens, 5_000);
        assert.equal(asst[1]!.meta?.contextTokens, undefined);
        // Turn 3: explicit provider context_tokens=180_000 preserved!
        assert.equal(asst[2]!.meta?.contextTokens, 180_000);
        // Turn 4 (0-step cancelled with thinking_delta): inputTokens=0, contextTokens=undefined (NOT 720k!)
        assert.equal(asst[3]!.meta?.inputTokens, 0);
        assert.equal(asst[3]!.meta?.contextTokens, undefined);

        const prior = findPriorAgySession(ro, 'agent1', 'agy');
        assert.equal(prior?.lastInputTokens, 180_000);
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

  it('B2 E2E executeDelegateMode (delegate:agy direct harness): never leaks synthesized multi-million cumulative contextTokens on thinking_delta + cumulative result turns', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3641-delegate-e2e-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 250_000 }), 'utf8');

    const spawner = makeFakeSpawner([
      // Turn 1: real step usage (142k) + cumulative result (186,275 in + 3,338,819 cacheRead = 3,525,094)
      [
        JSON.stringify({ event: 'init', session_id: 'agy-del-1' }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            step_type: 'agent_response',
            text_delta: 'Delegate turn 1',
            usage: { input_tokens: 12_000, cache_read_tokens: 130_000, output_tokens: 200 },
          },
        }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'agy-del-1',
            response: 'Delegate turn 1',
            usage: { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 2_500 },
          },
        }),
      ],
      // Turn 2 (B2 repro): resumed delegate:agy turn emits thinking_delta (sawStepActivity=true!) + cumulative result (3.52M, NO step usage, NO explicit context_tokens)
      [
        JSON.stringify({ event: 'init', session_id: 'agy-del-1' }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', text_delta: 'resuming...' } }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'agy-del-1',
            cancelled: true,
            usage: { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 2_500 },
          },
        }),
      ],
      // Turn 3 (B2 Turn Shape b on delegate): thinking_delta + result-only delta (5k in + 245k cacheRead -> 250k, cumulative 3.775M)
      [
        JSON.stringify({ event: 'init', session_id: 'agy-del-1' }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', text_delta: 'working...' } }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'agy-del-1',
            response: 'Delegate turn 3 done',
            usage: { input_tokens: 191_275, cache_read_tokens: 3_583_819, output_tokens: 2_800 },
          },
        }),
      ],
    ]);

    const registry = new HarnessDriverRegistry();
    registry.register(new AgyStreamJsonDriver({ id: 'agy', bin: 'agy', spawner }));

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-b2',
          kind: 'worker',
          name: 'DelAgyB2',
          status: 'idle',
          model: 'delegate:agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      const runDel = async (sid: string, text: string) => {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'del-sim-b2', senderId: 'user', kind: 'user_message', payload: { text } },
        });
        return runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'del-sim-b2',
          sessionId: sid,
          settingsPath,
          harnessRegistry: registry,
          env: {
            ...process.env,
            LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1',
            LEAF_DELEGATE_HOME_ROOT: path.join(tmpDir, 'homes'),
            LEAF_STRICT_ISOLATION: '0',
          },
        });
      };

      assert.equal((await runDel('del-1', 'turn 1')).status, 'completed');
      assert.equal((await runDel('del-2', 'turn 2 cancelled')).status, 'interrupted');
      // Clear atomic retry quarantine from interrupted Turn 2 so Turn 3 can acquire immediately
      await kClient.request({ op: 'actor.resume', actorId: 'del-sim-b2' });
      assert.equal((await runDel('del-3', 'turn 3 delta')).status, 'completed');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('del-sim-b2').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 3);
        assert.equal(asst[0]!.meta?.contextTokens, 142_000);
        // Turn 2 (0-step cancelled with thinking_delta): MUST NOT leak 3,525,094 cumulative contextTokens!
        assert.equal(asst[1]!.meta?.inputTokens, 0);
        assert.equal(
          asst[1]!.meta?.contextTokens,
          undefined,
          `delegate:agy 0-step thinking_delta+cancelled turn must NOT persist 3.52M contextTokens, got: ${String(asst[1]!.meta?.contextTokens)}`,
        );
        // Turn 3: result-only delta without per-step usage MUST NOT fabricate 250k or 3.775M contextTokens!
        assert.equal(asst[2]!.meta?.inputTokens, 5_000);
        assert.equal(
          asst[2]!.meta?.contextTokens,
          undefined,
          `delegate:agy result-only delta without step usage must NOT fabricate contextTokens, got: ${String(asst[2]!.meta?.contextTokens)}`,
        );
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

  it('B3 E2E (resumed & warm-reused delegate:agy): step_update abort before result preserves step usage without zeroing out or double-billing Turn 1', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-b3-delegate-step-abort-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 250_000 }), 'utf8');

    let spawnIdx = 0;
    const spawner: ProcessSpawner = {
      kind: 'local',
      async spawn(req): Promise<SpawnedProcess> {
        const turnIdx = ++spawnIdx;
        const emitter = new EventEmitter();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const stdin = new PassThrough();
        let closed = false;
        const child = Object.assign(emitter, {
          pid: 42_000 + turnIdx,
          stdin,
          stdout,
          stderr,
          killed: false,
          kill: () => true,
        }) as unknown as SpawnedProcess['child'];

        const emitLines = (lines: string[], code: number | null, signal: NodeJS.Signals | null) => {
          for (const l of lines) stdout.write(`${l}\n`);
          stdout.end();
          stderr.end();
          if (!closed) {
            closed = true;
            emitter.emit('exit', code, signal);
            emitter.emit('close', code, signal);
          }
        };

        setImmediate(() => {
          if (turnIdx === 1 || turnIdx === 3) {
            // Turn 1 (cold actor) & Turn 1 (warm actor): cumulative_session T1 = (10k in, 100k cr, 200 out, 10 cents)
            const sid = turnIdx === 1 ? 'agy-b3-resumed' : 'agy-b3-warm';
            emitLines(
              [
                JSON.stringify({ event: 'init', session_id: sid }),
                JSON.stringify({
                  event: 'step_update',
                  step_update: {
                    step_type: 'agent_response',
                    text_delta: 'T1 done',
                    usage: { input_tokens: 10_000, cache_read_tokens: 100_000, output_tokens: 200, cost_usd: 0.10 },
                  },
                }),
                JSON.stringify({
                  event: 'result',
                  result: {
                    conversation_id: sid,
                    response: 'T1 done',
                    usage: { input_tokens: 10_000, cache_read_tokens: 100_000, output_tokens: 200, cost_usd: 0.10 },
                  },
                }),
              ],
              0,
              null,
            );
          } else {
            // Turn 2 (resumed cold process OR warm-reused HarnessSession): executes step_update S2 and aborts BEFORE result!
            const sid = turnIdx === 2 ? 'agy-b3-resumed' : 'agy-b3-warm';
            emitLines(
              [
                JSON.stringify({ event: 'init', session_id: sid, resumed: true }),
                JSON.stringify({
                  event: 'step_update',
                  step_update: {
                    step_type: 'agent_response',
                    text_delta: 'T2 step work before abort',
                    usage: { input_tokens: 400, cache_read_tokens: 3_000, output_tokens: 80, cost_usd: 0.03 },
                  },
                }),
              ],
              null,
              'SIGTERM',
            );
          }
        });

        return {
          child, effectiveCwd: req.cwd,
          pid: 42_000 + turnIdx,
          killTree: async () => {
            if (!closed) {
              closed = true;
              emitter.emit('exit', null, 'SIGTERM');
              emitter.emit('close', null, 'SIGTERM');
            }
          },
          cleanup: async () => {},
        };
      },
    };

    const registry = new HarnessDriverRegistry();
    registry.register(new AgyStreamJsonDriver({ id: 'agy', bin: 'agy', spawner }));

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);
    const lifecycle = new PersistentWorkerLifecycleManager();

    try {
      await server.start();
      await kClient.connect();
      for (const id of ['del-b3-resumed', 'del-b3-warm']) {
        await kClient.request({
          op: 'actor.upsert',
          actor: {
            id,
            kind: 'worker',
            name: id,
            status: 'idle',
            model: 'delegate:agy/gemini-4-neon',
            workDir: tmpDir,
            budgetCents: 10_000,
          },
        });
      }

      const runActorTurn = async (actorId: string, sid: string, text: string, withLifecycle = false) => {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: actorId, senderId: 'user', kind: 'user_message', payload: { text } },
        });
        return runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId,
          sessionId: sid,
          settingsPath,
          harnessRegistry: registry,
          ...(withLifecycle ? { workerLifecycle: lifecycle } : {}),
          retryMaxAttempts: 1,
          env: {
            ...process.env,
            LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1',
            LEAF_DELEGATE_HOME_ROOT: path.join(tmpDir, 'homes'),
            LEAF_STRICT_ISOLATION: '0',
          },
        });
      };

      // Case A: Resumed cold delegate:agy (no warm handle) — Turn 2 runs step_update and aborts (SIGTERM) before result
      assert.equal((await runActorTurn('del-b3-resumed', 'b3-r1', 'turn 1', false)).status, 'completed');
      const r2 = await runActorTurn('del-b3-resumed', 'b3-r2', 'turn 2 step abort', false);
      assert.equal(r2.status, 'failed');

      // Case B: Warm HarnessSession reuse (shared WorkerLifecycle) — Turn 2 runs step_update and aborts (SIGTERM) before result
      assert.equal((await runActorTurn('del-b3-warm', 'b3-w1', 'turn 1 warm', true)).status, 'completed');
      const w2 = await runActorTurn('del-b3-warm', 'b3-w2', 'turn 2 warm step abort', true);
      assert.equal(w2.status, 'failed');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        for (const actorId of ['del-b3-resumed', 'del-b3-warm']) {
          const asst = ro.messages.listByActor(actorId).filter((m) => m.role === 'assistant');
          assert.equal(asst.length, 2, `${actorId}: expected 2 assistant turns`);
          assert.equal(asst[0]!.meta?.inputTokens, 10_000);
          assert.equal(asst[0]!.costCents, 10);
          // Turn 2 must persist EXACTLY step S2 (400 in, 3000 cr, 80 out, 3 cents) — NOT 0 (underbilled) and NOT 10400 (T1 double-billed)!
          assert.equal(asst[1]!.meta?.inputTokens, 400, `${actorId}: Turn 2 inputTokens must equal step S2 (400)`);
          assert.equal(asst[1]!.meta?.cacheReadTokens, 3_000, `${actorId}: Turn 2 cacheReadTokens must equal step S2 (3000)`);
          assert.equal(asst[1]!.meta?.outputTokens, 80, `${actorId}: Turn 2 outputTokens must equal step S2 (80)`);
          assert.equal(asst[1]!.costCents, 3, `${actorId}: Turn 2 costCents must equal step S2 (3)`);
          const cum = asst[1]!.meta?.sessionCumulativeUsage as { inputTokens?: number; cacheReadTokens?: number } | undefined;
          assert.equal(cum?.inputTokens, 10_400, `${actorId}: watermark must advance to T1 + S2 (10400)`);
          assert.equal(cum?.cacheReadTokens, 103_000, `${actorId}: watermark cacheRead must advance to T1 + S2 (103000)`);
        }
      } finally {
        ro.close();
      }
    } finally {
      await lifecycle.shutdown();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('leaf-execd DelegateAdapter: mapUsage preserves usageKind on streamed & final usage for resumed delegate:agy step abort', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-b3r1-execd-step-abort-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const counterPath = path.join(tmpDir, 'turn.count');
    const fakeAgyBin = path.join(tmpDir, 'fake-agy.mjs');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 250_000 }), 'utf8');
    fs.writeFileSync(counterPath, '0', 'utf8');
    fs.writeFileSync(
      fakeAgyBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
const countFile = ${JSON.stringify(counterPath)};
const n = Number(fs.readFileSync(countFile, 'utf8').trim() || '0') + 1;
fs.writeFileSync(countFile, String(n), 'utf8');
const sid = 'agy-b3r1-execd';
if (n === 1) {
  console.log(JSON.stringify({ event: 'init', session_id: sid }));
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: { step_type: 'agent_response', text_delta: 'T1 done', usage: { input_tokens: 10000, cache_read_tokens: 100000, output_tokens: 200, cost_usd: 0.10 } },
  }));
  console.log(JSON.stringify({
    event: 'result',
    result: { conversation_id: sid, response: 'T1 done', usage: { input_tokens: 10000, cache_read_tokens: 100000, output_tokens: 200, cost_usd: 0.10 } },
  }));
  process.exit(0);
}
console.log(JSON.stringify({ event: 'init', session_id: sid }));
console.log(JSON.stringify({
  event: 'step_update',
  step_update: { step_type: 'agent_response', text_delta: 'T2 partial', usage: { input_tokens: 400, cache_read_tokens: 3000, output_tokens: 80, cost_usd: 0.03 } },
}));
process.exit(143);
`,
      { mode: 0o755 },
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1',
      LEAF_DELEGATE_HOME_ROOT: path.join(tmpDir, 'homes'),
      LEAF_DELEGATE_AGY_BIN: fakeAgyBin,
      LEAF_HARNESS_DRIVER: 'agy-stream-json',
      LEAF_STRICT_ISOLATION: '0',
    };
    const adapter = createDelegateAdapter(env);
    const seenStreamUsageKinds: Array<string | undefined> = [];
    const seenResultUsageKinds: Array<string | undefined> = [];
    const delegateExecutor = {
      async runDelegate(
        req: Parameters<typeof adapter.run>[0],
        onEvent?: (ev: unknown) => void,
        signal?: AbortSignal,
      ) {
        const res = await adapter.run({
          ...req,
          ...(signal ? { signal } : {}),
          onEvent: (ev) => {
            if (ev.type === 'usage') seenStreamUsageKinds.push(ev.usage.usageKind);
            onEvent?.(ev);
          },
        });
        seenResultUsageKinds.push(res.usage?.usageKind);
        return res;
      },
    };

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);
    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-b3r1-execd',
          kind: 'worker',
          name: 'del-b3r1-execd',
          status: 'idle',
          model: 'delegate:agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });
      const runTurn = async (sid: string, text: string) => {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'del-b3r1-execd', senderId: 'user', kind: 'user_message', payload: { text } },
        });
        return runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'del-b3r1-execd',
          sessionId: sid,
          settingsPath,
          delegateExecutor,
          retryMaxAttempts: 1,
          env,
        });
      };

      assert.equal((await runTurn('b3r1-t1', 'turn 1')).status, 'completed');
      assert.equal((await runTurn('b3r1-t2', 'turn 2 step abort')).status, 'failed');

      assert.ok(seenStreamUsageKinds.includes('step'), `expected streamed usageKind="step", got ${JSON.stringify(seenStreamUsageKinds)}`);
      assert.deepEqual(seenResultUsageKinds, ['cumulative_session', 'step']);

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('del-b3r1-execd').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 2);
        assert.equal(asst[0]!.meta?.inputTokens, 10_000);
        assert.equal(asst[0]!.costCents, 10);
        assert.equal(asst[1]!.meta?.inputTokens, 400, 'execd Turn 2 step abort must persist 400 inputTokens (not 0)');
        assert.equal(asst[1]!.meta?.cacheReadTokens, 3_000, 'execd Turn 2 step abort must persist 3000 cacheReadTokens');
        assert.equal(asst[1]!.meta?.outputTokens, 80);
        assert.equal(asst[1]!.costCents, 3, 'execd Turn 2 step abort must persist 3 cents (not 0)');
        assert.equal(asst[1]!.meta?.contextTokens, 3_400, 'streamed usageKind="step" must capture Turn-2 instantaneous contextTokens');
        const cum = asst[1]!.meta?.sessionCumulativeUsage as { inputTokens?: number; cacheReadTokens?: number } | undefined;
        assert.equal(cum?.inputTokens, 10_400);
        assert.equal(cum?.cacheReadTokens, 103_000);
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

describe('Runner internal worklog token tagging & strict live issueId attribution', () => {
  it('tags assistant text_delta live emissions with meta.internal=true & meta.channel=worklog and merges issueId cleanly', async () => {
    // 1. LiveEventPublisher coalescing + meta preservation + no bleed to thinking deltas
    const published: LiveEvent[] = [];
    const fakeClient = makeBoundaryClient({
      publishLive(ev) {
        published.push(ev);
      },
    });
    const publisher = new LiveEventPublisher(fakeClient, 'root', 'turn-pub-1', 16, 'I3674');
    publisher.emitDelta('thinking', 'Planning ');
    publisher.emitDelta('thinking', 'step');
    publisher.emitDelta('token', 'Internal ', INTERNAL_WORKLOG_META);
    publisher.emitDelta('token', 'worklog.', INTERNAL_WORKLOG_META);
    publisher.close();

    assert.equal(published.length, 2);
    assert.equal(published[0]?.kind, 'thinking');
    assert.equal(published[0]?.text, 'Planning step');
    assert.equal(published[0]?.meta?.issueId, 'I3674');
    assert.equal(published[0]?.meta?.internal, undefined);
    assert.equal(published[0]?.meta?.channel, undefined);

    assert.equal(published[1]?.kind, 'token');
    assert.equal(published[1]?.text, 'Internal worklog.');
    assert.deepEqual(published[1]?.meta, {
      internal: true,
      channel: 'worklog',
      issueId: 'I3674',
    });

    // 2. forwardDelegateEventToLive tags both direct text_delta and RuntimeEventBody text_delta
    const forwarded: Array<{ kind: string; text: string; meta?: Record<string, unknown> }> = [];
    const liveStub = {
      emit() {},
      emitDelta(kind: 'thinking' | 'token' | 'tool_stdout', text: string, meta?: Record<string, unknown>) {
        forwarded.push({ kind, text, meta });
      },
    };
    forwardDelegateEventToLive({ type: 'text_delta', text: 'direct chunk', ts: 1000 }, liveStub);
    forwardDelegateEventToLive(
      {
        type: 'json',
        data: {
          event: 'step_update',
          step_update: { step_type: 'agent_response', text_delta: 'json chunk' },
        },
        ts: 1010,
      },
      liveStub,
    );
    const tokenForwards = forwarded.filter((e) => e.kind === 'token');
    assert.equal(tokenForwards.length, 2);
    for (const item of tokenForwards) {
      assert.equal(item.meta?.internal, true);
      assert.equal(item.meta?.channel, 'worklog');
    }

    // 3. executeNativeMode tags text_delta for both injected executor and HarnessDriver paths
    const nativeEmitted: Array<{ kind: string; text?: string; meta?: Record<string, unknown> }> = [];
    const makeBaseParams = (extra: Record<string, unknown> = {}) => ({
      actor: { id: 'root', kind: 'root', name: 'Leaf', model: 'agy-cli/test', workDir: process.cwd() },
      peekedInbox: [],
      store: {} as never,
      client: {} as never,
      tracesDir: '/tmp',
      sessionId: 'sess-i3674',
      turnId: 'turn-i3674-native',
      turnAbort: new AbortController(),
      getInterrupted: () => ({ interrupted: false }),
      live: {
        emit(ev: { kind: string; text?: string; meta?: Record<string, unknown> }) {
          nativeEmitted.push(ev);
        },
        emitDelta(kind: string, text: string, meta?: Record<string, unknown>) {
          nativeEmitted.push({ kind, text, meta });
        },
        flush() {},
        close() {},
        getIssueId: () => null,
        setIssueId() {},
      },
      ...extra,
    });

    await executeNativeMode({
      params: makeBaseParams({
        executor: async (req: { onEvent: (ev: unknown) => void }) => {
          req.onEvent({ type: 'text_delta', text: 'Legacy narration' });
          req.onEvent({ type: 'result', text: 'Legacy narration' });
          return { exitCode: 0, stderr: '', durationMs: 10 };
        },
      }) as never,
      cwd: process.cwd(),
      env: process.env,
      localRuntime: null,
      resolvedModelRaw: 'agy-cli/test',
      prompt: 'hi',
      buildFreshNativePrompt: () => 'hi',
      timeoutMs: 5_000,
      watchdog: createTurnWatchdog({ setupTimeoutMs: 5000, idleNoOutputTimeoutMs: 5000, activeToolGraceMs: 5000, hardTurnTimeoutMs: 5000, cancelGraceMs: 100 }, () => {}),
      stepInterrupt: createStepBoundaryInterruptController(100, () => {}),
      toolKeys: createActiveToolKeyTracker(),
      stepCollector: createTurnStepCollector(),
      toolNameByCallId: new Map(),
      watchdogTimedOutReason: () => null,
    });
    const legacyTokens = nativeEmitted.filter((e) => e.kind === 'token');
    assert.equal(legacyTokens.length, 1);
    assert.equal(legacyTokens[0]?.meta?.internal, true);
    assert.equal(legacyTokens[0]?.meta?.channel, 'worklog');

    nativeEmitted.length = 0;
    const fakeDriver: HarnessDriver = {
      id: 'fake-i3674',
      transport: 'stdio',
      continuationKey: 'agy',
      matchesModel: (m) => m.startsWith('fake-i3674'),
      async probe() {
        return { driverId: 'fake-i3674', transport: 'stdio', available: true };
      },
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
            kind: 'frame',
            sessionId: 'fake-s1',
            agentPath: [],
            seq: ++seq,
            receivedAt: Date.now(),
            frameType: 'fake/frame',
            native: null,
            events,
          };
          for (const o of observers) o(rec);
        };
        return {
          queue: async ({ inputId }) => ({ ok: false, requestId: inputId }),
          driverId: 'fake-i3674',
          capabilities: fakeDriver.capabilities({ driverId: 'fake-i3674', transport: 'stdio', available: true }),
          externalSessionId: 'fake-ext-1',
          records: () => [],
          subscribeRaw(observer) {
            observers.add(observer);
            return () => observers.delete(observer);
          },
          setInteractionHandler() {},
          async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
            setImmediate(() => {
              emitFrame([{ type: 'turn_started', inputId: input.inputId }]);
              emitFrame([{ type: 'text_delta', text: 'Driver internal note' }]);
              emitFrame([{ type: 'turn_ended', outcome: 'completed', finalText: 'Driver internal note' }]);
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
    await executeNativeMode({
      params: makeBaseParams({ harnessRegistry: registry, harnessDriverId: 'fake-i3674' }) as never,
      cwd: process.cwd(),
      env: process.env,
      localRuntime: null,
      resolvedModelRaw: 'fake-i3674/m1',
      prompt: 'hi',
      buildFreshNativePrompt: () => 'hi',
      timeoutMs: 5_000,
      watchdog: createTurnWatchdog({ setupTimeoutMs: 5000, idleNoOutputTimeoutMs: 5000, activeToolGraceMs: 5000, hardTurnTimeoutMs: 5000, cancelGraceMs: 100 }, () => {}),
      stepInterrupt: createStepBoundaryInterruptController(100, () => {}),
      toolKeys: createActiveToolKeyTracker(),
      stepCollector: createTurnStepCollector(),
      toolNameByCallId: new Map(),
      watchdogTimedOutReason: () => null,
    });
    const driverTokens = nativeEmitted.filter((e) => e.kind === 'token');
    assert.equal(driverTokens.length, 1);
    assert.equal(driverTokens[0]?.meta?.internal, true);
    assert.equal(driverTokens[0]?.meta?.channel, 'worklog');
  });

  it('resolveLiveTurnIssueId rejects mixed coordinator batches and allows single-issue turns & single-issue workers', () => {
    // Mixed batch on coordinator: worker completion (refId=null) + Owner issue_say -> null
    assert.equal(
      resolveLiveTurnIssueId({
        actor: { kind: 'root', issueId: null },
        peekedInbox: [
          { kind: 'message', refId: null, readUrgency: 'now', payload: { text: 'worker done' } },
          { kind: 'issue_say', refId: 'I3564', readUrgency: 'now', payload: { issueId: 'I3564', text: 'status?' } },
        ],
      }),
      null,
    );

    // Pure single-issue batch on coordinator -> bound issueId
    assert.equal(
      resolveLiveTurnIssueId({
        actor: { kind: 'root', issueId: null },
        peekedInbox: [
          { kind: 'issue_say', refId: 'I3564', readUrgency: 'now', payload: { issueId: 'I3564', text: 'status?' } },
        ],
      }),
      'I3564',
    );

    // Single-issue worker with refId=null delegate inbox -> inherits actor.issueId
    assert.equal(
      resolveLiveTurnIssueId({
        actor: { kind: 'worker', issueId: 'i3564' },
        peekedInbox: [
          { kind: 'delegate', refId: null, readUrgency: 'now', payload: { goal: 'fix bug' } },
        ],
      }),
      'I3564',
    );

    // Coordinator (non-worker) with stale actor.issueId does NOT inherit actor.issueId on mixed batch
    assert.equal(
      resolveLiveTurnIssueId({
        actor: { kind: 'project', issueId: 'I9999' },
        peekedInbox: [
          { kind: 'message', refId: null, readUrgency: 'now', payload: { text: 'worker done' } },
          { kind: 'issue_say', refId: 'I3564', readUrgency: 'now', payload: { issueId: 'I3564', text: 'hi' } },
        ],
      }),
      null,
    );
  });

  it('end-to-end: mixed-batch coordinator turn does NOT stamp live issueId, pure single-issue turn DOES, and all token frames are internal worklog', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3674-e2e-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);
    const liveEvents: LiveEvent[] = [];

    const fakeExec: AgyCliProcessExecutor = async (req) => {
      req.onEvent({ type: 'session', sessionId: 'sess-i3674-e2e' });
      req.onEvent({ type: 'thinking', text: 'Evaluating batch' });
      req.onEvent({ type: 'tool_start', toolName: 'bash', callId: 'c1', input: { command: 'git status' } });
      req.onEvent({ type: 'tool_end', toolName: 'bash', callId: 'c1', output: 'clean', isError: false });
      req.onEvent({ type: 'text_delta', text: 'Internal coordinator narration.' });
      req.onEvent({ type: 'result', sessionId: 'sess-i3674-e2e', result: 'Internal coordinator narration.' });
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({ op: 'live.subscribe' });
      kClient.onLive((ev) => liveEvents.push(ev));

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Coordinator', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });

      // 1. Mixed batch (worker completion ref_id=NULL + user issue_say) on coordinator (native harness)
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'worker-1',
          kind: 'message',
          refId: null,
          readUrgency: 'now',
          payload: { text: 'Background worker completed' },
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I3564',
          readUrgency: 'now',
          payload: { issueId: 'I3564', text: 'Owner check on I3564' },
        },
      });

      const mixedRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 'sess-mixed',
        turnId: 'turn-mixed-1',
        settingsPath,
        env: { ...process.env, LEAF_AGY_SEED_HOME: tmpDir },
        agyCliExecutor: fakeExec,
      });
      assert.equal(mixedRes.status, 'completed');
      await new Promise((r) => setTimeout(r, 40));

      const mixedLive = liveEvents.filter((e) => e.turnId === 'turn-mixed-1');
      assert.ok(mixedLive.length >= 5, `expected >= 5 live events, got ${mixedLive.length}`);
      for (const ev of mixedLive) {
        assert.equal(
          ev.meta?.issueId ?? null,
          null,
          `mixed-batch coordinator event ${ev.kind} must NOT be stamped with I3564`,
        );
      }
      const mixedTokens = mixedLive.filter((e) => e.kind === 'token');
      assert.equal(mixedTokens.length, 1);
      assert.equal(mixedTokens[0]?.meta?.internal, true);
      assert.equal(mixedTokens[0]?.meta?.channel, 'worklog');

      // 2. Pure single-issue batch (user issue_say only) on coordinator (native harness)
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I3564',
          readUrgency: 'now',
          payload: { issueId: 'I3564', text: 'Direct I3564 follow-up' },
        },
      });

      const pureRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 'sess-pure',
        turnId: 'turn-pure-1',
        settingsPath,
        env: { ...process.env, LEAF_AGY_SEED_HOME: tmpDir },
        agyCliExecutor: fakeExec,
      });
      assert.equal(pureRes.status, 'completed');
      await new Promise((r) => setTimeout(r, 40));

      const pureLive = liveEvents.filter((e) => e.turnId === 'turn-pure-1');
      assert.ok(pureLive.length >= 5);
      for (const ev of pureLive) {
        assert.equal(
          ev.meta?.issueId,
          'I3564',
          `pure single-issue event ${ev.kind} must be stamped with I3564`,
        );
      }
      const pureTokens = pureLive.filter((e) => e.kind === 'token');
      assert.equal(pureTokens.length, 1);
      assert.equal(pureTokens[0]?.meta?.internal, true);
      assert.equal(pureTokens[0]?.meta?.channel, 'worklog');
      assert.equal(pureTokens[0]?.meta?.issueId, 'I3564');

      // 3. API provider path also tags text_delta tokens as internal worklog
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I3564',
          readUrgency: 'now',
          payload: { issueId: 'I3564', text: 'API turn check' },
        },
      });
      const apiRes = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 'sess-api-i3674',
        turnId: 'turn-api-1',
        runtimeMode: 'api',
        provider: createModelProvider({
          kind: 'mock',
          steps: [{ text: 'API internal record', costCents: 1 }],
        }),
      });
      assert.equal(apiRes.status, 'completed');
      await new Promise((r) => setTimeout(r, 40));

      const apiTokens = liveEvents.filter((e) => e.turnId === 'turn-api-1' && e.kind === 'token');
      assert.ok(apiTokens.length >= 1, 'expected at least 1 API token live event');
      for (const tok of apiTokens) {
        assert.equal(tok.meta?.internal, true);
        assert.equal(tok.meta?.channel, 'worklog');
        assert.equal(tok.meta?.issueId, 'I3564');
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('delegate:* CLI prefix normalization across usage-accounting & turn-telemetry', () => {
  it('normalizeCliForAccounting canonicalizes delegate:*, pool:*, and driver aliases while preserving api:*', () => {
    assert.equal(normalizeCliForAccounting('codex'), 'codex');
    assert.equal(normalizeCliForAccounting('delegate:codex'), 'codex');
    assert.equal(normalizeCliForAccounting('delegate:codex/gpt-5.4'), 'codex');
    assert.equal(normalizeCliForAccounting('delegate:oar-codex/gpt-5.4'), 'codex');
    assert.equal(normalizeCliForAccounting('oar-codex'), 'codex');
    assert.equal(normalizeCliForAccounting('pool:codex'), 'codex');

    assert.equal(normalizeCliForAccounting('agy'), 'agy');
    assert.equal(normalizeCliForAccounting('agy-cli'), 'agy');
    assert.equal(normalizeCliForAccounting('delegate:agy'), 'agy');
    assert.equal(normalizeCliForAccounting('delegate:agy/gemini-4-neon'), 'agy');
    assert.equal(normalizeCliForAccounting('delegate:agy/claude-opus-5-5-high'), 'agy');
    assert.equal(normalizeCliForAccounting('delegate:agy-cli'), 'agy');

    assert.equal(normalizeCliForAccounting('claude'), 'claude');
    assert.equal(normalizeCliForAccounting('delegate:claude'), 'claude');
    assert.equal(normalizeCliForAccounting('delegate:oar-claude/claude-sonnet-4-6'), 'claude');
    assert.equal(normalizeCliForAccounting('oar-claude'), 'claude');

    assert.equal(normalizeCliForAccounting('api'), 'api');
    assert.equal(normalizeCliForAccounting('api:openai/gpt-5'), 'api');
    assert.equal(normalizeCliForAccounting('api:agy/gemini-3-pro'), 'api');

    assert.equal(normalizeCliForAccounting('mock'), 'mock');
    assert.equal(normalizeCliForAccounting('delegate:mock'), 'mock');
  });

  it('accounts for the CLI default model without treating mock drivers or explicit mock models as subscriptions', () => {
    const usage = { inputTokens: 34_220, cacheReadTokens: 27_565, outputTokens: 307 };
    const reconcile = (rawCli: string, model = 'mock/leaf-agent', costCents = 0) => reconcileUsageAndCost({
      rawUsage: { ...usage, costCents }, ownerSessionId: null, rawCli, model, targetContinuationKey: rawCli,
      env: {}, turnSucceeded: true, sawStepUsage: false, lookupPriorWatermark: () => null, runningWatermarks: new Map(),
    });
    for (const rawCli of ['oar-codex', 'pool:codex', 'codex-cli']) {
      const rec = reconcile(rawCli);
      assert.equal(rec.billingMode, 'subscription_estimated');
      assert.equal(rec.subscriptionEstimatedCents, 5);
      assert.equal(rec.costCents, 0);
      assert.equal(estimateFallbackTurnCostCents({ rawCli, model: 'mock/leaf-agent', usage, env: {} }), 5);
    }
    for (const rec of [reconcile('mock'), reconcile('delegate:mock'), reconcile('codex', 'mock/test')]) {
      assert.equal(rec.billingMode, undefined);
      assert.equal(rec.subscriptionEstimatedCents, undefined);
    }
    const paid = reconcile('pool:codex', 'mock/leaf-agent', 17);
    assert.equal(paid.billingMode, 'billed');
    assert.equal(paid.costCents, 17);
    const quote = reconcile('pool:claude', 'mock/leaf-agent', 17);
    assert.equal(quote.billingMode, 'subscription_estimated');
    assert.equal(quote.costCents, 0);
    assert.equal(quote.subscriptionEstimatedCents, 17);

    // Explicit `<cli>-cli/default` bindings must also normalize to the CLI family
    // while keeping mock drivers unbilled and preserving explicit model IDs.
    for (const [rawCli, model, expectedCli, expectedCents] of [
      ['oar-codex', 'codex-cli/default', 'codex', 5],
      ['pool:claude', 'claude-cli/default', 'claude', 3],
      ['agy-cli', 'agy-cli/default', 'agy', 1],
      ['opencode', 'opencode/default', 'opencode', 0],
    ] as const) {
      assert.deepEqual(resolveAccountingTarget(rawCli, model), { cli: expectedCli, model: expectedCli, isMock: false });
      const rec = reconcile(rawCli, model);
      assert.equal(rec.billingMode, 'subscription_estimated');
      assert.equal(rec.costCents, 0);
      if (expectedCents > 0) {
        const cliUsage = expectedCli === 'codex' ? usage : { inputTokens: 6_655, cacheReadTokens: 27_565, outputTokens: 307 };
        assert.equal(estimateFallbackTurnCostCents({ rawCli, model, usage: cliUsage, env: {} }), expectedCents);
      }
    }
    assert.deepEqual(resolveAccountingTarget('mock', 'codex-cli/default'), { cli: 'mock', model: 'codex-cli/default', isMock: true });
    assert.equal(reconcile('mock', 'codex-cli/default').billingMode, undefined);
    assert.deepEqual(resolveAccountingTarget('codex', 'codex-cli/gpt-5'), { cli: 'codex', model: 'codex-cli/gpt-5', isMock: false });
  });

  it('estimateFallbackTurnCostCents & reconcileUsageAndCost discount Codex cacheReadTokens for delegate:codex variants', () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 10_000,
      thinkingTokens: 4_000,
      cacheReadTokens: 900_000,
      cacheWriteTokens: 0,
    };
    const bareCodexCents = estimateFallbackTurnCostCents({
      usage,
      rawCli: 'codex',
      model: 'gpt-5.4',
      env: {},
    });
    // gpt-5 pricing: 250c/1M uncached input, 25c/1M cacheRead, 1000c/1M output.
    // uncached = 100k (25c) + cacheRead = 900k (22.5c) + effectiveOutput = max(10k, 4k) = 10k (10c) = 57.5 -> 58c.
    assert.equal(bareCodexCents, 58);

    for (const rawCli of ['delegate:codex', 'delegate:codex/gpt-5.4', 'delegate:oar-codex', 'oar-codex']) {
      const est = estimateFallbackTurnCostCents({
        usage,
        rawCli,
        model: 'delegate:codex/gpt-5.4',
        env: {},
      });
      assert.equal(est, bareCodexCents, `${rawCli} must apply Codex subset cache discount and reasoning output semantics`);

      const rec = reconcileUsageAndCost({
        rawUsage: { ...usage },
        ownerSessionId: null,
        rawCli,
        model: 'delegate:codex/gpt-5.4',
        targetContinuationKey: 'codex',
        env: {},
        turnSucceeded: true,
        sawStepUsage: false,
        lookupPriorWatermark: () => null,
        runningWatermarks: new Map(),
      });
      assert.equal(rec.costCents, 0);
      assert.equal(rec.billingMode, 'subscription_estimated');
      assert.equal(rec.subscriptionEstimatedCents, bareCodexCents);
    }

    // Additive CLIs (delegate:agy, delegate:claude) must match their bare counterparts and NOT subtract cacheRead from inputTokens.
    const agyBare = estimateFallbackTurnCostCents({ usage, rawCli: 'agy', model: 'gemini-4-neon', env: {} });
    const agyDel = estimateFallbackTurnCostCents({ usage, rawCli: 'delegate:agy', model: 'delegate:agy/gemini-4-neon', env: {} });
    assert.equal(agyDel, agyBare);

    const claudeBare = estimateFallbackTurnCostCents({ usage, rawCli: 'claude', model: 'claude-sonnet-4-6', env: {} });
    const claudeDel = estimateFallbackTurnCostCents({
      usage,
      rawCli: 'delegate:claude',
      model: 'delegate:claude/claude-sonnet-4-6',
      env: {},
    });
    assert.equal(claudeDel, claudeBare);

    assert.equal(estimateFallbackTurnCostCents({ usage, rawCli: 'delegate:mock', model: 'delegate:mock', env: {} }), 0);
  });

  it('inferPricingKind, isCumulativeSessionUsage, and Claude subscription detection honor delegate:* prefixes', () => {
    assert.equal(inferPricingKind('delegate:agy', 'delegate:agy'), 'gemini');
    assert.equal(inferPricingKind('default', 'delegate:codex'), 'openai');
    assert.equal(inferPricingKind('default', 'delegate:oar-claude'), 'anthropic');

    const dummyUsage = { inputTokens: 100, outputTokens: 20 };
    assert.equal(isCumulativeSessionUsage({ usage: dummyUsage, rawCli: 'delegate:agy' }), true);
    assert.equal(isCumulativeSessionUsage({ usage: dummyUsage, rawCli: 'delegate:agy/gemini-4-neon' }), true);
    assert.equal(isCumulativeSessionUsage({ usage: dummyUsage, rawCli: 'delegate:agy-cli' }), true);
    assert.equal(isCumulativeSessionUsage({ usage: dummyUsage, rawCli: 'api:agy/gemini-3-pro' }), false);
    assert.equal(isCumulativeSessionUsage({ usage: dummyUsage, rawCli: 'delegate:codex' }), false);
    assert.equal(isCumulativeSessionUsage({ usage: dummyUsage, rawCli: 'delegate:claude' }), false);

    // delegate:claude subscription reports list price -> zeroed billed costCents, preserved as subscriptionEstimatedCents
    const claudeSub = reconcileUsageAndCost({
      rawUsage: { inputTokens: 1000, outputTokens: 200, costCents: 42 },
      ownerSessionId: null,
      rawCli: 'delegate:claude',
      model: 'delegate:claude/claude-sonnet-4-6',
      targetContinuationKey: 'claude',
      env: {},
      turnSucceeded: true,
      sawStepUsage: false,
      lookupPriorWatermark: () => null,
      runningWatermarks: new Map(),
    });
    assert.equal(claudeSub.costCents, 0);
    assert.equal(claudeSub.billingMode, 'subscription_estimated');
    assert.equal(claudeSub.subscriptionEstimatedCents, 42);

    // delegate:agy running a claude model is NOT Claude CLI and must preserve explicit upstream costCents
    const agyClaudeModel = reconcileUsageAndCost({
      rawUsage: { inputTokens: 1000, outputTokens: 200, costCents: 15 },
      ownerSessionId: null,
      rawCli: 'delegate:agy/claude-opus-5-5-high',
      model: 'delegate:agy/claude-opus-5-5-high',
      targetContinuationKey: 'agy',
      env: {},
      turnSucceeded: true,
      sawStepUsage: false,
      lookupPriorWatermark: () => null,
      runningWatermarks: new Map(),
    });
    assert.equal(agyClaudeModel.costCents, 15);
    assert.equal(agyClaudeModel.billingMode, 'billed');
  });

  it('turn-telemetry sets inputTokensIncludesCache and agy_cli_exit_1 consistently for delegate:* rawCli values', () => {
    const codexRec = buildHarnessTurnAssistantPayload({
      isDelegate: true,
      rawCli: 'delegate:codex',
      engine: 'delegate:codex',
      effectiveNativeRuntimeMode: 'codex-cli',
      driverId: 'codex',
      targetContinuationKey: 'codex',
      turnId: 'turn-i4634-codex',
      exitCode: 0,
      effectiveDurationMs: 100,
      turnIssueId: null,
      effectiveTimedOut: false,
      effectiveInterrupted: false,
      isFailedExit: false,
      accountFatal: null,
      replyText: 'ok',
      stderr: '',
      streamEventsCount: 0,
      toolCallDuringHandshake: false,
      isQuotaOrRateLimit: false,
      persistedSteps: [],
      compactedInTurn: false,
      postTurnCompactId: '',
      persistedSessionId: null,
      endedByCtxPost: false,
      usage: { inputTokens: 1_000_000, outputTokens: 10_000, cacheReadTokens: 900_000, totalTokens: 1_010_000 },
      sawStepUsage: false,
      lastStepContextTokens: 0,
      resumeSessionId: null,
      deltaAlreadyApplied: false,
      timingTracker: createTurnTimingTracker(Date.now()),
      promptTruncations: [],
    });
    const codexUsageMeta = codexRec.meta.usage as Record<string, unknown>;
    assert.equal(codexUsageMeta.inputTokensIncludesCache, true);
    assert.equal(codexUsageMeta.cacheHitRate, 0.9);

    const agyRec = buildHarnessTurnAssistantPayload({
      isDelegate: true,
      rawCli: 'delegate:agy',
      engine: 'delegate:agy',
      effectiveNativeRuntimeMode: 'agy-cli',
      driverId: 'agy',
      targetContinuationKey: 'agy',
      turnId: 'turn-i4634-agy',
      exitCode: 0,
      effectiveDurationMs: 100,
      turnIssueId: null,
      effectiveTimedOut: false,
      effectiveInterrupted: false,
      isFailedExit: false,
      accountFatal: null,
      replyText: 'ok',
      stderr: '',
      streamEventsCount: 0,
      toolCallDuringHandshake: false,
      isQuotaOrRateLimit: false,
      persistedSteps: [],
      compactedInTurn: false,
      postTurnCompactId: '',
      persistedSessionId: null,
      endedByCtxPost: false,
      usage: { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 900_000, totalTokens: 1_010_000 },
      sawStepUsage: false,
      lastStepContextTokens: 0,
      resumeSessionId: null,
      deltaAlreadyApplied: false,
      timingTracker: createTurnTimingTracker(Date.now()),
      promptTruncations: [],
    });
    const agyUsageMeta = agyRec.meta.usage as Record<string, unknown>;
    assert.equal(agyUsageMeta.inputTokensIncludesCache, false);
    assert.equal(agyUsageMeta.cacheHitRate, 0.9);

    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'delegate:agy', exitCode: 1, failed: true }),
      'agy_cli_exit_1',
    );
  });

  it('prices and records OAR Claude and Antigravity cache-inclusive usage without double-counting', () => {
    for (const spec of [
      { rawCli: 'claude', driverId: 'oar-claude', runtimeMode: 'claude-cli' as const, contKey: 'claude', model: 'claude', expectedCents: 4 },
      { rawCli: 'agy', driverId: 'oar-agy', runtimeMode: 'agy-cli' as const, contKey: 'agy', model: 'agy', expectedCents: 2 },
    ]) {
      const rec = reconcileUsageAndCost({
        rawUsage: {
          inputTokens: 70_000,
          outputTokens: 300,
          cacheReadTokens: 65_000,
          cacheWriteTokens: 0,
          totalTokens: 70_300,
          contextTokens: 70_000,
          usageKind: 'turn_total',
        },
        ownerSessionId: null,
        rawCli: spec.rawCli,
        driverId: spec.driverId,
        model: spec.model,
        targetContinuationKey: spec.contKey,
        env: {},
        turnSucceeded: true,
        sawStepUsage: false,
        lookupPriorWatermark: () => null,
        runningWatermarks: new Map(),
      });
      assert.equal(rec.billingMode, 'subscription_estimated');
      assert.equal(rec.costCents, 0);
      assert.equal(rec.subscriptionEstimatedCents, spec.expectedCents, `${spec.rawCli} fallback estimate should discount cached reads`);

      const payload = buildHarnessTurnAssistantPayload({
        isDelegate: false,
        rawCli: spec.rawCli,
        engine: spec.rawCli,
        effectiveNativeRuntimeMode: spec.runtimeMode,
        driverId: spec.driverId,
        targetContinuationKey: spec.contKey,
        turnId: `turn-cache-${spec.rawCli}`,
        exitCode: 0,
        effectiveDurationMs: 100,
        turnIssueId: null,
        effectiveTimedOut: false,
        effectiveInterrupted: false,
        isFailedExit: false,
        accountFatal: null,
        replyText: 'ok',
        stderr: '',
        streamEventsCount: 1,
        toolCallDuringHandshake: false,
        isQuotaOrRateLimit: false,
        persistedSteps: [],
        compactedInTurn: false,
        postTurnCompactId: 'genesis',
        persistedSessionId: `sess-${spec.rawCli}`,
        endedByCtxPost: false,
        usage: rec.usage,
        rawUsage: rec.usage,
        sawStepUsage: false,
        lastStepContextTokens: 0,
        contextWindowTokens: 200_000,
        billingMode: rec.billingMode,
        subscriptionEstimatedCents: rec.subscriptionEstimatedCents,
        resumeSessionId: null,
        deltaAlreadyApplied: rec.deltaApplied,
        timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() }),
        promptTruncations: [],
      });
      const usageMeta = payload.meta.usage as Record<string, unknown>;
      assert.equal(usageMeta.inputTokens, 70_000);
      assert.equal(usageMeta.cacheReadTokens, 65_000);
      assert.equal(usageMeta.inputTokensIncludesCache, true);
      assert.equal(Math.round((usageMeta.cacheHitRate as number) * 1000) / 10, 92.9);
      assert.equal(payload.meta.subscriptionEstimatedCents, spec.expectedCents);
    }
  });

  it('persists context-only ACP usage_update readings across turns via executeDelegateMode while rejecting cumulative zero-delta stale context', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-kimi-acp-ctx-'));
    try {
      for (const ctxTokens of [70_000, 125_000]) {
        const readings: Array<[number, number | undefined]> = [];
        const outcome = await executeDelegateMode({
          params: {
            actor: { id: 'worker-kimi-1', kind: 'worker', workDir: tmpDir, model: 'delegate:kimi' },
            peekedInbox: [],
            store: { inbox: { listSentByActor: () => [], sentSince: () => [] } },
            client: {},
            tracesDir: tmpDir,
            turnId: `turn-kimi-${ctxTokens}`,
            sessionId: 'sess-kimi',
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: { emit() {}, emitDelta() {} },
          } as never,
          rawCli: 'kimi',
          engine: 'delegate:kimi',
          wtInfo: { worktreeRoot: tmpDir, delegateCwd: tmpDir },
          env: {},
          localRuntime: null,
          resumeSessionId: ctxTokens === 125_000 ? 'kimi-sess-1' : null,
          prompt: 'check context',
          buildFreshPrompt: () => 'check context',
          timeoutMs: 5_000,
          watchdog: createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {}),
          stepInterrupt: createStepBoundaryInterruptController(50, () => {}),
          toolKeys: createActiveToolKeyTracker(),
          stepCollector: createTurnStepCollector(),
          toolNameByCallId: new Map(),
          watchdogTimedOutReason: () => null,
          onStepContextTokens: (tokens, _id, window) => readings.push([tokens, window]),
          delegateExec: {
            async runDelegate(_req, onEvent) {
              const usage = {
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                contextTokens: ctxTokens,
                usageKind: 'turn_total' as const,
              };
              onEvent?.({ type: 'usage', usage, contextWindow: 200_000, ts: Date.now() });
              return {
                exitCode: 0,
                text: 'ok',
                externalSessionId: 'kimi-sess-1',
                usage: { ...usage, contextWindow: 200_000 },
                events: [{ type: 'usage', usage, contextWindow: 200_000, ts: Date.now() }],
              };
            },
          },
        });
        assert.deepEqual(readings, [[ctxTokens, 200_000]]);
        assert.equal(outcome.sawStepUsage, true);
        assert.equal(outcome.lastStepContextTokens, ctxTokens);
        assert.equal(outcome.contextWindowTokens, 200_000);

        const payload = buildHarnessTurnAssistantPayload({
          isDelegate: true,
          rawCli: 'delegate:kimi',
          engine: 'delegate:kimi',
          effectiveNativeRuntimeMode: 'agy-cli',
          driverId: 'oar-kimi',
          targetContinuationKey: 'kimi',
          turnId: `turn-kimi-${ctxTokens}`,
          exitCode: 0,
          effectiveDurationMs: 250,
          turnIssueId: null,
          effectiveTimedOut: false,
          effectiveInterrupted: false,
          isFailedExit: false,
          accountFatal: null,
          replyText: 'ok',
          stderr: '',
          streamEventsCount: 1,
          toolCallDuringHandshake: false,
          isQuotaOrRateLimit: false,
          persistedSteps: [],
          compactedInTurn: false,
          postTurnCompactId: 'genesis',
          persistedSessionId: 'kimi-sess-1',
          endedByCtxPost: false,
          usage: outcome.usage,
          sawStepUsage: outcome.sawStepUsage,
          lastStepContextTokens: outcome.lastStepContextTokens,
          contextWindowTokens: outcome.contextWindowTokens,
          resumeSessionId: ctxTokens === 125_000 ? 'kimi-sess-1' : null,
          deltaAlreadyApplied: false,
          timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() }),
          promptTruncations: [],
        });
        assert.equal(payload.meta.contextTokens, ctxTokens);
        assert.equal(payload.meta.contextWindowTokens, 200_000);
        assert.equal((payload.meta.usage as { contextTokens?: number }).contextTokens, ctxTokens);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Cumulative zero-delta turns without step usage still suppress stale contextTokens
    const staleCum = buildHarnessTurnAssistantPayload({
      isDelegate: false,
      rawCli: 'agy',
      engine: 'agy',
      effectiveNativeRuntimeMode: 'agy-cli',
      driverId: 'agy',
      targetContinuationKey: 'agy',
      turnId: 'turn-cum-zero',
      exitCode: 0,
      effectiveDurationMs: 100,
      turnIssueId: null,
      effectiveTimedOut: false,
      effectiveInterrupted: false,
      isFailedExit: false,
      accountFatal: null,
      replyText: 'ok',
      stderr: '',
      streamEventsCount: 0,
      toolCallDuringHandshake: false,
      isQuotaOrRateLimit: false,
      persistedSteps: [],
      compactedInTurn: false,
      postTurnCompactId: 'genesis',
      persistedSessionId: 'agy-sess-1',
      endedByCtxPost: false,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        contextTokens: 99_000,
        usageKind: 'cumulative_session',
      },
      sawStepUsage: false,
      lastStepContextTokens: 0,
      resumeSessionId: 'agy-sess-1',
      deltaAlreadyApplied: true,
      timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() }),
      promptTruncations: [],
    });
    assert.equal(staleCum.meta.contextTokens, undefined);
  });

  it('respects Codex turn/completed Retry-After 60s in settleHarnessTurnHealth when standalone error notification is missing', async () => {
    const mapper = createOarEventMapper({ fromOarInputId: (id) => id });
    const nowMs = 1_700_000_000_000;
    const ended = mapper.mapEvent(
      {
        kind: 'turn_ended',
        outcome: { kind: 'failed', reason: 'failed', failure: 'rate_limited' },
      },
      {
        sessionId: 'codex-single-slot',
        isRoot: true,
        agentPath: [] as const,
        receivedAt: nowMs,
        frameType: 'turn/completed',
        native: {
          threadId: 'thr-single',
          turn: {
            id: 'turn-2',
            status: 'failed',
            error: {
              message: 'Rate limit exceeded. Retry after 60 seconds.',
              codexErrorInfo: 'rateLimitExceeded',
            },
          },
        },
        frameHasTurnEnded: true,
      },
    );
    assert.ok(ended && ended.type === 'turn_ended' && ended.failure);
    const structuredFailure = toStructuredTurnFailure(ended.failure);
    assert.ok(structuredFailure);
    assert.equal(structuredFailure.retryAfterMs, 60_000);

    const health = await settleHarnessTurnHealth({
      accountFatal: null,
      isQuotaOrRateLimit: true,
      isBillingFailure: false,
      isFailoverAllCooldown: false,
      isFailoverAllModelUnavailable: false,
      modelUnavailable: null,
      slotAuthExpired: null,
      rawCli: 'codex',
      resolvedModel: 'codex',
      turnIssueId: null,
      isHandshake: false,
      runtimeLease: null,
      localRuntime: null,
      store: null as never,
      client: null as never,
      actor: { id: 'worker-codex-1', kind: 'worker', name: 'w', status: 'idle', model: 'codex', workDir: '/tmp' } as never,
      engine: 'delegate:codex',
      replyText: '',
      diagText: ended.failure.message,
      stderr: '',
      structuredFailure,
      env: {},
      fallbackRetryAfterMs: 5_000,
      nowMs,
    });
    assert.ok(
      (health.turnRetryAfterMs ?? 0) >= 60_000,
      `expected >= 60000ms backoff from terminal turn/completed frame, got ${String(health.turnRetryAfterMs)}`,
    );
  });

  it('preserves contextTokens and telemetry_conservation across single-step OAR turn_total, multi-step usage_update, delegate fold/abort, and cold-resume pre-dispatch replay', async () => {
    // 1. extractDelegateUsage preserves contextTokens across split usage_update + prompt response events (both orders)
    const forward = extractDelegateUsage({
      exitCode: 0,
      text: 'ok',
      events: [
        { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 120_000, usageKind: 'turn_total' } },
        { type: 'usage', usage: { inputTokens: 101_200, outputTokens: 450, cacheReadTokens: 80_000, inputTokensIncludesCache: true, usageKind: 'turn_total' } },
      ],
    });
    assert.equal(forward?.inputTokens, 101_200);
    assert.equal(forward?.contextTokens, 120_000);

    const reverse = extractDelegateUsage({
      exitCode: 0,
      text: 'ok',
      events: [
        { type: 'usage', usage: { inputTokens: 101_200, outputTokens: 450, cacheReadTokens: 80_000, inputTokensIncludesCache: true, usageKind: 'turn_total' } },
        { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 125_000, usageKind: 'turn_total' } },
      ],
    });
    assert.equal(reverse?.inputTokens, 101_200);
    assert.equal(reverse?.contextTokens, 125_000);

    // 2. executeDelegateMode preserves contextTokens across non-step usage_update -> prompt usage on abort & omitted result context
    const delTmp = makeTmpDir('leaf-del-fold-ctx-');
    try {
      const abortCtrl = new AbortController();
      const abortedOutcome = await executeDelegateMode({
        params: {
          actor: { id: 'w-del-fold', kind: 'worker', workDir: delTmp, model: 'delegate:agy' },
          peekedInbox: [],
          store: { inbox: { listSentByActor: () => [], sentSince: () => [] } },
          client: {},
          tracesDir: delTmp,
          turnId: 'turn-del-fold-abort',
          sessionId: 'sess-del-fold',
          turnAbort: abortCtrl,
          getInterrupted: () => ({ interrupted: true, reason: 'user_abort' }),
          live: { emit() {}, emitDelta() {} },
        } as never,
        rawCli: 'agy',
        engine: 'delegate:agy',
        wtInfo: { worktreeRoot: delTmp, delegateCwd: delTmp },
        env: {},
        localRuntime: null,
        resumeSessionId: null,
        prompt: 'check fold',
        buildFreshPrompt: () => 'check fold',
        timeoutMs: 5_000,
        watchdog: createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {}),
        stepInterrupt: createStepBoundaryInterruptController(50, () => {}),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
        delegateExec: {
          async runDelegate(_req, onEvent) {
            onEvent?.({
              type: 'usage',
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 120_000, usageKind: 'turn_total' },
              contextWindow: 1_000_000,
              ts: Date.now(),
            });
            onEvent?.({
              type: 'usage',
              usage: { inputTokens: 101_200, outputTokens: 450, cacheReadTokens: 80_000, inputTokensIncludesCache: true, usageKind: 'turn_total' },
              ts: Date.now(),
            });
            abortCtrl.abort('user_abort');
            throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
          },
        },
      });
      assert.equal(abortedOutcome.aborted, true);
      assert.equal(abortedOutcome.usage?.inputTokens, 101_200);
      assert.equal(abortedOutcome.usage?.contextTokens, 120_000);

      const omittedCtxOutcome = await executeDelegateMode({
        params: {
          actor: { id: 'w-del-fold', kind: 'worker', workDir: delTmp, model: 'delegate:agy' },
          peekedInbox: [],
          store: { inbox: { listSentByActor: () => [], sentSince: () => [] } },
          client: {},
          tracesDir: delTmp,
          turnId: 'turn-del-omitted-ctx',
          sessionId: 'sess-del-fold-2',
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: { emit() {}, emitDelta() {} },
        } as never,
        rawCli: 'agy',
        engine: 'delegate:agy',
        wtInfo: { worktreeRoot: delTmp, delegateCwd: delTmp },
        env: {},
        localRuntime: null,
        resumeSessionId: null,
        prompt: 'check omitted result ctx',
        buildFreshPrompt: () => 'check omitted result ctx',
        timeoutMs: 5_000,
        watchdog: createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {}),
        stepInterrupt: createStepBoundaryInterruptController(50, () => {}),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
        delegateExec: {
          async runDelegate(_req, onEvent) {
            onEvent?.({
              type: 'usage',
              usage: { inputTokens: 50_000, outputTokens: 200, contextTokens: 50_000, inputTokensIncludesCache: true, usageKind: 'turn_total' },
              ts: Date.now(),
            });
            return {
              exitCode: 0,
              text: 'done',
              externalSessionId: 'del-fold-sid',
              usage: { inputTokens: 50_000, outputTokens: 200, inputTokensIncludesCache: true, usageKind: 'turn_total' },
            };
          },
        },
      });
      assert.equal(omittedCtxOutcome.usage?.inputTokens, 50_000);
      assert.equal(omittedCtxOutcome.usage?.contextTokens, 50_000);
    } finally {
      fs.rmSync(delTmp, { recursive: true, force: true });
    }

    // 3. Native runTurnLoop E2E: single-step OAR turn_total without usage_update, multi-step usage_update refresh,
    //    and cold-resume pre-dispatch replayed usage_updated on failed turn all satisfy telemetry_conservation === 'ok'.
    const tmpDir = makeTmpDir('leaf-oar-telemetry-conservation-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 300_000 }), 'utf8');

    let turnIndex = 0;
    const oarCaps: HarnessCapabilities = {
      transport: 'rpc',
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'none',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      supportsNativeSubagents: false,
      supportsPersistentSession: false,
      supportsEffort: false,
      spawnsPerTurn: true,
    };
    const oarDriver: HarnessDriver = {
      id: 'oar-agy',
      continuationKey: 'agy',
      capabilities: () => oarCaps,
      async detect(): Promise<DriverInstallation> {
        return { installed: true, version: '1.5.20' };
      },
      async open(): Promise<HarnessSessionSpi> {
        const myTurn = turnIndex++;
        const listeners = new Set<(rec: RawRecord) => void>();
        const emitted: RawRecord[] = [];
        let seq = 0;
        const emitFrame = (frameType: string, events: RuntimeEventBody[]) => {
          const rec: RawRecord = {
            kind: 'frame',
            sessionId: 'oar-root',
            agentPath: [],
            seq: ++seq,
            receivedAt: Date.now(),
            frameType,
            native: {},
            events,
          };
          emitted.push(rec);
          for (const fn of listeners) fn(rec);
        };
        if (myTurn === 2) {
          // Simulate pre-dispatch replay emitted during open() on cold resume before prompt() is dispatched.
          emitFrame('oar/usage', [{
            type: 'usage_updated',
            usageKind: 'turn_total',
            contextTokens: 120_000,
            usage: { inputTokens: 50_000, outputTokens: 200, totalTokens: 50_200, contextTokens: 120_000, inputTokensIncludesCache: true, usageKind: 'turn_total' },
          }]);
        }
        return {
          driverId: 'oar-agy',
          rootSessionId: 'oar-root',
          externalSessionId: myTurn === 0 ? null : 'oar-agy-sess-1',
          capabilities: oarCaps,
          subscribeRaw(fn, subOpts) {
            const afterSeq = subOpts?.afterSeq ?? 0;
            for (const rec of emitted) {
              if (rec.seq > afterSeq) fn(rec);
            }
            listeners.add(fn);
            return () => { listeners.delete(fn); };
          },
          records() { return emitted; },
          setInteractionHandler() {},
          async queue(): Promise<ControlOutcome> { return { ok: true, requestId: `q-${myTurn}` }; },
          async prompt(): Promise<ControlOutcome> {
            if (myTurn === 0) {
              // Turn 0: single-step OAR ACP turn_total without usage_update
              emitFrame('oar/frame', [
                { type: 'session_opened', externalSessionId: 'oar-agy-sess-1', resumed: false },
                { type: 'text_delta', text: 'single step answer', provisional: false },
                {
                  type: 'usage_updated',
                  usageKind: 'turn_total',
                  usage: { inputTokens: 101_200, outputTokens: 450, cacheReadTokens: 80_000, totalTokens: 101_650, inputTokensIncludesCache: true, usageKind: 'turn_total' },
                },
                { type: 'turn_ended', outcome: 'completed', finalText: 'single step answer' },
              ]);
            } else if (myTurn === 1) {
              // Turn 1: multi-step OAR ACP with step 1 usage_update (120k) -> tool -> step 2 usage_update (135k) -> prompt usage (255k, no ctx)
              emitFrame('oar/frame', [
                { type: 'session_opened', externalSessionId: 'oar-agy-sess-1', resumed: true },
                {
                  type: 'usage_updated',
                  usageKind: 'turn_total',
                  contextTokens: 120_000,
                  contextWindow: 1_000_000,
                  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 120_000, usageKind: 'turn_total' },
                },
                { type: 'tool_started', callId: 'c1', toolName: 'bash', input: { raw: 'echo ok' } },
                { type: 'tool_ended', callId: 'c1', toolName: 'bash', output: { raw: 'ok', isError: false } },
                {
                  type: 'usage_updated',
                  usageKind: 'turn_total',
                  contextTokens: 135_000,
                  contextWindow: 1_000_000,
                  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 135_000, usageKind: 'turn_total' },
                },
                {
                  type: 'usage_updated',
                  usageKind: 'turn_total',
                  usage: { inputTokens: 255_000, outputTokens: 900, cacheReadTokens: 200_000, totalTokens: 255_900, inputTokensIncludesCache: true, usageKind: 'turn_total' },
                },
                { type: 'turn_ended', outcome: 'completed', finalText: 'multi step answer' },
              ]);
            } else {
              // Turn 2: fails immediately after pre-dispatch replay without emitting fresh turn usage
              emitFrame('oar/frame', [
                {
                  type: 'turn_ended',
                  outcome: 'failed',
                  failure: { kind: 'provider', message: 'upstream transient error', retryable: false },
                },
              ]);
            }
            return { ok: true, requestId: `p-${myTurn}` };
          },
          async abort(): Promise<ControlOutcome> { return { ok: true, requestId: `a-${myTurn}` }; },
          async dispose(): Promise<void> {},
        };
      },
    };
    const registry = new HarnessDriverRegistry();
    registry.register(oarDriver);

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);
    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent-oar-cons',
          kind: 'root',
          name: 'OAR Conservation',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      const runOne = async (sid: string, text: string) => {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent-oar-cons', senderId: 'user', kind: 'user_message', payload: { text } },
        });
        return runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent-oar-cons',
          sessionId: sid,
          settingsPath,
          harnessRegistry: registry,
          harnessDriverId: 'oar-agy',
          retryMaxAttempts: 1,
          env: { ...process.env, LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1' },
        });
      };

      const r0 = await runOne('oar-s1', 'turn 0');
      assert.equal(r0.status, 'completed', r0.reason);
      const r1 = await runOne('oar-s2', 'turn 1');
      assert.equal(r1.status, 'completed', r1.reason);
      const r2 = await runOne('oar-s3', 'turn 2');
      assert.equal(r2.status, 'failed', r2.reason);

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('agent-oar-cons').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 3);
        // Turn 0: single-step OAR turn_total populates exact contextTokens
        assert.equal(asst[0]!.meta?.inputTokens, 101_200);
        assert.equal(asst[0]!.meta?.contextTokens, 101_200);
        assert.equal((asst[0]!.meta?.usage as { contextTokens?: number } | undefined)?.contextTokens, 101_200);
        // Turn 1: step-2 usage_update refreshes lastStepContextTokens to 135k (not stale 120k, not 255k sum)
        assert.equal(asst[1]!.meta?.inputTokens, 255_000);
        assert.equal(asst[1]!.meta?.contextTokens, 135_000);
        assert.equal((asst[1]!.meta?.usage as { contextTokens?: number } | undefined)?.contextTokens, 135_000);
        // Turn 2: pre-dispatch replay never bleeds phantom inputTokens without contextTokens
        assert.equal(asst[2]!.meta?.inputTokens, undefined);
        assert.equal(asst[2]!.meta?.usage, undefined);
      } finally {
        ro.close();
      }

      const inv = evaluateConservationInvariants(kdb.raw, { actorId: 'agent-oar-cons', actorKind: 'root' });
      const tel = inv.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(tel.status, 'ok', `expected telemetry_conservation ok, got: ${tel.summary}`);
      assert.equal(tel.count, 0);
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('backfills contextTokens for fresh cumulative result-only frames and multi-step turn_total disconnects while protecting resumed/stale edge cases', () => {
    const baseOpts = {
      accumulatedEventUsage: null,
      lastUsageEvent: null,
      sawStaleUsageEvent: false,
      directSawStepUsage: undefined as boolean | undefined,
      directLastStepContextTokens: 0,
      directContextWindowTokens: undefined as number | undefined,
      directStructuredFailure: null,
      eventSawStepUsage: false,
      eventLastStepContextTokens: 0,
      eventExplicitContextTokens: 0,
      eventContextWindowTokens: undefined as number | undefined,
      eventStructuredFailure: null,
    };

    // 1. Fresh agy-stream-json result-only frame (cumulative_session, no explicit context_tokens)
    const freshCumulative = resolveFinalDelegateUsageAndFailure({
      ...baseOpts,
      rawCli: 'agy',
      resumedSession: false,
      resolvedToolCallsCount: 2,
      directContextWindowTokens: 1_000_000,
      delegateRes: {
        exitCode: 0,
        text: 'done',
        usage: {
          inputTokens: 90_000,
          cacheReadTokens: 30_000,
          outputTokens: 600,
          usageKind: 'cumulative_session',
        },
      },
    });
    assert.equal(freshCumulative.usage?.contextTokens, 40_000);

    // 2. Resumed cumulative_session WITH observed step contextTokens backfills observed value
    const resumedWithStep = resolveFinalDelegateUsageAndFailure({
      ...baseOpts,
      rawCli: 'agy',
      resumedSession: true,
      resolvedToolCallsCount: 1,
      eventSawStepUsage: true,
      eventLastStepContextTokens: 128_500,
      delegateRes: {
        exitCode: 0,
        text: 'done',
        usage: {
          inputTokens: 250_000,
          outputTokens: 400,
          usageKind: 'cumulative_session',
        },
      },
    });
    assert.equal(resumedWithStep.usage?.contextTokens, 128_500);

    // 3. Resumed cumulative_session result-only WITHOUT step usage must NOT fabricate contextTokens
    const resumedNoStep = resolveFinalDelegateUsageAndFailure({
      ...baseOpts,
      rawCli: 'agy',
      resumedSession: true,
      resolvedToolCallsCount: 0,
      delegateRes: {
        exitCode: 0,
        text: 'done',
        usage: {
          inputTokens: 250_000,
          outputTokens: 400,
          usageKind: 'cumulative_session',
        },
      },
    });
    assert.equal(resumedNoStep.usage?.contextTokens, undefined);

    // 4. OAR ACP multi-step turn_total disconnecting before non-stale usage_update (direct + stale prior)
    const oarMultiStep = resolveFinalDelegateUsageAndFailure({
      ...baseOpts,
      rawCli: 'agy',
      resumedSession: true,
      resolvedToolCallsCount: 3,
      sawStaleUsageEvent: true,
      directSawStepUsage: false,
      directContextWindowTokens: 200_000,
      delegateRes: {
        exitCode: 1,
        text: '',
        usage: {
          inputTokens: 400_000,
          cacheReadTokens: 80_000,
          outputTokens: 1_200,
          usageKind: 'turn_total',
        },
      },
    });
    assert.equal(oarMultiStep.usage?.contextTokens, 120_000);

    // 5. Multi-step turn_total clamped to contextWindow when promptTotal / steps exceeds window
    const oarClamped = resolveFinalDelegateUsageAndFailure({
      ...baseOpts,
      rawCli: 'agy',
      resolvedToolCallsCount: 1,
      directContextWindowTokens: 100_000,
      delegateRes: {
        exitCode: 0,
        text: 'ok',
        usage: {
          inputTokens: 500_000,
          outputTokens: 200,
          usageKind: 'turn_total',
        },
      },
    });
    assert.equal(oarClamped.usage?.contextTokens, 100_000);

    // 6. Stale-only event with no direct delegateRes.usage keeps contextTokens undefined
    const staleOnly = resolveFinalDelegateUsageAndFailure({
      ...baseOpts,
      rawCli: 'agy',
      resolvedToolCallsCount: 0,
      sawStaleUsageEvent: true,
      accumulatedEventUsage: { inputTokens: 400, outputTokens: 0, usageKind: 'turn_total' },
      delegateRes: {
        exitCode: 0,
        text: 'ok',
      },
    });
    assert.equal(staleOnly.usage?.contextTokens, undefined);
  });
});
