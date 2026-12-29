import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createHarnessSession,
  estimateRawRecordBytes,
  type HarnessEvent,
  type RawRecord,
  type ReplayGapInfo,
} from '../../harness/src/index.ts';
import { openKernelDb } from '../../kernel/src/index.ts';
import { ApiHarnessDriver } from '../src/api-harness-driver.ts';
import type { LiveEventPublisher } from '../src/boundary-client.ts';
import { formatChannelEnvelope, snapshotWorkerTelemetry } from '../src/harness-inbox-format.ts';
import {
  BoundedRawRecordBuffer,
  estimateHistoryBytes,
  estimateModelMessageBytes,
  truncateUtf8ToMaxBytes,
} from '../src/harness-retention.ts';
import { createAgyCliExecutorDriver } from '../src/harness-turn-executors.ts';
import {
  runAgyCliTurn,
  runDelegateTurn,
  type AgyCliProcessExecutor,
  type DelegateExecutor,
} from '../src/harness-turn-runner.ts';
import {
  estimateExactCostCents,
  resolveModelProviderFromEnv,
} from '../src/index.ts';
import {
  clearLiveActorContextTelemetry,
  flushLiveActorContextTelemetry,
  markLiveActorContextTelemetrySettled,
  readLiveActorContextTelemetry,
  recordLiveActorContextTelemetry,
  resetLiveActorContextTelemetryMemoryForTests,
} from '../src/live-context-telemetry.ts';
import type { InboxRecord } from '../src/store-ro.ts';
import { createTestStore } from './helpers/kernel.ts';
import { makeStubBoundaryClient } from './helpers/records.ts';
import { makeTmpDir, withTmpDirSync } from './helpers/tmp.ts';

function makeFrame(seq: number, payload: string, nativePayload?: unknown): RawRecord {
  return {
    kind: 'frame',
    seq,
    sessionId: 'sess-buf',
    agentPath: [],
    receivedAt: 1_700_000_000_000 + seq,
    frameType: 'test/frame',
    native: nativePayload ?? { raw: payload },
    events: [{ type: 'text_delta', text: payload }],
  };
}

function waitForTurnEnded(
  session: ReturnType<typeof createHarnessSession>,
): Promise<Extract<HarnessEvent, { type: 'turn_ended' }>> {
  return new Promise((resolve) => {
    const off = session.events((ev) => {
      if (ev.type === 'turn_ended') {
        off();
        resolve(ev);
      }
    });
  });
}

function makeStubLive(): LiveEventPublisher {
  let issueId: string | null = null;
  let mainInputSeq: number | undefined;
  return {
    getIssueId: () => issueId,
    setIssueId: (id: string | null) => { issueId = id; },
    getMainInputSeq: () => mainInputSeq,
    setMainInputSeq: (seq: number | undefined) => { mainInputSeq = seq; },
    emit: () => {},
    emitDelta: () => {},
    flush: () => {},
  } as unknown as LiveEventPublisher;
}

function makeMetaRecordingBoundaryClient(
  db: ReturnType<typeof openKernelDb>,
  workerId: string,
  turnId: string,
  seq: number,
  committedAt: number,
  onAssistantMeta?: (meta: Record<string, unknown>) => void,
) {
  return makeStubBoundaryClient({
    onCommit: (req) => {
      const msgs = (req.messages as Array<{ id: string; role: string; kind: string; summary: string; tokenCount: number; meta: Record<string, unknown> }>) ?? [];
      for (const m of msgs) {
        if (m.role === 'assistant') onAssistantMeta?.(m.meta);
        db.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          )
          .run(m.id, workerId, turnId, m.role, m.kind, m.summary, m.tokenCount, committedAt, JSON.stringify(m.meta));
      }
      return { seq, committedAt };
    },
  });
}

describe('Bounded retained records & ApiHarnessDriver session history limits', () => {
  it('1. BoundedRawRecordBuffer enforces maxEntries, maxBytes (elision + FIFO), replay gap, zero-budget, and clear()', () => {
    // Entry-count cap + replay gap
    const entryBuf = new BoundedRawRecordBuffer({ maxEntries: 3, maxBytes: 1024 * 1024 });
    for (let i = 1; i <= 10; i += 1) {
      entryBuf.push(makeFrame(i, `msg-${i}`));
    }
    assert.deepEqual(entryBuf.records().map((r) => r.seq), [8, 9, 10]);
    assert.equal(entryBuf.stats().evictedEntries, 7);
    assert.equal(entryBuf.stats().evictedThroughSeq, 7);
    const gap = entryBuf.checkReplayGap(2);
    assert.deepEqual(gap, {
      requestedAfterSeq: 2,
      evictedThroughSeq: 7,
      firstRetainedSeq: 8,
      highWaterSeq: 10,
    });
    assert.equal(entryBuf.checkReplayGap(7), null);
    assert.deepEqual(entryBuf.sliceAfter(8, 10).map((r) => r.seq), [9, 10]);

    // Byte-budget cap: Phase 1 elides native payloads before Phase 2 FIFO eviction
    const byteBuf = new BoundedRawRecordBuffer({ maxEntries: 50, maxBytes: 600 });
    for (let i = 1; i <= 6; i += 1) {
      byteBuf.push(makeFrame(i, `s${i}`, { hugeNative: 'x'.repeat(250) }));
    }
    assert.ok(byteBuf.bytes <= 600, `retained bytes (${byteBuf.bytes}) must stay <= 600`);
    const retained = byteBuf.records();
    assert.ok(retained.length > 0);
    assert.ok(
      retained.some((r) => r.kind === 'frame' && r.elided === true && r.native === undefined),
      'oldest retained frames should have native payload elided under byte pressure',
    );
    const actualBytes = retained.reduce((sum, r) => sum + estimateRawRecordBytes(r), 0);
    assert.ok(actualBytes <= 600, `actual retained bytes (${actualBytes}) must stay <= 600`);

    // Oversized non-elidable event payload clears cleanly without exceeding maxBytes
    byteBuf.push(makeFrame(7, 'Y'.repeat(1_000), undefined));
    assert.equal(byteBuf.length, 0);
    assert.equal(byteBuf.bytes, 0);
    assert.equal(byteBuf.stats().evictedThroughSeq, 7);

    // clear() releases all entries and records replay gap through highWaterSeq
    byteBuf.push(makeFrame(8, 'small', { a: 1 }));
    assert.equal(byteBuf.length, 1);
    byteBuf.clear();
    assert.equal(byteBuf.length, 0);
    assert.equal(byteBuf.bytes, 0);
    assert.deepEqual(byteBuf.records(), []);
    assert.equal(byteBuf.checkReplayGap(0)?.evictedThroughSeq, 8);

    // Zero budget retains nothing
    const zeroBuf = new BoundedRawRecordBuffer({ maxEntries: 0, maxBytes: 1024 });
    zeroBuf.push(makeFrame(1, 'hi'));
    assert.equal(zeroBuf.length, 0);
    assert.equal(zeroBuf.bytes, 0);
  });

  it('2. ApiHarnessSessionSpi bounds retained records by entry count & byte budget, reports replay gap, and releases memory on dispose()', async () => {
    const provider: ModelProvider = {
      kind: 'openai',
      async generate(req: ModelRequest): Promise<ModelResponse> {
        const hasTool = req.messages.some((m) => m.role === 'tool');
        if (!hasTool) {
          for (let i = 0; i < 20; i += 1) {
            req.onEvent?.({ type: 'thinking_delta', text: `think-${i}-` + 't'.repeat(32) });
            req.onEvent?.({ type: 'text_delta', text: `chunk-${i}-` + 'c'.repeat(32) });
          }
          return {
            text: 'calling tool',
            toolCalls: [{ callId: 'call-1', tool: 'read_blob', args: { path: '/tmp/blob' } }],
            usage: { inputTokens: 100, outputTokens: 40, costCents: 1 },
            stopReason: 'tool_calls',
          };
        }
        req.onEvent?.({ type: 'text_delta', text: 'done' });
        return {
          text: 'done',
          toolCalls: [],
          usage: { inputTokens: 120, outputTokens: 10, costCents: 1 },
          stopReason: 'stop',
        };
      },
    };

    const driver = new ApiHarnessDriver({
      provider,
      maxRetainedEntries: 8,
      maxRetainedBytes: 2_048,
      tools: [{ name: 'read_blob', description: 'read big blob', parameters: {} }],
      executeTool: async () => ({ output: 'Z'.repeat(8_192), isError: false }),
    });

    const spi = await driver.open({ cwd: process.cwd(), model: 'api:openai/gpt-test', sessionId: 'spi-bound' });
    const liveRecords: RawRecord[] = [];
    spi.subscribeRaw((rec) => {
      liveRecords.push(rec);
    });
    spi.setInteractionHandler(async () => ({ kind: 'permission', decision: 'approved' }));

    const session = createHarnessSession(spi, { cwd: process.cwd() });
    const turnDone = waitForTurnEnded(session);
    const outcome = await session.prompt({ inputId: 'in-1', text: 'run heavy stream' });
    assert.equal(outcome.ok, true);
    const ended = await turnDone;
    assert.equal(ended.outcome, 'completed');

    // Live observers saw all streaming frames, while SPI retained window stayed strictly bounded.
    assert.ok(liveRecords.length > 40, `expected >40 live records, got ${liveRecords.length}`);
    const stats = spi.retainedStats();
    assert.ok(spi.records().length <= 8, `expected <=8 retained records, got ${spi.records().length}`);
    assert.ok(stats.retainedBytes <= 2_048, `expected <=2048 retained bytes, got ${stats.retainedBytes}`);
    assert.ok(stats.evictedEntries > 0, 'expected evictedEntries > 0');

    // Late subscriber with afterSeq: 0 receives accurate ReplayGapInfo
    const gaps: ReplayGapInfo[] = [];
    const replayed: RawRecord[] = [];
    const unsubLate = spi.subscribeRaw(
      (r) => replayed.push(r),
      { afterSeq: 0, onGap: (g) => gaps.push(g) },
    );
    unsubLate();
    assert.equal(gaps.length, 1);
    assert.ok(gaps[0]!.evictedThroughSeq > 0);
    assert.equal(replayed.length, spi.records().length);

    // dispose() delivers exited response to live observers, then thoroughly releases retained, observers, handler, and spi history ref
    await session.dispose();
    assert.ok(
      liveRecords.some((r) => r.kind === 'response' && r.requestId === 'dispose' && r.body.status === 'exited'),
      'live observer must receive exited response before observers are cleared',
    );
    assert.equal(spi.records().length, 0, 'dispose() must empty retained records');
    assert.equal(spi.retainedStats().retainedBytes, 0, 'dispose() must release retained bytes');
    assert.equal(spi.messages().length, 0, 'dispose() must detach SPI history reference');
    assert.equal(spi.historyStats().bytes, 0);
    assert.equal(spi.getInteractionHandler(), null, 'dispose() must release interactionHandler');

    // Post-dispose calls fail closed / are ignored
    const postPrompt = await spi.prompt({ inputId: 'in-after', text: 'ignored' });
    assert.equal(postPrompt.ok, false);
    assert.equal(postPrompt.code, 'unreachable');
    const postRecords: RawRecord[] = [];
    const unsubPost = spi.subscribeRaw((r) => postRecords.push(r), { afterSeq: 0 });
    unsubPost();
    assert.equal(postRecords.length, 0);
  });

  it('3. ApiHarnessDriver enforces maxHistoryMessages (without orphaned tool messages) and maxHistoryBytes (tool outputs & image dataUrls, UTF-8 safe)', async () => {
    // Part A: maxHistoryMessages with tool call turns never leaves an orphaned leading tool message
    let turnIdx = 0;
    const toolPairProvider: ModelProvider = {
      kind: 'openai',
      async generate(req: ModelRequest): Promise<ModelResponse> {
        assert.notEqual(
          req.messages[0]?.role,
          'tool',
          `provider must never receive orphaned leading tool message: ${JSON.stringify(req.messages.map((m) => m.role))}`,
        );
        const last = req.messages[req.messages.length - 1];
        if (last?.role === 'user') {
          turnIdx += 1;
          return {
            text: `invoke-${turnIdx}`,
            toolCalls: [{ callId: `c-${turnIdx}`, tool: 'echo', args: { n: turnIdx } }],
            usage: { inputTokens: 20, outputTokens: 10, costCents: 0 },
            stopReason: 'tool_calls',
          };
        }
        return {
          text: `final-${turnIdx}`,
          toolCalls: [],
          usage: { inputTokens: 30, outputTokens: 10, costCents: 0 },
          stopReason: 'stop',
        };
      },
    };

    const msgCapDriver = new ApiHarnessDriver({
      provider: toolPairProvider,
      maxHistoryMessages: 3,
      tools: [{ name: 'echo', description: 'echo', parameters: {} }],
      executeTool: async (call) => ({ output: `res-${call.callId}`, isError: false }),
    });
    const msgSpi = await msgCapDriver.open({ cwd: process.cwd(), model: 'api:openai/gpt-test', sessionId: 'msg-cap' });
    const msgSess = createHarnessSession(msgSpi, { cwd: process.cwd() });

    for (let i = 1; i <= 4; i += 1) {
      const done = waitForTurnEnded(msgSess);
      await msgSess.prompt({ inputId: `t-${i}`, text: `question-${i}` });
      const res = await done;
      assert.equal(res.outcome, 'completed');
      const msgs = msgSpi.messages();
      assert.ok(msgs.length <= 3, `expected <=3 history messages, got ${msgs.length}`);
      assert.notEqual(msgs[0]?.role, 'tool', 'leading history message must never be an orphaned tool message');
    }
    await msgSess.dispose();

    // Part B: maxHistoryBytes with oversized multi-tool outputs (CJK/emoji UTF-8) + huge inline image dataUrl
    const seenPayloads: ModelRequest[] = [];
    const byteCapProvider: ModelProvider = {
      kind: 'openai',
      async generate(req: ModelRequest): Promise<ModelResponse> {
        seenPayloads.push(req);
        const last = req.messages[req.messages.length - 1];
        if (last?.role === 'user') {
          return {
            text: 'calling two tools',
            toolCalls: [
              { callId: 't1', tool: 'dump_a', args: {} },
              { callId: 't2', tool: 'dump_b', args: {} },
            ],
            usage: { inputTokens: 50, outputTokens: 20, costCents: 0 },
            stopReason: 'tool_calls',
          };
        }
        return {
          text: 'all bounded',
          toolCalls: [],
          usage: { inputTokens: 60, outputTokens: 10, costCents: 0 },
          stopReason: 'stop',
        };
      },
    };

    const maxHistoryBytes = 1_600;
    const byteDriver = new ApiHarnessDriver({
      provider: byteCapProvider,
      maxHistoryBytes,
      tools: [
        { name: 'dump_a', description: 'dump a', parameters: {} },
        { name: 'dump_b', description: 'dump b', parameters: {} },
      ],
      executeTool: async (call) => ({
        output: (call.tool === 'dump_a' ? '中文输出🚀' : '工具结果✨').repeat(1_000),
        isError: false,
      }),
    });

    const byteSpi = await byteDriver.open({ cwd: process.cwd(), model: 'api:openai/gpt-test', sessionId: 'byte-cap' });
    const byteSess = createHarnessSession(byteSpi, { cwd: process.cwd() });
    const done = waitForTurnEnded(byteSess);
    await byteSess.prompt({
      inputId: 'img-heavy',
      text: 'inspect image',
      artifacts: [
        {
          id: 'img-1',
          kind: 'image',
          mimeType: 'image/png',
          uri: `data:image/png;base64,${'A'.repeat(20_000)}`,
        },
      ],
    });
    const res = await done;
    assert.equal(res.outcome, 'completed');

    // Step 2 received both paired tool outputs cleanly without exceeding maxHistoryBytes or breaking UTF-8
    const step2Msgs = seenPayloads[1]!.messages;
    assert.ok(estimateHistoryBytes(step2Msgs) <= maxHistoryBytes);
    const toolMsgs = step2Msgs.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 2, 'both paired tool outputs in the active step must fit inside budget');
    for (const tm of toolMsgs) {
      assert.ok(tm.content.includes('...[truncated]'), 'oversized tool output should carry truncation marker');
      assert.equal(tm.content.includes('\uFFFD'), false, 'UTF-8 truncation must not produce replacement chars');
    }

    // Stored history stays strictly <= maxHistoryBytes and never retains the 20KB base64 dataUrl
    const finalMsgs = byteSpi.messages();
    assert.ok(estimateHistoryBytes(finalMsgs) <= maxHistoryBytes);
    assert.ok(byteSpi.historyStats().bytes <= maxHistoryBytes);
    assert.equal(
      JSON.stringify(finalMsgs).includes('A'.repeat(1_000)),
      false,
      'inline base64 image payload must not leak past maxHistoryBytes',
    );
    await byteSess.dispose();

    // Direct UTF-8 truncation boundary verification (4-byte emoji + 3-byte CJK)
    const sample = '你好世界🚀🌟测试';
    for (let limit = 0; limit <= Buffer.byteLength(sample, 'utf8') + 2; limit += 1) {
      const sliced = truncateUtf8ToMaxBytes(sample, limit);
      assert.ok(Buffer.byteLength(sliced, 'utf8') <= limit);
      assert.equal(sliced.includes('\uFFFD'), false);
    }
  });

  it('4. Cancelled turn rolls back cleanly even after mid-turn eviction, and ApiHarnessDriver enforces maxTotalCachedHistoryBytes LRU + dispose()/clearSessions()', async () => {
    let callNum = 0;
    let resolveBlocked!: () => void;
    const blocked = new Promise<void>((r) => { resolveBlocked = r; });

    const provider: ModelProvider = {
      kind: 'openai',
      async generate(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
        callNum += 1;
        if (req.messages.some((m) => m.content.startsWith('ABORT_ME'))) {
          resolveBlocked();
          await new Promise<void>((_r, reject) => {
            const onAbort = () => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return {
          text: `reply-${callNum}-${'R'.repeat(300)}`,
          toolCalls: [],
          usage: { inputTokens: 30, outputTokens: 20, costCents: 0 },
          stopReason: 'stop',
        };
      },
    };

    // Total cache budget = 1200 bytes across all sessions; each session turn is ~800 bytes so only 1 session fits in aggregate budget.
    const driver = new ApiHarnessDriver({
      provider,
      maxCachedSessions: 10,
      maxHistoryMessages: 2,
      maxHistoryBytes: 1_200,
      maxTotalCachedHistoryBytes: 1_200,
    });

    const spi1 = await driver.open({ cwd: process.cwd(), model: 'api:openai/gpt-test', sessionId: 'sess-a' });
    const sess1 = createHarnessSession(spi1, { cwd: process.cwd() });
    const w1 = waitForTurnEnded(sess1);
    await sess1.prompt({ inputId: 'a-1', text: `hello-a-${'U'.repeat(250)}` });
    assert.equal((await w1).outcome, 'completed');
    const beforeCancelMessages = spi1.messages();
    assert.equal(beforeCancelMessages.length, 2);
    const bytesBeforeCancel = estimateHistoryBytes(beforeCancelMessages);

    // Start a second turn that pushes past maxHistoryMessages (evicting msg[0] mid-turn), then abort it -> must roll back to exact pre-turn history!
    const wAbort = waitForTurnEnded(sess1);
    await sess1.prompt({ inputId: 'a-abort', text: `ABORT_ME-${'X'.repeat(300)}` });
    await blocked;
    await sess1.abort('stop');
    assert.equal((await wAbort).outcome, 'cancelled');
    assert.deepEqual(spi1.messages(), beforeCancelMessages, 'cancelled turn must restore exact pre-turn history');
    assert.equal(driver.sessionCacheStats().totalHistoryBytes, bytesBeforeCancel);
    await sess1.dispose();

    // Open sess-b and run a turn (~700B): combined (~1400B) > maxTotalCachedHistoryBytes (1200B), so LRU sess-a must be evicted!
    const spi2 = await driver.open({ cwd: process.cwd(), model: 'api:openai/gpt-test', sessionId: 'sess-b' });
    const sess2 = createHarnessSession(spi2, { cwd: process.cwd() });
    const w2 = waitForTurnEnded(sess2);
    await sess2.prompt({ inputId: 'b-1', text: `hello-b-${'V'.repeat(250)}` });
    assert.equal((await w2).outcome, 'completed');
    const cacheStats = driver.sessionCacheStats();
    assert.ok(
      cacheStats.totalHistoryBytes <= 1_200,
      `aggregate cached history bytes (${cacheStats.totalHistoryBytes}) must stay <= 1200`,
    );
    assert.equal(cacheStats.sessions, 1, 'LRU session sess-a should be evicted to respect aggregate byte budget');
    await sess2.dispose();

    // sess-a was evicted (opens fresh), sess-b is still cached (resumes)
    const spi1Reopen = await driver.open({ cwd: process.cwd(), model: 'api:openai/gpt-test', sessionId: 'sess-a' });
    assert.equal(spi1Reopen.messages().length, 0);
    await spi1Reopen.dispose();
    const spi2Resume = await driver.open({ cwd: process.cwd(), model: 'api:openai/gpt-test', sessionId: 'sess-b' });
    assert.equal(spi2Resume.messages().length, 2);
    await spi2Resume.dispose();

    // deleteSession() and dispose()/clearSessions() release cached entries completely
    assert.equal(driver.deleteSession('sess-a'), true);
    assert.equal(driver.deleteSession('non-existent'), false);
    driver.dispose();
    assert.equal(driver.sessionCacheStats().sessions, 0);
    assert.equal(driver.sessionCacheStats().totalHistoryBytes, 0);
    const spi2AfterClear = await driver.open({ cwd: process.cwd(), model: 'api:openai/gpt-test', sessionId: 'sess-b' });
    assert.equal(spi2AfterClear.messages().length, 0);
    assert.ok(estimateModelMessageBytes({ role: 'user', content: 'ok' }) > 0);
    await spi2AfterClear.dispose();
  });

  it('5. createAgyCliExecutorDriver bounds retained records (entries & bytes), reports replay gap, and releases everything on dispose()', async () => {
    const lateEmitterHolder: { fn: (() => void) | null } = { fn: null };
    let abortedByDispose = false;

    const driver = createAgyCliExecutorDriver({
      env: {},
      timeoutMs: 10_000,
      maxRetainedEntries: 6,
      maxRetainedBytes: 1_500,
      executor: async (execOpts) => {
        execOpts.onEvent?.({ type: 'session', sessionId: 'agy-ext-1' });
        for (let i = 0; i < 25; i += 1) {
          execOpts.onRawActivity?.();
          execOpts.onEvent?.({ type: 'text_delta', text: `delta-${i}-` + 'd'.repeat(40) });
        }
        execOpts.onEvent?.({
          type: 'tool_end',
          callId: 'tool-1',
          toolName: 'bash',
          output: 'O'.repeat(4_096),
          isError: false,
        });
        execOpts.onEvent?.({ type: 'result', text: 'finished', sessionId: 'agy-ext-1' });
        lateEmitterHolder.fn = () => {
          execOpts.onRawActivity?.();
          execOpts.onEvent?.({ type: 'text_delta', text: 'late-after-dispose' });
        };
        return { exitCode: 0, signal: null, stderr: '', durationMs: 5 };
      },
    });

    const spi = await driver.open({ cwd: process.cwd() });
    const live: RawRecord[] = [];
    spi.subscribeRaw((rec) => live.push(rec));

    const turnDone = new Promise<void>((resolve) => {
      const off = spi.subscribeRaw((rec) => {
        if (rec.kind === 'response' && rec.body.status === 'exited') {
          off();
          resolve();
        }
      });
    });

    const promptRes = await spi.prompt({ inputId: 'agy-1', text: 'run' });
    assert.equal(promptRes.ok, true);
    await turnDone;

    // Live observer saw all burst frames; retained stayed strictly bounded by both maxEntries & maxBytes
    assert.ok(live.length > 50, `expected >50 live records, got ${live.length}`);
    const retained = spi.records();
    assert.ok(retained.length <= 6, `expected <=6 retained records, got ${retained.length}`);
    const retainedBytes = retained.reduce((sum, r) => sum + estimateRawRecordBytes(r), 0);
    assert.ok(retainedBytes <= 1_500, `expected <=1500 retained bytes, got ${retainedBytes}`);

    // Late subscriber sees replay gap
    const gaps: ReplayGapInfo[] = [];
    const replayRecs: RawRecord[] = [];
    const offReplay = spi.subscribeRaw(
      (r) => replayRecs.push(r),
      { afterSeq: 0, onGap: (g) => gaps.push(g) },
    );
    offReplay();
    assert.equal(gaps.length, 1);
    assert.ok(gaps[0]!.evictedThroughSeq > 0);
    assert.equal(replayRecs.length, retained.length);

    // dispose() clears retained & observers, and late async callbacks after dispose are dropped
    await spi.dispose();
    assert.equal(spi.records().length, 0, 'dispose() must empty retained records');
    const liveCountAtDispose = live.length;
    assert.ok(lateEmitterHolder.fn, 'expected executor to register late emitter');
    lateEmitterHolder.fn();
    assert.equal(spi.records().length, 0, 'post-dispose emissions must not repopulate retained');
    assert.equal(live.length, liveCountAtDispose, 'post-dispose emissions must not invoke cleared observers');

    // Post-dispose prompt fails closed & subscribeRaw is a no-op
    const afterDispose = await spi.prompt({ inputId: 'agy-2', text: 'should reject' });
    assert.equal(afterDispose.ok, false);
    assert.equal(afterDispose.code, 'unreachable');

    // Also verify dispose() aborts an in-flight turn signal and releases buffers immediately
    let resolveStarted!: () => void;
    const started = new Promise<void>((r) => { resolveStarted = r; });
    const hangingDriver = createAgyCliExecutorDriver({
      env: {},
      timeoutMs: 10_000,
      maxRetainedEntries: 4,
      executor: async (execOpts) => {
        execOpts.onRawActivity?.();
        execOpts.onEvent?.({ type: 'text_delta', text: 'working' });
        resolveStarted();
        await new Promise<void>((resolve) => {
          execOpts.signal?.addEventListener('abort', () => {
            abortedByDispose = true;
            resolve();
          }, { once: true });
        });
        return { exitCode: null, signal: 'SIGTERM', aborted: true, stderr: '' };
      },
    });
    const hangingSpi = await hangingDriver.open({ cwd: process.cwd() });
    await hangingSpi.prompt({ inputId: 'hang-1', text: 'wait' });
    await started;
    assert.ok(hangingSpi.records().length > 0);
    await hangingSpi.dispose();
    assert.equal(abortedByDispose, true, 'dispose() must abort active executor signal');
    assert.equal(hangingSpi.records().length, 0, 'dispose() must empty retained records immediately');
  });
});

describe('Live worker context telemetry for <ch:worker ctx="...">', () => {
  it('1. Turn 1 worker posts before messages_meta finalization -> Master sees live usage instead of 0/400k', async () => {
    resetLiveActorContextTelemetryMemoryForTests();
    const { dir: tmpDir, dbPath, tracesDir, db, store, cleanup } = createTestStore('leaf-i4235-turn1-');
    const fixedTs = Date.UTC(2026, 11, 19, 12, 57, 59);
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, read_only, updated_at)
           VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-3-pro', ?, 10000, 0, 0, ?),
                  ('del-sim-caafb33c', 'worker', 'del-sim-caafb33c', 'agent1', NULL, 'running', 'delegate:agy', ?, 1000, 0, 0, ?)`,
        )
        .run(tmpDir, fixedTs, tmpDir, fixedTs);
      const master = store.actors.get('agent1')!;
      const worker = store.actors.get('del-sim-caafb33c')!;

      let midTurnEnvelope = '';
      let midTurnEnvelopeBeforeAnyUsage = '';
      let committedMeta: Record<string, unknown> | null = null;

      const delegateExec: DelegateExecutor = {
        async runDelegate(_req, onEvent) {
          // Before any usage event has arrived, worker must NOT report 0/400k.
          midTurnEnvelopeBeforeAnyUsage = formatChannelEnvelope(
            {
              seq: 101,
              targetActorId: 'agent1',
              senderId: worker.id,
              kind: 'message',
              refId: 'I0101',
              createdAt: fixedTs,
              payload: { issueId: 'I0101' },
            },
            'Early progress ping',
            { actor: master, store, compactAtTokens: 400_000, env: {} },
          );

          // Step usage arrives during the worker's turn (before `ctx post --to parent --end`).
          onEvent?.({
            type: 'usage',
            usage: {
              inputTokens: 285_074,
              outputTokens: 1_200,
              contextTokens: 285_074,
              usageKind: 'step',
            },
            ts: fixedTs,
          });

          // Worker runs `ctx post --to parent --end`, waking Master BEFORE runDelegate finishes / commits messages_meta!
          midTurnEnvelope = formatChannelEnvelope(
            {
              seq: 102,
              targetActorId: 'agent1',
              senderId: worker.id,
              kind: 'message',
              refId: 'I0101',
              createdAt: fixedTs,
              payload: { issueId: 'I0101', end: true },
            },
            'Done fixing I0101',
            { actor: master, store, compactAtTokens: 400_000, env: {} },
          );

          return {
            exitCode: 0,
            text: 'Done fixing I0101',
            externalSessionId: 'ext-sess-1',
            usage: {
              inputTokens: 285_074,
              outputTokens: 1_200,
              contextTokens: 285_074,
              usageKind: 'cumulative_session',
            },
          };
        },
      };

      const peeked: InboxRecord[] = [
        {
          seq: 1,
          targetActorId: worker.id,
          senderId: 'agent1',
          kind: 'delegate',
          refId: 'I0101',
          payload: { goal: 'Fix I0101', issueId: 'I0101' },
          readUrgency: 'now',
          deliverAt: fixedTs,
          dedupKey: null,
          drainedAt: null,
          createdAt: fixedTs,
        },
      ];

      const client = makeMetaRecordingBoundaryClient(db, worker.id, 'turn-1', 1, fixedTs + 1_000, (meta) => { committedMeta = meta; });
      const forwardedEvents: string[] = [];

      const summary = await runDelegateTurn({
        actor: worker,
        peekedInbox: peeked,
        store,
        client,
        tracesDir,
        sessionId: 'sess-t1',
        turnId: 'turn-1',
        reserveCents: 100,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: makeStubLive(),
        delegateExecutor: delegateExec,
        onEvent: (event) => forwardedEvents.push(event.type),
        dbPath,
        compactAtTokens: 400_000,
        env: {},
      });

      assert.equal(summary.status, 'completed');
      assert.ok(forwardedEvents.includes('usage'), 'delegate stream usage must reach the transport progress callback');
      assert.equal(
        midTurnEnvelopeBeforeAnyUsage,
        '<ch:worker id="inbox:agent1:101" from="del-sim-caafb33c" ts="12-19 12:57Z" ctx="unknown/400k" issue="I0101">\nEarly progress ping\n</ch:worker>',
        'before any telemetry event arrives, must render unknown/400k rather than 0/400k',
      );
      assert.equal(
        midTurnEnvelope,
        '<ch:worker id="inbox:agent1:102" from="del-sim-caafb33c" ts="12-19 12:57Z" ctx="285k/400k" issue="I0101">\nDone fixing I0101\n</ch:worker>',
        'when worker posts before messages_meta finalization, Master must see live 285k/400k',
      );
      assert.ok(committedMeta, 'turn must have committed assistant messages_meta');
      // After commit, live telemetry entry for turn-1 is cleared and committed messages_meta serves the exact value.
      assert.equal(readLiveActorContextTelemetry(worker.id, dbPath), null);
      assert.deepEqual(
        snapshotWorkerTelemetry(worker.id, store, { compactAtTokens: 400_000, env: {} }),
        { ctx: '285k/400k' },
      );
    } finally {
      cleanup();
    }
  });

  it('2. Multi-turn worker: Turn 2 in-flight live usage overrides stale Turn 1 committed messages_meta, then Turn 2 commit wins', async () => {
    resetLiveActorContextTelemetryMemoryForTests();
    const { dir: tmpDir, dbPath, tracesDir, db, store, cleanup } = createTestStore('leaf-i4235-turn2-');
    const t1Ts = Date.now() - 10_000;
    const t2Ts = Date.now();
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, read_only, updated_at)
           VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-3-pro', ?, 10000, 0, 0, ?),
                  ('del-sim-multi', 'worker', 'del-sim-multi', 'agent1', NULL, 'idle', 'delegate:agy', ?, 1000, 0, 0, ?)`,
        )
        .run(tmpDir, t1Ts, tmpDir, t1Ts);
      // Seed Turn 1 committed watermark = 50k
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES ('m-t1', 'del-sim-multi', 'turn-1', 'assistant', 'delegate', 'turn 1 done', 200, 0, ?, ?)`,
        )
        .run(t1Ts, JSON.stringify({ contextTokens: 50_000, externalSessionId: 'ext-multi-1', turnId: 'turn-1' }));

      const master = store.actors.get('agent1')!;
      const worker = store.actors.get('del-sim-multi')!;

      // Before Turn 2 emits any live usage, committed Turn 1 value is returned.
      assert.deepEqual(
        snapshotWorkerTelemetry(worker.id, store, { compactAtTokens: 400_000, env: {} }),
        { ctx: '50k/400k' },
      );

      let turn2MidEnvelope = '';
      const delegateExec: DelegateExecutor = {
        async runDelegate(_req, onEvent) {
          onEvent?.({
            type: 'usage',
            usage: {
              inputTokens: 310_000,
              outputTokens: 800,
              contextTokens: 310_000,
              usageKind: 'step',
            },
            ts: t2Ts,
          });
          // Worker posts Turn 2 report BEFORE Turn 2 commits messages_meta!
          turn2MidEnvelope = formatChannelEnvelope(
            {
              seq: 9001,
              targetActorId: 'agent1',
              senderId: worker.id,
              kind: 'message',
              refId: 'I4235',
              createdAt: t2Ts,
              payload: { issueId: 'I4235', end: true },
            },
            'Turn 2 finished',
            { actor: master, store, compactAtTokens: 400_000, env: {} },
          );
          // Final wrap-up step before process exit advances context to 315k
          onEvent?.({
            type: 'usage',
            usage: {
              inputTokens: 315_000,
              outputTokens: 200,
              contextTokens: 315_000,
              usageKind: 'step',
            },
            ts: t2Ts + 100,
          });
          return {
            exitCode: 0,
            text: 'Turn 2 finished',
            externalSessionId: 'ext-multi-1',
            usage: {
              inputTokens: 315_000,
              outputTokens: 1_000,
              contextTokens: 315_000,
              usageKind: 'cumulative_session',
            },
          };
        },
      };

      const client = makeMetaRecordingBoundaryClient(db, worker.id, 'turn-2', 2, t2Ts + 500);

      const summary = await runDelegateTurn({
        actor: worker,
        peekedInbox: [
          {
            seq: 2,
            targetActorId: worker.id,
            senderId: 'agent1',
            kind: 'message',
            refId: 'I4235',
            payload: { body: 'Do round 2', issueId: 'I4235' },
            readUrgency: 'now',
            deliverAt: t2Ts,
            dedupKey: null,
            drainedAt: null,
            createdAt: t2Ts,
          },
        ],
        store,
        client,
        tracesDir,
        sessionId: 'sess-t2',
        turnId: 'turn-2',
        reserveCents: 100,
        committedSeq: 1,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: makeStubLive(),
        delegateExecutor: delegateExec,
        dbPath,
        compactAtTokens: 400_000,
        env: {},
      });

      assert.equal(summary.status, 'completed');
      assert.match(
        turn2MidEnvelope,
        /ctx="310k\/400k"/,
        `expected Turn 2 live 310k/400k (NOT stale Turn 1 50k/400k), got: ${turn2MidEnvelope}`,
      );
      // After Turn 2 commits, committed 315k/400k is returned.
      assert.deepEqual(
        snapshotWorkerTelemetry(worker.id, store, { compactAtTokens: 400_000, env: {} }),
        { ctx: '315k/400k' },
      );

      // Even if a stale live entry for the SAME already-committed turnId lingers, committed wins!
      recordLiveActorContextTelemetry({
        actorId: worker.id,
        dbPath,
        contextTokens: 299_000,
        compactBoundary: 'genesis',
        turnId: 'turn-2',
        nowMs: t2Ts + 900,
      });
      assert.deepEqual(
        snapshotWorkerTelemetry(worker.id, store, { compactAtTokens: 400_000, env: {} }),
        { ctx: '315k/400k' },
        'committed messages_meta for the same turnId must take precedence over stale live cache',
      );
      clearLiveActorContextTelemetry({ actorId: worker.id, dbPath });
    } finally {
      cleanup();
    }
  });

  it('3. Worker with zero telemetry events yet renders unknown/<cap> (never 0/<cap>) and committed messages_meta remains accurate', () => {
    resetLiveActorContextTelemetryMemoryForTests();
    const { dir: tmpDir, db, store, cleanup } = createTestStore('leaf-i4235-zero-');
    const fixedTs = Date.UTC(2026, 11, 19, 13, 0, 0);
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, read_only, updated_at)
           VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-3-pro', ?, 0, ?),
                  ('del-cold', 'worker', 'del-cold', 'agent1', NULL, 'idle', 'delegate:agy', ?, 0, ?),
                  ('del-committed', 'worker', 'del-committed', 'agent1', NULL, 'idle', 'delegate:agy', ?, 0, ?)`,
        )
        .run(tmpDir, fixedTs, tmpDir, fixedTs, tmpDir, fixedTs);
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES ('m-comm-1', 'del-committed', 't-c1', 'assistant', 'delegate', 'done', 100, 0, ?, ?)`,
        )
        .run(fixedTs, JSON.stringify({ contextTokens: 74_000 }));

      const master = store.actors.get('agent1')!;

      const coldSnap = snapshotWorkerTelemetry('del-cold', store, { compactAtTokens: 400_000, env: {} });
      assert.equal(coldSnap.ctx, 'unknown/400k');
      assert.notEqual(coldSnap.ctx, '0/400k');

      const coldEnvelope = formatChannelEnvelope(
        { seq: 10, targetActorId: 'agent1', senderId: 'del-cold', kind: 'message', refId: null, createdAt: fixedTs, payload: {} },
        'Cold ping',
        { actor: master, store, compactAtTokens: 400_000, env: {} },
      );
      assert.equal(
        coldEnvelope,
        '<ch:worker id="inbox:agent1:10" from="del-cold" ts="12-19 13:00Z" ctx="unknown/400k">\nCold ping\n</ch:worker>',
      );

      const committedSnap = snapshotWorkerTelemetry('del-committed', store, { compactAtTokens: 200_000, env: {} });
      assert.equal(committedSnap.ctx, '74k/200k');
    } finally {
      cleanup();
    }
  });

  it('4. Compact boundary invalidates pre-compact live telemetry; cross-process disk sidecar & settled uncommitted turn preserve live telemetry', async () => {
    resetLiveActorContextTelemetryMemoryForTests();
    const { dir: tmpDir, dbPath, db, store, cleanup } = createTestStore('leaf-i4235-compact-disk-');
    const now = Date.now();
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, read_only, updated_at)
           VALUES ('del-sidecar', 'worker', 'del-sidecar', 'agent1', NULL, 'running', 'delegate:agy', ?, 0, ?)`,
        )
        .run(tmpDir, now);

      // Record live usage + reported model window
      recordLiveActorContextTelemetry({
        actorId: 'del-sidecar',
        dbPath,
        contextTokens: 240_000,
        contextWindowTokens: 1_000_000,
        compactBoundary: 'genesis',
        turnId: 'turn-sidecar-1',
        nowMs: now,
      });
      await flushLiveActorContextTelemetry();

      // Simulate a separate OS process (Master) reading with empty in-memory map -> loads from disk sidecar!
      resetLiveActorContextTelemetryMemoryForTests();
      assert.deepEqual(
        snapshotWorkerTelemetry('del-sidecar', store, { compactAtTokens: 400_000, env: {} }),
        { ctx: '240k/400k' },
      );

      // Simulate worker closed/interrupted before boundary.commit -> marked settled, still readable!
      markLiveActorContextTelemetrySettled({ actorId: 'del-sidecar', dbPath, turnId: 'turn-sidecar-1' });
      await flushLiveActorContextTelemetry();
      resetLiveActorContextTelemetryMemoryForTests();
      const settledRead = readLiveActorContextTelemetry('del-sidecar', dbPath);
      assert.equal(settledRead?.settled, true);
      assert.deepEqual(
        snapshotWorkerTelemetry('del-sidecar', store, { compactAtTokens: 400_000, env: {} }),
        { ctx: '240k/400k' },
      );

      // Now a compact boundary commits into messages_meta -> pre-compact 'genesis' telemetry MUST be invalidated!
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES ('cmp-1', 'del-sidecar', 'turn-sidecar-1', 'system', 'compact', 'compacted handoff', 2000, 0, ?, '{}')`,
        )
        .run(now + 100);
      assert.deepEqual(
        snapshotWorkerTelemetry('del-sidecar', store, { compactAtTokens: 400_000, env: {} }),
        { ctx: '2k/400k' },
        'pre-compact live telemetry must never leak across a newer compact boundary',
      );

      // Post-compact live telemetry under 'cmp-1' is valid again.
      recordLiveActorContextTelemetry({
        actorId: 'del-sidecar',
        dbPath,
        contextTokens: 18_000,
        compactBoundary: 'cmp-1',
        turnId: 'turn-sidecar-2',
        nowMs: now + 200,
      });
      assert.deepEqual(
        snapshotWorkerTelemetry('del-sidecar', store, { compactAtTokens: 400_000, env: {} }),
        { ctx: '18k/400k' },
      );
      clearLiveActorContextTelemetry({ actorId: 'del-sidecar', dbPath, turnId: 'turn-sidecar-2' });
    } finally {
      cleanup();
    }
  });

  it('5. Native CLI turn (runAgyCliTurn) tracks live step usage before commit and clears on commit', async () => {
    resetLiveActorContextTelemetryMemoryForTests();
    const { dir: tmpDir, dbPath, tracesDir, db, store, cleanup } = createTestStore('leaf-i4235-native-');
    const fixedTs = Date.UTC(2026, 11, 19, 13, 15, 0);
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, read_only, updated_at)
           VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-3-pro', ?, 10000, 0, 0, ?),
                  ('worker-native', 'worker', 'worker-native', 'agent1', NULL, 'running', 'agy/gemini-3-pro', ?, 1000, 0, 0, ?)`,
        )
        .run(tmpDir, fixedTs, tmpDir, fixedTs);
      const master = store.actors.get('agent1')!;
      const worker = store.actors.get('worker-native')!;

      let midTurnCtx = '';
      const executor: AgyCliProcessExecutor = async (req) => {
        req.onEvent?.({
          type: 'usage',
          scope: 'step',
          usage: { inputTokens: 160_000, outputTokens: 500, contextTokens: 160_000, usageKind: 'step' },
          ts: fixedTs,
        });
        midTurnCtx = snapshotWorkerTelemetry(worker.id, store, { compactAtTokens: 400_000, env: {} }).ctx;
        req.onEvent?.({
          type: 'usage',
          scope: 'step',
          usage: { inputTokens: 162_000, outputTokens: 400, contextTokens: 162_000, usageKind: 'step' },
          ts: fixedTs + 40,
        });
        req.onEvent?.({
          type: 'result',
          text: 'Native worker done',
          sessionId: 'native-sid-1',
          usage: { inputTokens: 162_000, outputTokens: 900, contextTokens: 162_000, usageKind: 'cumulative_session' },
          ts: fixedTs + 50,
        });
        return { exitCode: 0, signal: null, stderr: '', durationMs: 50 };
      };

      const client = makeMetaRecordingBoundaryClient(db, worker.id, 'native-t1', 1, fixedTs + 100);

      const summary = await runAgyCliTurn({
        actor: worker,
        peekedInbox: [
          {
            seq: 1,
            targetActorId: worker.id,
            senderId: master.id,
            kind: 'goal',
            refId: 'I4235',
            payload: { goal: 'Verify native live ctx', issueId: 'I4235' },
            readUrgency: 'now',
            deliverAt: fixedTs,
            dedupKey: null,
            drainedAt: null,
            createdAt: fixedTs,
          },
        ],
        store,
        client,
        tracesDir,
        sessionId: 'sess-native-1',
        turnId: 'native-t1',
        reserveCents: 100,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: makeStubLive(),
        executor,
        dbPath,
        compactAtTokens: 400_000,
        env: {},
      });

      assert.equal(summary.status, 'completed');
      assert.equal(midTurnCtx, '160k/400k');
      assert.equal(readLiveActorContextTelemetry(worker.id, dbPath), null);
      assert.equal(
        snapshotWorkerTelemetry(worker.id, store, { compactAtTokens: 400_000, env: {} }).ctx,
        '162k/400k',
      );
    } finally {
      cleanup();
    }
  });
});

describe('Model provider env resolution & Gemini 3.8 Flash pricing', () => {
  it('resolves provider for LEAF_GEMINI_KEYS (JSON array or CSV), GOOGLE_API_KEY, GEMINI_API_KEY, provider-keys.json, and LEAF_PROVIDER', () => {
    const jsonKeysEnv: NodeJS.ProcessEnv = {
      LEAF_PROVIDER: 'gemini',
      LEAF_GEMINI_KEYS: JSON.stringify(['AI' + 'za-test-slot-1', 'AI' + 'za-test-slot-2']),
    };
    const resolvedJson = resolveModelProviderFromEnv(jsonKeysEnv);
    assert.equal(resolvedJson.providerKind, 'gemini');
    assert.ok(resolvedJson.provider);

    const googleKeyEnv: NodeJS.ProcessEnv = { GOOGLE_API_KEY: 'AI' + 'za-google-alias-key' };
    const resolvedGoogle = resolveModelProviderFromEnv(googleKeyEnv);
    assert.equal(resolvedGoogle.providerKind, 'gemini');
    assert.ok(resolvedGoogle.provider);

    const preferGeminiEnv: NodeJS.ProcessEnv = {
      LEAF_PROVIDER: 'gemini',
      OPENAI_API_KEY: 'sk-openai-secondary',
      GEMINI_API_KEY: 'AI' + 'za-gemini-primary',
    };
    assert.equal(resolveModelProviderFromEnv(preferGeminiEnv).providerKind, 'gemini');

    withTmpDirSync('leaf-provider-keys-', (tmpDir) => {
      fs.writeFileSync(
        path.join(tmpDir, 'provider-keys.json'),
        JSON.stringify({
          defaultProvider: 'gemini',
          providers: {
            gemini: {
              slots: [{ id: 'gemini-1', apiKey: 'AI' + 'za-file-slot-1' }],
            },
          },
        }),
        { mode: 0o600 },
      );
      const fileEnv: NodeJS.ProcessEnv = { LEAF_DATA_DIR: tmpDir };
      assert.equal(resolveModelProviderFromEnv(fileEnv).providerKind, 'gemini');
    });
  });

  it('prices Gemini 3.8 Flash at Standard rates in cents per million tokens', () => {
    const model = 'gemini-3.8-flash';
    assert.equal(estimateExactCostCents('gemini', model, 1_000_000, 0, { env: {} }), 75);
    assert.equal(estimateExactCostCents('gemini', model, 0, 1_000_000, { env: {} }), 375);
    assert.equal(estimateExactCostCents('gemini', model, 0, 0, { env: {}, cacheReadTokens: 1_000_000 }), 7.5);
    assert.equal(estimateExactCostCents('gemini', model, 0, 0, { env: {}, cacheWriteTokens: 1_000_000 }), 75);
  });
});
