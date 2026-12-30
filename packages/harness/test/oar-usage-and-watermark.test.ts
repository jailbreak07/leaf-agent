import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AgyStreamJsonDriver,
  HarnessSessionKernel,
  OAR_CLAUDE_CAPABILITIES,
  OarClaudeDriver,
  OarCodexDriver,
  adaptExternalOarSession,
  createHarnessSession,
  parseAgyStreamLine,
  subtractUsageSnapshots,
  type ExternalOarSession,
  type HarnessEvent,
  type HarnessSession,
  type UsageSnapshot,
} from '../src/index.ts';
import { createOarEventMapper } from '../src/oar/oar-event-mapper.ts';

function makeFakeOarSession(opts: {
  id?: string;
  withSteer?: boolean;
} = {}): {
  session: ExternalOarSession;
  emitRaw: (record: Record<string, unknown>) => void;
} {
  const id = opts.id ?? 'oar-sess-1';
  const observers = new Set<(record: Record<string, unknown>) => void>();
  const okRes = () => ({ request: { id: 'req-1' }, response: { body: { kind: 'accepted' } } });
  const session: ExternalOarSession = {
    id,
    async prompt() { return okRes(); },
    ...(opts.withSteer ? { async steer() { return okRes(); } } : {}),
    async queue() { return okRes(); },
    async abort() { return okRes(); },
    rawEvents(obs) {
      observers.add(obs);
      return () => { observers.delete(obs); };
    },
    async dispose() { observers.clear(); },
  };
  return {
    session,
    emitRaw(record) {
      for (const obs of observers) obs(record);
    },
  };
}

describe('agy interrupted recognition & OAR claude step watermark', () => {
  it('recognizes agy result(status:"ERROR", finished_reason:"interrupted") as cancelled with zero failure and preserved sessionId', () => {
    const line = JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'agy-conv-int-1',
        status: 'ERROR',
        finished_reason: 'interrupted',
        usage: { input_tokens: 1200, output_tokens: 45, cache_read_tokens: 18000 },
      },
    });
    const parsed = parseAgyStreamLine(line);
    assert.equal(parsed.externalSessionId, 'agy-conv-int-1');
    assert.equal(parsed.failure, undefined, 'interrupted result must NOT produce a ClassifiedFailure');
    const ended = parsed.events.find((e) => e.type === 'turn_ended');
    assert.ok(ended && ended.type === 'turn_ended');
    assert.equal(ended.outcome, 'cancelled');
    assert.equal(ended.failure, undefined);
  });

  it('AgyStreamJsonDriver handles SIGTERM -> result(status:"ERROR", finished_reason:"interrupted") + exitCode:1, signal:null without failure or losing sessionId', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d42-agy-int-'));
    const scriptPath = path.join(tmpDir, 'mock-agy-int.mjs');
    fs.writeFileSync(
      scriptPath,
      [
        'import readline from "node:readline";',
        'process.on("SIGTERM", () => {',
        '  console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy-int-sess-42", status: "ERROR", finished_reason: "interrupted", usage: { input_tokens: 2000, output_tokens: 50, cache_read_tokens: 240000 } } }));',
        '  process.exit(1);',
        '});',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.once("line", () => {',
        '  console.log(JSON.stringify({ event: "init", conversation_id: "agy-int-sess-42", init: { model: "gemini-4-neon" } }));',
        '  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy-int-sess-42", step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 2000, output_tokens: 50, cache_read_tokens: 240000 } } }));',
        '});',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    try {
      const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [scriptPath] });
      const spi = await driver.open({ cwd: tmpDir, permissionMode: 'full_access' });
      const session = createHarnessSession(spi, { cwd: tmpDir });
      const events: HarnessEvent[] = [];
      let turnEndedResolve!: () => void;
      const turnEnded = new Promise<void>((r) => { turnEndedResolve = r; });

      session.events((ev) => {
        events.push(ev);
        if (ev.type === 'usage_updated' && ev.usageKind === 'step') {
          void session.abort('stop');
        }
        if (ev.type === 'turn_ended') {
          turnEndedResolve();
        }
      });

      const promptRes = await session.prompt({ inputId: 'turn-int-1', text: 'do work' });
      assert.equal(promptRes.ok, true);
      await turnEnded;

      assert.equal(session.externalSessionId, 'agy-int-sess-42', 'sessionId must be preserved across SIGTERM');
      const endedEvents = events.filter((e) => e.type === 'turn_ended');
      assert.equal(endedEvents.length, 1, 'must emit exactly one turn_ended (no postResultExit failure frame)');
      assert.equal(endedEvents[0]!.outcome, 'cancelled');
      assert.equal(endedEvents[0]!.failure, undefined);
      assert.equal(session.status().value.lastFailure, undefined, 'graceful SIGTERM exitCode=1 must NOT record lastFailure');
      await session.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('bills three child scopes, isolating cumulative costs and root occupancy', async t => {
    const { session: fakeOar, emitRaw } = makeFakeOarSession({ id: 'ledger' });
    const spi = adaptExternalOarSession('oar-claude', OAR_CLAUDE_CAPABILITIES, fakeOar);
    const session = createHarnessSession(spi, { cwd: process.cwd() });
    t.after(() => session.dispose());
    const emit = (agentPath: string[], input: number, usd: number) => emitRaw({
      kind: 'frame', sessionId: 'ledger', agentPath, receivedAt: Date.now(),
      body: {
        type: 'thread/tokenUsage/updated',
        native: { tokenUsage: { total: { cost_usd: usd } } },
        events: [{ kind: 'usage', usage: { tokens: { input, output: 0 }, context: { tokens: input } } }],
      },
    });
    emit([], 12000, 0.08);
    for (const child of ['a', 'b', 'c']) {
      emit([child], 30000, 0.20);
      emit([child], 120000, 0.80);
    }
    const { root, withChildren } = session.usage().value;
    assert.equal(root.totalTokens, 12000);
    assert.equal(root.costCents, 8);
    assert.equal(withChildren.totalTokens, 372000);
    assert.equal(withChildren.costCents, 248);
    assert.equal(withChildren.contextTokens, 12000);
  });

  it('oar-claude extracts real-time step contextTokens from root assistant native.message.usage with dedup, <synthetic>, and subagent guards', async () => {
    const { session: fakeOar, emitRaw } = makeFakeOarSession({ id: 'claude-sess-1', withSteer: true });
    const spi = adaptExternalOarSession('oar-claude', OAR_CLAUDE_CAPABILITIES, fakeOar);
    const session = createHarnessSession(spi, { cwd: process.cwd() });
    const usageEvents: Array<Extract<HarnessEvent, { type: 'usage_updated' }>> = [];
    session.events((ev) => {
      if (ev.type === 'usage_updated' && !ev.agentPath.length) usageEvents.push(ev);
    });

    // 1. Subagent assistant frame (parent_tool_use_id set) -> MUST be ignored for root watermark
    emitRaw({
      kind: 'frame',
      sessionId: 'claude-sess-1',
      agentPath: [],
      receivedAt: 1000,
      body: {
        type: 'assistant',
        events: [],
        native: {
          type: 'assistant',
          parent_tool_use_id: 'toolu_sub_1',
          message: {
            id: 'msg_sub_1',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 999_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 },
          },
        },
      },
    });
    assert.equal(usageEvents.length, 0, 'subagent frame must not update the root watermark');
    assert.equal(session.usage().value.withChildren.inputTokens, 999_000);
    assert.equal(session.usage().value.root.inputTokens, 0);

    // 2. Synthetic assistant frame (<synthetic>) -> MUST be ignored
    emitRaw({
      kind: 'frame',
      sessionId: 'claude-sess-1',
      agentPath: [],
      receivedAt: 1001,
      body: {
        type: 'assistant',
        events: [],
        native: {
          type: 'assistant',
          message: {
            id: 'msg_syn_1',
            model: '<synthetic>',
            usage: { input_tokens: 500_000, output_tokens: 5 },
          },
        },
      },
    });
    assert.equal(usageEvents.length, 0, '<synthetic> assistant frame must be ignored');

    // 3. Root assistant frame #1 (msg_1): 1200 + 230_000 + 14_000 = 245_200 contextTokens
    emitRaw({
      kind: 'frame',
      sessionId: 'claude-sess-1',
      agentPath: [],
      receivedAt: 1002,
      body: {
        type: 'assistant',
        events: [{ kind: 'text_delta', text: 'working...' }],
        native: {
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 1200,
              cache_read_input_tokens: 230_000,
              cache_creation_input_tokens: 14_000,
              output_tokens: 40,
            },
          },
        },
      },
    });
    assert.equal(usageEvents.length, 1);
    assert.equal(usageEvents[0]!.usageKind, 'step');
    assert.equal(usageEvents[0]!.contextTokens, 245_200);
    assert.equal(usageEvents[0]!.usage.inputTokens, 1200);
    assert.equal(usageEvents[0]!.usage.cacheReadTokens, 230_000);
    assert.equal(usageEvents[0]!.usage.cacheWriteTokens, 14_000);

    // 4. Duplicate frame for same msg_1 with identical usage -> MUST be deduped (zero double-counting!)
    emitRaw({
      kind: 'frame',
      sessionId: 'claude-sess-1',
      agentPath: [],
      receivedAt: 1003,
      body: {
        type: 'assistant',
        events: [],
        native: {
          type: 'assistant',
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 1200,
              cache_read_input_tokens: 230_000,
              cache_creation_input_tokens: 14_000,
              output_tokens: 40,
            },
          },
        },
      },
    });
    assert.equal(usageEvents.length, 1, 'identical duplicate msg_1 frame must not re-emit');

    // 5. Updated msg_1 with higher output_tokens -> emits delta output ONLY (0 inputTokens so fold-state never double-counts!)
    emitRaw({
      kind: 'frame',
      sessionId: 'claude-sess-1',
      agentPath: [],
      receivedAt: 1004,
      body: {
        type: 'assistant',
        events: [],
        native: {
          type: 'assistant',
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 1200,
              cache_read_input_tokens: 230_000,
              cache_creation_input_tokens: 14_000,
              output_tokens: 95,
            },
          },
        },
      },
    });
    assert.equal(usageEvents.length, 2);
    assert.equal(usageEvents[1]!.usage.inputTokens, 0);
    assert.equal(usageEvents[1]!.usage.outputTokens, 55);
    assert.equal(usageEvents[1]!.contextTokens, 245_200);
    assert.equal(session.usage().value.root.inputTokens, 1200, 'folded inputTokens must not double-count across split msg_1 frames');
    assert.equal(session.usage().value.root.outputTokens, 95);

    // 6. Second step (msg_2) with higher context -> emits full step usage
    emitRaw({
      kind: 'frame',
      sessionId: 'claude-sess-1',
      agentPath: [],
      receivedAt: 1005,
      body: {
        type: 'assistant',
        events: [],
        native: {
          type: 'assistant',
          message: {
            id: 'msg_2',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 2500,
              cache_read_input_tokens: 298_000,
              cache_creation_input_tokens: 1000,
              output_tokens: 30,
            },
          },
        },
      },
    });
    assert.equal(usageEvents.length, 3);
    assert.equal(usageEvents[2]!.contextTokens, 301_500);

    // 7. End-of-turn authoritative OAR cumulative usage replaces step sum cleanly in fold-state
    emitRaw({
      kind: 'frame',
      sessionId: 'claude-sess-1',
      agentPath: [],
      receivedAt: 1006,
      body: {
        type: 'result',
        events: [
          {
            kind: 'usage',
            usage: {
              tokens: { input: 3700, output: 125, cacheRead: 528_000, cacheWrite: 15_000 },
              context: { tokens: 301_500, contextWindow: 200_000 },
            },
          },
        ],
        native: { type: 'result' },
      },
    });
    assert.equal(session.usage().value.root.inputTokens, 3700);
    assert.equal(session.usage().value.root.outputTokens, 125);
    assert.equal(session.usage().value.root.contextTokens, 301_500);
    await session.dispose();
  });
});

describe('OarEventMapper per-process turn_total delta & cost accounting', () => {
  it('emits per-turn turn_total deltas across warm-reused turns including lower-cost, zero-cost, and omitted-cost turns', () => {
    const mapper = createOarEventMapper({ fromOarInputId: (id) => id });
    const baseCtx = { sessionId: 'sess-warm-1', isRoot: true, agentPath: [] as const, frameHasTurnEnded: true };

    const t1 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 1_000, output: 500 } } },
      { ...baseCtx, receivedAt: 1_000, native: { type: 'result', total_cost_usd: 0.10 } },
    );
    assert.ok(t1 && t1.type === 'usage_updated');
    assert.equal(t1.usageKind, 'turn_total');
    assert.equal(t1.usage.usageKind, 'turn_total');
    assert.equal(t1.usage.inputTokensIncludesCache, true);
    assert.equal(t1.usage.inputTokens, 1_000);
    assert.equal(t1.usage.outputTokens, 500);
    assert.equal(t1.usage.costCents, 10);

    // Turn 2 has lower single-turn cost ($0.03) than Turn 1 ($0.10):
    // emits exact per-turn delta (200/100 tokens, 3c) so fold-state accumulates to 1200/600 and 13c.
    const t2 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 1_200, output: 600 } } },
      { ...baseCtx, receivedAt: 2_000, native: { type: 'result', total_cost_usd: 0.03 } },
    );
    assert.ok(t2 && t2.type === 'usage_updated');
    assert.equal(t2.usageKind, 'turn_total');
    assert.equal(t2.usage.inputTokens, 200);
    assert.equal(t2.usage.outputTokens, 100);
    assert.equal(t2.usage.costCents, 3);

    // Turn 3 has higher single-turn cost ($0.15): emits exact delta (300/150 tokens, 15c).
    const t3 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 1_500, output: 750 } } },
      { ...baseCtx, receivedAt: 3_000, native: { type: 'result', total_cost_usd: 0.15 } },
    );
    assert.ok(t3 && t3.type === 'usage_updated');
    assert.equal(t3.usage.inputTokens, 300);
    assert.equal(t3.usage.outputTokens, 150);
    assert.equal(t3.usage.costCents, 15);

    // Turn 4 reports $0.00 cost: emits exact delta (100/50 tokens, 0c).
    const t4 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 1_600, output: 800 } } },
      { ...baseCtx, receivedAt: 4_000, native: { type: 'result', total_cost_usd: 0 } },
    );
    assert.ok(t4 && t4.type === 'usage_updated');
    assert.equal(t4.usage.inputTokens, 100);
    assert.equal(t4.usage.outputTokens, 50);
    assert.equal(t4.usage.costCents, 0);

    // Turn 5 omits cost: emits delta tokens with costCents omitted (undefined).
    const t5 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 1_700, output: 850 } } },
      { ...baseCtx, receivedAt: 5_000, native: { type: 'result' } },
    );
    assert.ok(t5 && t5.type === 'usage_updated');
    assert.equal(t5.usage.inputTokens, 100);
    assert.equal(t5.usage.outputTokens, 50);
    assert.equal(t5.usage.costCents, undefined);
  });

  it('handles sub-cent precision, costCents fields, context-only updates, subagent isolation, and clear()', () => {
    const mapper = createOarEventMapper({ fromOarInputId: (id) => id });
    const rootCtx = { sessionId: 'sess-warm-2', isRoot: true, agentPath: [] as const, frameHasTurnEnded: false };

    const u1 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 100, output: 50 }, cost: { usd: 0.001 } } },
      { ...rootCtx, receivedAt: 1_000, native: {} },
    );
    assert.ok(u1 && u1.type === 'usage_updated');
    assert.equal(u1.usageKind, 'turn_total');
    assert.equal(u1.usage.inputTokens, 100);
    assert.equal(u1.usage.outputTokens, 50);
    assert.equal(u1.usage.costCents, 0.1);

    const u2 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 200, output: 100 }, cost: { totalUsd: 0.002 } } },
      { ...rootCtx, receivedAt: 2_000, native: {} },
    );
    assert.ok(u2 && u2.type === 'usage_updated');
    assert.equal(u2.usage.inputTokens, 100);
    assert.equal(u2.usage.outputTokens, 50);
    assert.equal(u2.usage.costCents, 0.2);

    // Explicit costCents field emits exact per-event delta.
    const u3 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 300, output: 150 }, costCents: 2.25 } },
      { ...rootCtx, receivedAt: 3_000, native: {} },
    );
    assert.ok(u3 && u3.type === 'usage_updated');
    assert.equal(u3.usage.inputTokens, 100);
    assert.equal(u3.usage.outputTokens, 50);
    assert.equal(u3.usage.costCents, 2.25);

    // Context-only usage without cost emits 0/0 token delta and undefined costCents so fold-state never double-counts.
    const ctxOnly = mapper.mapEvent(
      { kind: 'usage', usage: { context: { tokens: 900 } } },
      { ...rootCtx, receivedAt: 4_000, native: {} },
    );
    assert.ok(ctxOnly && ctxOnly.type === 'usage_updated');
    assert.equal(ctxOnly.usageKind, 'turn_total');
    assert.equal(ctxOnly.usage.inputTokens, 0);
    assert.equal(ctxOnly.usage.outputTokens, 0);
    assert.equal(ctxOnly.usage.contextTokens, 900);
    assert.equal(ctxOnly.usage.costCents, undefined);

    // Subagent usage must not mutate root cost state.
    const sub = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 50, output: 20 } } },
      { sessionId: 'sess-warm-2', isRoot: false, agentPath: ['sub-1'], receivedAt: 5_000, native: { total_cost_usd: 0.50 }, frameHasTurnEnded: true },
    );
    assert.ok(sub && sub.type === 'usage_updated');
    assert.equal(sub.usage.inputTokens, 50);
    assert.equal(sub.usage.outputTokens, 20);
    assert.equal(sub.usage.costCents, 50);

    const rootAfterSub = mapper.mapEvent(
      { kind: 'usage', usage: { context: { tokens: 950 } } },
      { ...rootCtx, receivedAt: 6_000, native: {} },
    );
    assert.ok(rootAfterSub && rootAfterSub.type === 'usage_updated');
    assert.equal(rootAfterSub.usage.costCents, undefined);

    // clear() resets token/cost baselines so a reset mapper starts fresh.
    mapper.clear();
    const afterClear = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 10, output: 5 } } },
      { ...rootCtx, receivedAt: 7_000, native: {} },
    );
    assert.ok(afterClear && afterClear.type === 'usage_updated');
    assert.equal(afterClear.usage.inputTokens, 10);
    assert.equal(afterClear.usage.outputTokens, 5);
    assert.equal(afterClear.usage.costCents, undefined);
  });

  it('preserves monotonic in-process totals and exact warm-turn deltas through adaptExternalOarSession + HarnessSessionKernel', async () => {
    let emitRaw: ((rec: Record<string, unknown>) => void) | null = null;
    const fakeSession: ExternalOarSession = {
      id: 'sess-oar-warm',
      async prompt() { return { request: { id: 'req-1' }, response: { body: { kind: 'accepted' } } }; },
      async queue() { return { request: { id: 'req-2' }, response: { body: { kind: 'accepted' } } }; },
      async abort() { return { request: { id: 'req-3' }, response: { body: { kind: 'accepted' } } }; },
      rawEvents(obs) {
        emitRaw = obs;
        return () => { emitRaw = null; };
      },
      async dispose() {},
    };

    const kernel = new HarnessSessionKernel(adaptExternalOarSession('oar-claude', OAR_CLAUDE_CAPABILITIES, fakeSession));
    try {
      // Turn 1: 1000/500 tokens, $0.10
      emitRaw!({
        kind: 'frame',
        sessionId: 'sess-oar-warm',
        agentPath: [],
        receivedAt: 1_000,
        body: { type: 'turn_active', events: [{ kind: 'turn_active', inputId: 't1' }] },
      });
      emitRaw!({
        kind: 'frame',
        sessionId: 'sess-oar-warm',
        agentPath: [],
        receivedAt: 1_100,
        body: {
          type: 'result',
          native: { type: 'result', total_cost_usd: 0.10 },
          events: [
            { kind: 'usage', usage: { tokens: { input: 1_000, output: 500 }, context: { tokens: 1_500 } } },
            { kind: 'turn_ended', outcome: { kind: 'completed' } },
          ],
        },
      });
      const snap1 = kernel.usage().value.root;
      assert.equal(snap1.usageKind, 'turn_total');
      assert.equal(snap1.inputTokens, 1_000);
      assert.equal(snap1.outputTokens, 500);
      assert.equal(snap1.costCents, 10);

      // Turn 2: +200/+100 tokens (in-process total 1200/600), lower single-turn cost $0.03
      emitRaw!({
        kind: 'frame',
        sessionId: 'sess-oar-warm',
        agentPath: [],
        receivedAt: 2_000,
        body: { type: 'turn_active', events: [{ kind: 'turn_active', inputId: 't2' }] },
      });
      emitRaw!({
        kind: 'frame',
        sessionId: 'sess-oar-warm',
        agentPath: [],
        receivedAt: 2_100,
        body: {
          type: 'result',
          native: { type: 'result', total_cost_usd: 0.03 },
          events: [
            { kind: 'usage', usage: { tokens: { input: 1_200, output: 600 }, context: { tokens: 1_800 } } },
            { kind: 'turn_ended', outcome: { kind: 'completed' } },
          ],
        },
      });
      const snap2 = kernel.usage().value.root;
      assert.equal(snap2.usageKind, 'turn_total');
      assert.equal(snap2.inputTokens, 1_200);
      assert.equal(snap2.outputTokens, 600);
      assert.equal(snap2.costCents, 13);
      assert.ok((snap2.costCents ?? 0) >= (snap1.costCents ?? 0), 'in-process folded costCents must remain monotonic');

      // Warm-turn differencing via subtractUsageSnapshots yields exact Turn 2 spend (200/100, 3c)
      const turn2Delta = subtractUsageSnapshots(snap2, snap1);
      assert.equal(turn2Delta.usageKind, 'turn_total');
      assert.equal(turn2Delta.inputTokens, 200);
      assert.equal(turn2Delta.outputTokens, 100);
      assert.equal(turn2Delta.costCents, 3);
    } finally {
      await kernel.dispose();
    }
  });

  it('diffs cumulative Codex thread/tokenUsage/updated cost_usd into exact deltas across steps, turns, resets, and resumed baselines', () => {
    const mapper = createOarEventMapper({ fromOarInputId: (id) => id });
    const baseCtx = {
      sessionId: 'codex-thr-1',
      isRoot: true,
      agentPath: [] as const,
      frameHasTurnEnded: false,
      frameType: 'thread/tokenUsage/updated',
    };

    // Turn 1 emits two cumulative notifications (step 1: $0.04, step 2: $0.10 -> deltas 4c + 6c = 10c)
    const s1 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 300, output: 100 } } },
      { ...baseCtx, receivedAt: 1_000, native: { tokenUsage: { total: { inputTokens: 300, outputTokens: 100 }, cost_usd: 0.04 } } },
    );
    assert.ok(s1 && s1.type === 'usage_updated');
    assert.equal(s1.usageKind, 'turn_total');
    assert.equal(s1.usage.inputTokens, 300);
    assert.equal(s1.usage.outputTokens, 100);
    assert.equal(s1.usage.costCents, 4);

    const s2 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 700, output: 300 } } },
      { ...baseCtx, receivedAt: 1_100, native: { tokenUsage: { total: { inputTokens: 700, outputTokens: 300 }, cost_usd: 0.10 } } },
    );
    assert.ok(s2 && s2.type === 'usage_updated');
    assert.equal(s2.usage.inputTokens, 400);
    assert.equal(s2.usage.outputTokens, 200);
    assert.equal(s2.usage.costCents, 6);

    // Turn 2 cumulative $0.22 -> delta 12 cents (NOT 22c, so folded total = 10 + 12 = 22c)
    const t2 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 1_500, output: 700 } } },
      { ...baseCtx, receivedAt: 2_000, native: { tokenUsage: { total: { inputTokens: 1_500, outputTokens: 700 }, cost_usd: 0.22 } } },
    );
    assert.ok(t2 && t2.type === 'usage_updated');
    assert.equal(t2.usage.inputTokens, 800);
    assert.equal(t2.usage.outputTokens, 400);
    assert.equal(t2.usage.costCents, 12);

    // Turn 3 zero-cost cumulative ($0.22 unchanged) -> delta 0c
    const t3 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 1_600, output: 700 } } },
      { ...baseCtx, receivedAt: 3_000, native: { tokenUsage: { total: { inputTokens: 1_600, outputTokens: 700 }, cost_usd: 0.22 } } },
    );
    assert.ok(t3 && t3.type === 'usage_updated');
    assert.equal(t3.usage.inputTokens, 100);
    assert.equal(t3.usage.outputTokens, 0);
    assert.equal(t3.usage.costCents, 0);

    // Turn 4 counter reset ($0.05 < $0.22) -> delta 5c (folded total 22 + 5 = 27c), then $0.09 -> delta 4c (31c)
    const t4 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 1_800, output: 800 } } },
      { ...baseCtx, receivedAt: 4_000, native: { tokenUsage: { total: { inputTokens: 1_800, outputTokens: 800 }, cost_usd: 0.05 } } },
    );
    assert.ok(t4 && t4.type === 'usage_updated');
    assert.equal(t4.usage.costCents, 5);

    const t5 = mapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 2_000, output: 900 } } },
      { ...baseCtx, receivedAt: 5_000, native: { tokenUsage: { total: { inputTokens: 2_000, outputTokens: 900 }, cost_usd: 0.09 } } },
    );
    assert.ok(t5 && t5.type === 'usage_updated');
    assert.equal(t5.usage.costCents, 4);

    // Resumed session: pre-turn re-report establishes baseline without billing prior process spend
    const resumedMapper = createOarEventMapper({ fromOarInputId: (id) => id, resumed: true });
    const preTurn = resumedMapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 0, output: 0 } } },
      { ...baseCtx, receivedAt: 6_000, native: { tokenUsage: { total: { inputTokens: 2_000, outputTokens: 1_000 }, cost_usd: 0.30 } } },
    );
    assert.ok(preTurn && preTurn.type === 'usage_updated');
    assert.equal(preTurn.usageKind, 'turn_total');
    assert.equal(preTurn.usage.costCents, undefined);

    resumedMapper.mapEvent({ kind: 'turn_active', inputId: 'in-resumed-1' }, { ...baseCtx, receivedAt: 6_100, native: {} });
    const afterResume = resumedMapper.mapEvent(
      { kind: 'usage', usage: { tokens: { input: 500, output: 200 } } },
      { ...baseCtx, receivedAt: 6_200, native: { tokenUsage: { total: { inputTokens: 2_500, outputTokens: 1_200 }, cost_usd: 0.38 } } },
    );
    assert.ok(afterResume && afterResume.type === 'usage_updated');
    assert.equal(afterResume.usageKind, 'turn_total');
    assert.equal(afterResume.usage.inputTokens, 500);
    assert.equal(afterResume.usage.outputTokens, 200);
    assert.equal(afterResume.usage.costCents, 8);
  });
});

const FAKE_CLAUDE_COLD_RESUME_SCRIPT = `
import readline from 'node:readline';

const args = process.argv.slice(2);
let sessionId = 'cold-resume-claude-sess-1';
let resumed = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--resume' && args[i + 1]) {
    sessionId = args[i + 1];
    resumed = true;
  } else if (args[i]?.startsWith('--resume=')) {
    sessionId = args[i].slice('--resume='.length);
    resumed = true;
  } else if (args[i] === '--session-id' && args[i + 1]) {
    sessionId = args[i + 1];
  } else if (args[i]?.startsWith('--session-id=')) {
    sessionId = args[i].slice('--session-id='.length);
  }
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let turnCounter = 0;

// Simulate prior process model_usage when resumed so @botiverse/oar get_usage baseline subtraction is exercised.
const priorModelUsage = resumed
  ? { 'claude-sonnet-4-6': { inputTokens: 15_000, outputTokens: 1_500, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }
  : {};
let modelIn = resumed ? 15_000 : 0;
let modelOut = resumed ? 1_500 : 0;

const extractUserText = (msg) => {
  const c = msg?.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('');
  return '';
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    const id = msg.request_id;
    const req = msg.request || {};
    if (req.subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: id,
          response: {
            models: [{ value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' }],
            account: { email: 'test@example.com' },
          },
        },
      });
      return;
    }
    if (req.subtype === 'get_settings') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: id, response: { applied: {} } } });
      return;
    }
    if (req.subtype === 'get_status') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: id,
          response: {
            session_id: sessionId,
            model: 'claude-sonnet-4-6',
            sections: [{ title: 'Session', rows: [{ label: 'Session ID', value: sessionId }] }],
          },
        },
      });
      return;
    }
    if (req.subtype === 'get_usage') {
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: id, response: { session: { model_usage: priorModelUsage } } },
      });
      return;
    }
  }
  if (msg.type === 'user') {
    turnCounter += 1;
    const text = extractUserText(msg);
    const spec = JSON.parse(text);
    const inTok = spec.inputTokens;
    const outTok = spec.outputTokens;
    const cacheRead = spec.cacheReadTokens ?? 0;
    const costUsd = spec.costUsd;
    const failed = Boolean(spec.failed);
    const uncachedIn = Math.max(0, inTok - cacheRead);
    modelIn += inTok;
    modelOut += outTok;

    send({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'msg-' + process.pid + '-' + turnCounter,
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: failed ? 'partial before error' : 'ok-' + spec.label }],
        usage: {
          input_tokens: uncachedIn,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: 0,
          output_tokens: Math.floor(outTok / 2),
        },
      },
    });
    send({
      type: 'result',
      session_id: sessionId,
      subtype: failed ? 'error_during_execution' : 'success',
      result: failed ? undefined : 'ok-' + spec.label,
      ...(failed ? { errors: ['upstream failure after partial work'] } : {}),
      is_error: failed,
      total_cost_usd: costUsd,
      usage: {
        input_tokens: uncachedIn,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: 0,
        output_tokens: outTok,
      },
      modelUsage: {
        'claude-sonnet-4-6': {
          inputTokens: modelIn,
          outputTokens: modelOut,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      },
    });
  }
});
`;

const FAKE_CODEX_COLD_RESUME_SCRIPT = `
import readline from 'node:readline';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const threadId = 'cold-resume-codex-thr-1';
let turnSeq = 0;
let cumIn = 0;
let cumOut = 0;
let cumCacheRead = 0;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = msg;
  if (!method) return;
  if (method === 'initialize') {
    send({ id, result: { userAgent: 'codex/0.172.0' } });
    return;
  }
  if (method === 'initialized') return;
  if (method === 'thread/start') {
    send({ id, result: { thread: { id: threadId } } });
    return;
  }
  if (method === 'thread/resume') {
    // Prior process accumulated 18,000 in / 2,500 out / 6,000 cacheRead.
    // Codex re-reports this total immediately after resume before turn/started.
    cumIn = 18_000;
    cumOut = 2_500;
    cumCacheRead = 6_000;
    send({ id, result: { thread: { id: params.threadId || threadId } } });
    send({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId,
        tokenUsage: {
          total: { inputTokens: cumIn, cachedInputTokens: cumCacheRead, outputTokens: cumOut, totalTokens: cumIn + cumOut },
          last: { totalTokens: 6_000 },
          modelContextWindow: 200_000,
        },
      },
    });
    return;
  }
  if (method === 'turn/start') {
    turnSeq += 1;
    const rawText = params.input?.[0]?.text || '{}';
    const spec = JSON.parse(rawText);
    const turnId = 'turn-' + process.pid + '-' + turnSeq;
    send({ id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    for (const step of spec.steps) {
      cumIn += step.input;
      cumOut += step.output;
      cumCacheRead += step.cacheRead ?? 0;
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId,
          tokenUsage: {
            total: {
              inputTokens: cumIn,
              cachedInputTokens: cumCacheRead,
              outputTokens: cumOut,
              totalTokens: cumIn + cumOut,
            },
            last: { totalTokens: step.contextTokens ?? (step.input + step.output) },
            modelContextWindow: 200_000,
          },
        },
      });
    }
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm-' + turnSeq, delta: 'ok-' + spec.label } });
    send({
      method: 'turn/completed',
      params: {
        threadId,
        turn: spec.failed
          ? { id: turnId, status: 'failed', error: { message: 'upstream failed after partial step' } }
          : { id: turnId, status: 'completed' },
      },
    });
  }
});
`;

async function runTurn(
  session: HarnessSession,
  inputId: string,
  text: string,
  isWarmReuse = false,
): Promise<{
  readonly outcome: 'completed' | 'cancelled' | 'failed';
  readonly usageEvents: Array<Extract<HarnessEvent, { type: 'usage_updated' }>>;
  readonly preTurnUsage: UsageSnapshot | null;
  readonly postTurnUsage: UsageSnapshot;
}> {
  const preTurnUsage = isWarmReuse ? { ...session.usage().value.root } : null;
  const usageEvents: Array<Extract<HarnessEvent, { type: 'usage_updated' }>> = [];
  let outcome: 'completed' | 'cancelled' | 'failed' = 'completed';
  const done = new Promise<void>((resolve) => {
    const unsub = session.events((ev) => {
      if (ev.type === 'usage_updated') usageEvents.push(ev);
      if (ev.type === 'turn_ended') {
        outcome = ev.outcome;
        unsub();
        resolve();
      }
    });
  });
  const res = await session.prompt({ inputId, text });
  assert.equal(res.ok, true);
  await done;
  return { outcome, usageEvents, preTurnUsage, postTurnUsage: { ...session.usage().value.root } };
}

describe('OAR per-process usage emits turn_total deltas so cold-resumed turns are never under-counted or zeroed', () => {
  it('OarClaudeDriver emits turn_total across cold Turn 1, warm Turn 2, and cold-resumed Turns 3/4/5 (>=, ==, and failed < prior)', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-cold-resume-claude-'));
    const fakeCli = path.join(tmpDir, 'fake-claude-cold-resume.mjs');
    await fsp.writeFile(fakeCli, FAKE_CLAUDE_COLD_RESUME_SCRIPT, 'utf8');

    const driver = new OarClaudeDriver({ bin: process.execPath, baseArgs: [fakeCli] });
    try {
      // Process 1: Cold Turn 1 + Warm Turn 2 (lower cost)
      const s1 = createHarnessSession(await driver.open({ cwd: tmpDir, model: 'claude/claude-sonnet-4-6' }), { cwd: tmpDir });
      let externalSid: string;
      try {
        const t1 = await runTurn(
          s1,
          't1',
          JSON.stringify({ label: 't1', inputTokens: 10_000, cacheReadTokens: 4_000, outputTokens: 1_000, costUsd: 0.10 }),
        );
        assert.equal(t1.outcome, 'completed');
        assert.ok(t1.usageEvents.every((ev) => ev.usageKind !== 'cumulative_session'));
        assert.equal(t1.postTurnUsage.usageKind, 'turn_total');
        const t1Delta = subtractUsageSnapshots(t1.postTurnUsage, null);
        assert.equal(t1Delta.usageKind, 'turn_total');
        assert.equal(t1Delta.inputTokens, 10_000);
        assert.equal(t1Delta.cacheReadTokens, 4_000);
        assert.equal(t1Delta.outputTokens, 1_000);
        assert.equal(t1Delta.costCents, 10);

        const t2 = await runTurn(
          s1,
          't2',
          JSON.stringify({ label: 't2', inputTokens: 5_000, cacheReadTokens: 2_000, outputTokens: 500, costUsd: 0.03 }),
          true,
        );
        assert.equal(t2.outcome, 'completed');
        assert.ok(t2.usageEvents.every((ev) => ev.usageKind !== 'cumulative_session'));
        assert.equal(t2.postTurnUsage.usageKind, 'turn_total');
        assert.equal(t2.postTurnUsage.inputTokens, 15_000);
        assert.equal(t2.postTurnUsage.outputTokens, 1_500);
        assert.equal(t2.postTurnUsage.costCents, 13);
        const t2Delta = subtractUsageSnapshots(t2.postTurnUsage, t2.preTurnUsage);
        assert.equal(t2Delta.usageKind, 'turn_total');
        assert.equal(t2Delta.inputTokens, 5_000);
        assert.equal(t2Delta.cacheReadTokens, 2_000);
        assert.equal(t2Delta.outputTokens, 500);
        assert.equal(t2Delta.costCents, 3);

        externalSid = s1.externalSessionId!;
        assert.ok(externalSid);
      } finally {
        await s1.dispose();
      }

      // Process 2 (cold resume): Turn 3 usage >= Turn 1 watermark (15k/2k/15c) must keep full 15k/2k/15c with turn_total
      const s2 = createHarnessSession(
        await driver.open({ cwd: tmpDir, sessionId: externalSid, model: 'claude/claude-sonnet-4-6' }),
        { cwd: tmpDir },
      );
      try {
        const t3 = await runTurn(
          s2,
          't3',
          JSON.stringify({ label: 't3', inputTokens: 15_000, cacheReadTokens: 7_000, outputTokens: 2_000, costUsd: 0.15 }),
        );
        assert.equal(t3.outcome, 'completed');
        assert.ok(t3.usageEvents.every((ev) => ev.usageKind !== 'cumulative_session'));
        assert.equal(t3.postTurnUsage.usageKind, 'turn_total');
        const t3Delta = subtractUsageSnapshots(t3.postTurnUsage, null);
        assert.equal(t3Delta.usageKind, 'turn_total');
        assert.equal(t3Delta.inputTokens, 15_000);
        assert.equal(t3Delta.cacheReadTokens, 7_000);
        assert.equal(t3Delta.outputTokens, 2_000);
        assert.equal(t3Delta.costCents, 15);
      } finally {
        await s2.dispose();
      }

      // Process 3 (cold resume): Turn 4 usage == Turn 1 watermark (10k/1k/10c) must NOT collapse to 0
      const s3 = createHarnessSession(
        await driver.open({ cwd: tmpDir, sessionId: externalSid, model: 'claude/claude-sonnet-4-6' }),
        { cwd: tmpDir },
      );
      try {
        const t4 = await runTurn(
          s3,
          't4',
          JSON.stringify({ label: 't4', inputTokens: 10_000, cacheReadTokens: 4_000, outputTokens: 1_000, costUsd: 0.10 }),
        );
        assert.equal(t4.outcome, 'completed');
        assert.equal(t4.postTurnUsage.usageKind, 'turn_total');
        assert.equal(t4.postTurnUsage.inputTokens, 10_000);
        assert.equal(t4.postTurnUsage.outputTokens, 1_000);
        assert.equal(t4.postTurnUsage.costCents, 10);
      } finally {
        await s3.dispose();
      }

      // Process 4 (cold resume): Failed Turn 5 with usage < prior watermark (2k/200/2c) must preserve real spend
      const s4 = createHarnessSession(
        await driver.open({ cwd: tmpDir, sessionId: externalSid, model: 'claude/claude-sonnet-4-6' }),
        { cwd: tmpDir },
      );
      try {
        const t5 = await runTurn(
          s4,
          't5',
          JSON.stringify({ label: 't5', inputTokens: 2_000, cacheReadTokens: 500, outputTokens: 200, costUsd: 0.02, failed: true }),
        );
        assert.equal(t5.outcome, 'failed');
        assert.ok(t5.usageEvents.every((ev) => ev.usageKind !== 'cumulative_session'));
        assert.equal(t5.postTurnUsage.usageKind, 'turn_total');
        assert.equal(t5.postTurnUsage.inputTokens, 2_000);
        assert.equal(t5.postTurnUsage.outputTokens, 200);
        assert.equal(t5.postTurnUsage.costCents, 2);
      } finally {
        await s4.dispose();
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('OarCodexDriver emits turn_total deltas across multi-step cold Turn 1, warm Turn 2, and cold-resumed Turns 3/4', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-cold-resume-codex-'));
    const fakeCli = path.join(tmpDir, 'fake-codex-cold-resume.mjs');
    await fsp.writeFile(fakeCli, FAKE_CODEX_COLD_RESUME_SCRIPT, 'utf8');

    const driver = new OarCodexDriver({ bin: process.execPath, baseArgs: [fakeCli] });
    try {
      // Process 1: Cold Turn 1 (2 steps -> 10k/1k) + Warm Turn 2 (2 steps -> +8k/+1.5k, total 18k/2.5k)
      const s1 = createHarnessSession(await driver.open({ cwd: tmpDir }), { cwd: tmpDir });
      let threadId: string;
      try {
        const t1 = await runTurn(
          s1,
          'c-t1',
          JSON.stringify({
            label: 't1',
            steps: [
              { input: 4_000, cacheRead: 1_000, output: 400, contextTokens: 4_400 },
              { input: 6_000, cacheRead: 2_000, output: 600, contextTokens: 6_600 },
            ],
          }),
        );
        assert.equal(t1.outcome, 'completed');
        assert.ok(t1.usageEvents.length >= 2);
        assert.ok(t1.usageEvents.every((ev) => ev.usageKind === 'turn_total'));
        assert.equal(t1.postTurnUsage.usageKind, 'turn_total');
        assert.equal(t1.postTurnUsage.inputTokens, 10_000);
        assert.equal(t1.postTurnUsage.cacheReadTokens, 3_000);
        assert.equal(t1.postTurnUsage.outputTokens, 1_000);
        assert.equal(t1.postTurnUsage.totalTokens, 11_000);
        assert.equal(t1.postTurnUsage.contextTokens, 6_600);

        const t2 = await runTurn(
          s1,
          'c-t2',
          JSON.stringify({
            label: 't2',
            steps: [
              { input: 2_000, cacheRead: 1_000, output: 200, contextTokens: 7_000 },
              { input: 6_000, cacheRead: 2_000, output: 1_300, contextTokens: 9_500 },
            ],
          }),
          true,
        );
        assert.equal(t2.outcome, 'completed');
        assert.ok(t2.usageEvents.every((ev) => ev.usageKind === 'turn_total'));
        assert.equal(t2.postTurnUsage.usageKind, 'turn_total');
        assert.equal(t2.postTurnUsage.inputTokens, 18_000);
        assert.equal(t2.postTurnUsage.cacheReadTokens, 6_000);
        assert.equal(t2.postTurnUsage.outputTokens, 2_500);

        const t2Delta = subtractUsageSnapshots(t2.postTurnUsage, t2.preTurnUsage);
        assert.equal(t2Delta.usageKind, 'turn_total');
        assert.equal(t2Delta.inputTokens, 8_000);
        assert.equal(t2Delta.cacheReadTokens, 3_000);
        assert.equal(t2Delta.outputTokens, 1_500);
        assert.equal(t2Delta.totalTokens, 9_500);

        threadId = s1.externalSessionId!;
        assert.equal(threadId, 'cold-resume-codex-thr-1');
      } finally {
        await s1.dispose();
      }

      // Process 2 (cold resume): pre-turn re-report establishes 18k/2.5k baseline; Turn 3 consumes 20k/3k (>= prior)
      const s2 = createHarnessSession(await driver.open({ cwd: tmpDir, sessionId: threadId }), { cwd: tmpDir });
      try {
        const t3 = await runTurn(
          s2,
          'c-t3',
          JSON.stringify({
            label: 't3',
            steps: [
              { input: 8_000, cacheRead: 4_000, output: 1_000, contextTokens: 12_000 },
              { input: 12_000, cacheRead: 6_000, output: 2_000, contextTokens: 15_000 },
            ],
          }),
        );
        assert.equal(t3.outcome, 'completed');
        assert.ok(t3.usageEvents.every((ev) => ev.usageKind === 'turn_total'));
        assert.equal(t3.postTurnUsage.usageKind, 'turn_total');
        assert.equal(t3.postTurnUsage.inputTokens, 20_000);
        assert.equal(t3.postTurnUsage.cacheReadTokens, 10_000);
        assert.equal(t3.postTurnUsage.outputTokens, 3_000);
        assert.equal(t3.postTurnUsage.totalTokens, 23_000);
        assert.equal(t3.postTurnUsage.contextTokens, 15_000);
      } finally {
        await s2.dispose();
      }

      // Process 3 (cold resume): failed Turn 4 with partial usage 3k/300 (< prior) keeps real consumption
      const s3 = createHarnessSession(await driver.open({ cwd: tmpDir, sessionId: threadId }), { cwd: tmpDir });
      try {
        const t4 = await runTurn(
          s3,
          'c-t4',
          JSON.stringify({
            label: 't4',
            failed: true,
            steps: [{ input: 3_000, cacheRead: 1_000, output: 300, contextTokens: 8_000 }],
          }),
        );
        assert.equal(t4.outcome, 'failed');
        assert.ok(t4.usageEvents.every((ev) => ev.usageKind === 'turn_total'));
        assert.equal(t4.postTurnUsage.usageKind, 'turn_total');
        assert.equal(t4.postTurnUsage.inputTokens, 3_000);
        assert.equal(t4.postTurnUsage.cacheReadTokens, 1_000);
        assert.equal(t4.postTurnUsage.outputTokens, 300);
      } finally {
        await s3.dispose();
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves mid-turn assistant step usage across context-only updates, buffers cost-only frames, isolates subagent deltas, and handles counter resets', async () => {
    let emitRaw: ((rec: Record<string, unknown>) => void) | null = null;
    const fakeOar: ExternalOarSession = {
      id: 'turn-delta-edge-sess',
      async prompt() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
      async queue() { return { request: { id: 'r2' }, response: { body: { kind: 'accepted' } } }; },
      async abort() { return { request: { id: 'r3' }, response: { body: { kind: 'accepted' } } }; },
      rawEvents(obs) { emitRaw = obs; return () => { emitRaw = null; }; },
      async dispose() {},
    };

    const kernel = new HarnessSessionKernel(adaptExternalOarSession('oar-claude', OAR_CLAUDE_CAPABILITIES, fakeOar));
    try {
      emitRaw!({
        kind: 'frame',
        sessionId: 'turn-delta-edge-sess',
        agentPath: [],
        receivedAt: 1_000,
        body: { type: 'turn_active', events: [{ kind: 'turn_active', inputId: 'in-1' }] },
      });
      // 1. Mid-turn root assistant step frame
      emitRaw!({
        kind: 'frame',
        sessionId: 'turn-delta-edge-sess',
        agentPath: [],
        receivedAt: 1_010,
        body: {
          type: 'assistant',
          events: [],
          native: {
            type: 'assistant',
            message: {
              id: 'msg-edge-1',
              model: 'claude-sonnet-4-6',
              usage: { input_tokens: 1_200, cache_read_input_tokens: 20_000, output_tokens: 60 },
            },
          },
        },
      });
      assert.equal(kernel.usage().value.root.inputTokens, 1_200);
      assert.equal(kernel.usage().value.root.outputTokens, 60);

      // 2. Context-only OAR usage update while assistant step is in flight MUST NOT wipe step tokens
      emitRaw!({
        kind: 'frame',
        sessionId: 'turn-delta-edge-sess',
        agentPath: [],
        receivedAt: 1_020,
        body: {
          type: 'usage',
          events: [{ kind: 'usage', usage: { context: { tokens: 25_000, contextWindow: 200_000 } } }],
        },
      });
      assert.equal(kernel.usage().value.root.inputTokens, 1_200, 'mid-turn context-only update must preserve in-flight step tokens');
      assert.equal(kernel.usage().value.root.outputTokens, 60);
      assert.equal(kernel.usage().value.root.contextTokens, 25_000);

      // 3. Cost-only OAR usage frame without tokens/context buffers cost onto the next emitted root usage frame
      emitRaw!({
        kind: 'frame',
        sessionId: 'turn-delta-edge-sess',
        agentPath: [],
        receivedAt: 1_030,
        body: {
          type: 'usage',
          native: { total_cost_usd: 0.04 },
          events: [{ kind: 'usage', usage: {} }],
        },
      });

      // 4. Authoritative turn result replaces step tokens with OAR Turn 1 totals and flushes buffered cost (4c + 6c = 10c)
      emitRaw!({
        kind: 'frame',
        sessionId: 'turn-delta-edge-sess',
        agentPath: [],
        receivedAt: 1_040,
        body: {
          type: 'result',
          native: { type: 'result', total_cost_usd: 0.06 },
          events: [
            { kind: 'usage', usage: { tokens: { input: 21_200, output: 110, cacheRead: 20_000 }, context: { tokens: 25_000 } } },
            { kind: 'turn_ended', outcome: { kind: 'completed' } },
          ],
        },
      });
      assert.equal(kernel.usage().value.root.usageKind, 'turn_total');
      assert.equal(kernel.usage().value.root.inputTokens, 21_200);
      assert.equal(kernel.usage().value.root.outputTokens, 110);
      assert.equal(kernel.usage().value.root.costCents, 10);

      // 5. Subagent multi-update running totals fold without double-counting or mutating root cost
      emitRaw!({
        kind: 'frame',
        sessionId: 'turn-delta-edge-sess',
        agentPath: ['sub-a'],
        receivedAt: 1_050,
        body: {
          type: 'usage',
          native: { total_cost_usd: 0.99 },
          events: [{ kind: 'usage', usage: { tokens: { input: 500, output: 100 } } }],
        },
      });
      emitRaw!({
        kind: 'frame',
        sessionId: 'turn-delta-edge-sess',
        agentPath: ['sub-a'],
        receivedAt: 1_060,
        body: {
          type: 'usage',
          events: [{ kind: 'usage', usage: { tokens: { input: 1_200, output: 250 } } }],
        },
      });
      assert.equal(kernel.usage().value.root.inputTokens, 21_200);
      assert.equal(kernel.usage().value.root.costCents, 10);
      assert.equal(kernel.usage().value.withChildren.inputTokens, 22_400);
      assert.equal(kernel.usage().value.withChildren.costCents, 109);
      assert.equal(kernel.usage().value.withChildren.contextTokens, 25_000);
      assert.equal(kernel.usage().value.withChildren.outputTokens, 360);
    } finally {
      await kernel.dispose();
    }

    // 6. Token counter reset carries monotonically; non-reset optional cacheRead dip clamps at 0 without double-counting
    const mapper = createOarEventMapper({ fromOarInputId: (id) => id });
    const ctx = { sessionId: 's-reset', isRoot: true, agentPath: [] as const, receivedAt: 1_000, native: {}, frameHasTurnEnded: false };
    const e1 = mapper.mapEvent({ kind: 'usage', usage: { tokens: { input: 1_000, output: 200, cacheRead: 400 } } }, ctx);
    assert.ok(e1 && e1.type === 'usage_updated');
    assert.equal(e1.usage.inputTokens, 1_000);
    assert.equal(e1.usage.cacheReadTokens, 400);

    // Non-reset cacheRead dip (400 -> 350 -> 500): dip emits 0, recovery emits 100 (total 500, not 850)
    const e2 = mapper.mapEvent({ kind: 'usage', usage: { tokens: { input: 1_200, output: 250, cacheRead: 350 } } }, ctx);
    assert.ok(e2 && e2.type === 'usage_updated');
    assert.equal(e2.usage.inputTokens, 200);
    assert.equal(e2.usage.cacheReadTokens, 0);

    const e3 = mapper.mapEvent({ kind: 'usage', usage: { tokens: { input: 1_500, output: 300, cacheRead: 500 } } }, ctx);
    assert.ok(e3 && e3.type === 'usage_updated');
    assert.equal(e3.usage.inputTokens, 300);
    assert.equal(e3.usage.cacheReadTokens, 100);

    // Full counter reset (input drops 1_500 -> 300): emits full fresh post-reset delta 300/50/120
    const e4 = mapper.mapEvent({ kind: 'usage', usage: { tokens: { input: 300, output: 50, cacheRead: 120 } } }, ctx);
    assert.ok(e4 && e4.type === 'usage_updated');
    assert.equal(e4.usageKind, 'turn_total');
    assert.equal(e4.usage.inputTokens, 300);
    assert.equal(e4.usage.outputTokens, 50);
    assert.equal(e4.usage.cacheReadTokens, 120);
    assert.equal(e4.usage.inputTokensIncludesCache, true);
  });

  it('marks OAR token totals as cache-inclusive and Claude assistant step frames as additive', () => {
    const mapper = createOarEventMapper({ fromOarInputId: (id) => id });
    const ctx = {
      sessionId: 'cache-semantics-sess',
      isRoot: true,
      agentPath: [] as const,
      receivedAt: 2_000,
      native: {
        type: 'assistant',
        message: {
          id: 'msg-step-1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 5_000, cache_read_input_tokens: 65_000, output_tokens: 300 },
        },
      },
      frameHasTurnEnded: false,
    };
    const stepEv = mapper.extractAssistantStepUsage(ctx);
    assert.ok(stepEv && stepEv.type === 'usage_updated');
    assert.equal(stepEv.usage.inputTokens, 5_000);
    assert.equal(stepEv.usage.cacheReadTokens, 65_000);
    assert.equal(stepEv.usage.totalTokens, 70_300);
    assert.equal(stepEv.usage.inputTokensIncludesCache, false);

    const turnEv = mapper.mapEvent(
      {
        kind: 'usage',
        usage: {
          tokens: { input: 70_000, output: 300, cacheRead: 65_000 },
          context: { tokens: 70_000, contextWindow: 200_000 },
        },
      },
      { ...ctx, native: {}, frameHasTurnEnded: true },
    );
    assert.ok(turnEv && turnEv.type === 'usage_updated');
    assert.equal(turnEv.usage.inputTokens, 70_000);
    assert.equal(turnEv.usage.cacheReadTokens, 65_000);
    assert.equal(turnEv.usage.totalTokens, 70_300);
    assert.equal(turnEv.usage.inputTokensIncludesCache, true);
  });

  it('preserves Codex turn/completed Retry-After details from native turn.error when standalone error notification is missing', () => {
    const mapper = createOarEventMapper({ fromOarInputId: (id) => id });
    const nowMs = 1_700_000_000_000;

    // 1. Standalone error notification absent/truncated -> OAR projects bare reason='failed' + failure='rate_limited'
    const bareEnd = mapper.mapEvent(
      {
        kind: 'turn_ended',
        outcome: { kind: 'failed', reason: 'failed', failure: 'rate_limited' },
      },
      {
        sessionId: 'codex-rl-1',
        isRoot: true,
        agentPath: [] as const,
        receivedAt: nowMs,
        frameType: 'turn/completed',
        native: {
          threadId: 'thr-1',
          turn: {
            id: 'turn-2',
            status: 'failed',
            error: {
              message: 'Retry after 60 seconds.',
              codexErrorInfo: 'rateLimitExceeded',
            },
          },
        },
        frameHasTurnEnded: true,
      },
    );
    assert.ok(bareEnd && bareEnd.type === 'turn_ended');
    assert.equal(bareEnd.outcome, 'failed');
    assert.equal(bareEnd.failure?.kind, 'rate_limited');
    assert.equal(bareEnd.failure?.retryAfterMs, 60_000);
    assert.equal(bareEnd.failure?.resetsAtMs, nowMs + 60_000);
    assert.match(bareEnd.failure?.message ?? '', /Retry after 60 seconds/i);

    // 2. When OAR already carried the exact same prose from a standalone error notification, do not duplicate it
    const withStandalone = mapper.mapEvent(
      {
        kind: 'turn_ended',
        outcome: { kind: 'failed', reason: 'failed: Rate limit exceeded: Retry after 60 seconds.', failure: 'rate_limited' },
      },
      {
        sessionId: 'codex-rl-1',
        isRoot: true,
        agentPath: [] as const,
        receivedAt: nowMs,
        frameType: 'turn/completed',
        native: {
          threadId: 'thr-1',
          turn: {
            id: 'turn-3',
            status: 'failed',
            error: {
              message: 'Rate limit exceeded',
              additionalDetails: 'Retry after 60 seconds.',
              codexErrorInfo: 'rateLimitExceeded',
            },
          },
        },
        frameHasTurnEnded: true,
      },
    );
    assert.ok(withStandalone && withStandalone.type === 'turn_ended');
    assert.equal(withStandalone.failure?.retryAfterMs, 60_000);
    assert.equal(withStandalone.failure?.message, 'failed: Rate limit exceeded: Retry after 60 seconds.');
  });
});
