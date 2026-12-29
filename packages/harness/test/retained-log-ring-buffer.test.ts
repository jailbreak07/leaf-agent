// Unit tests for bounded retained-log ring buffer in HarnessSessionKernel & StreamJsonSessionSpi.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { HarnessCapabilities, ProcessSpawner, SpawnedProcessHandle } from '../src/contracts/driver.ts';
import type { HarnessEvent, RawRecord, RuntimeEventBody } from '../src/contracts/records.ts';
import type { ControlOutcome, HarnessSessionSpi, ReplayGapInfo } from '../src/contracts/session.ts';
import { parseClaudeStreamLine } from '../src/drivers/cli-claude.ts';
import { parseCodexStreamLine } from '../src/drivers/cli-codex.ts';
import { StreamJsonSessionSpi } from '../src/drivers/stream-json-session.ts';
import {
  estimateRawRecordBytes,
  estimateValueBytes,
  RetainedRecordBuffer,
} from '../src/kernel/retained-record-buffer.ts';
import {
  createHarnessSession,
  DEFAULT_MAX_RETAINED_ENTRIES,
  DEFAULT_RETAINED_BYTES,
} from '../src/kernel/session-kernel.ts';

const TEST_CAPS: HarnessCapabilities = {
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

function createTestSpi() {
  const observers = new Set<(rec: RawRecord) => void>();
  let seq = 0;

  const emitRaw = (rec: RawRecord) => {
    for (const obs of [...observers]) obs(rec);
  };

  const emitFrame = (
    events: readonly RuntimeEventBody[],
    opts: {
      native?: unknown;
      frameType?: string;
      sessionId?: string;
      agentPath?: readonly string[];
      spanId?: string;
    } = {},
  ): RawRecord => {
    seq += 1;
    const rec: RawRecord = {
      kind: 'frame',
      sessionId: opts.sessionId ?? 'sess-root',
      agentPath: opts.agentPath ?? [],
      ...(opts.spanId !== undefined ? { spanId: opts.spanId } : {}),
      seq,
      receivedAt: 1_000 + seq,
      frameType: opts.frameType ?? 'test/frame',
      native: opts.native ?? null,
      events,
    };
    emitRaw(rec);
    return rec;
  };

  const emitRequest = (body: Extract<RawRecord, { kind: 'request' }>['body'], id?: string): RawRecord => {
    seq += 1;
    const rec: RawRecord = {
      kind: 'request',
      sessionId: 'sess-root',
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      id: id ?? `req-${seq}`,
      direction: 'toRuntime',
      body,
    };
    emitRaw(rec);
    return rec;
  };

  const emitResponse = (body: Extract<RawRecord, { kind: 'response' }>['body'], requestId?: string): RawRecord => {
    seq += 1;
    const rec: RawRecord = {
      kind: 'response',
      sessionId: 'sess-root',
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      requestId: requestId ?? `req-${seq}`,
      body,
    };
    emitRaw(rec);
    return rec;
  };

  const spi: HarnessSessionSpi = {
    driverId: 'fake-retention',
    rootSessionId: 'sess-root',
    externalSessionId: 'sess-root',
    capabilities: TEST_CAPS,
    async prompt(input): Promise<ControlOutcome> {
      return { ok: true, requestId: input.inputId };
    },
    async queue(input): Promise<ControlOutcome> {
      return { ok: true, requestId: input.inputId };
    },
    async abort(): Promise<ControlOutcome> {
      return { ok: true, requestId: 'abort' };
    },
    setInteractionHandler() {},
    subscribeRaw(observer) {
      observers.add(observer);
      return () => { observers.delete(observer); };
    },
    records: () => [],
    async dispose() {},
  };

  return { spi, emitFrame, emitRequest, emitResponse };
}

describe('HarnessSessionKernel bounded retained-log ring buffer', () => {
  it('retains history across oversized Claude and Codex tool inputs and results', async () => {
    const fake = createTestSpi();
    const kernel = createHarnessSession(fake.spi);
    const first = fake.emitFrame([{ type: 'text_delta', text: 'prior history' }]);
    const huge = 'x'.repeat(DEFAULT_RETAINED_BYTES + 1);
    const blocks = Array.from({ length: 800 }, () => ({ text: '🙂'.repeat(12) }));
    const lines = [
      () => parseClaudeStreamLine(JSON.stringify({
        type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', id: 'a', input: { command: huge } }] },
      })),
      () => parseClaudeStreamLine(JSON.stringify({
        type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ text: huge }] }] },
      })),
      () => parseCodexStreamLine(JSON.stringify({
        type: 'item.started', item: { id: 'b', type: 'command_execution', command: huge },
      })),
      () => parseCodexStreamLine(JSON.stringify({
        type: 'item.completed', item: { id: 'b', type: 'command_execution', aggregated_output: huge },
      })),
      () => parseCodexStreamLine(JSON.stringify({
        type: 'item.completed', item: { id: 'c', type: 'mcp_tool_call', result: blocks },
      })),
    ];
    for (const parse of lines) {
      const frame = parse();
      const event = frame.events[0];
      assert.ok(event && (event.type === 'tool_started' || event.type === 'tool_ended'));
      const raw = event.type === 'tool_started' ? event.input?.raw : event.output?.raw;
      assert.ok(raw && Buffer.byteLength(JSON.stringify(raw)) <= 16 * 1024);
      fake.emitFrame(frame.events, { native: frame.native });
      assert.equal(kernel.records()[0]?.seq, first.seq);
      assert.equal(kernel.retentionStats().evictedEntries, 0);
    }
    await kernel.dispose();
  });

  it('enforces strict entry-count cap under sustained high-volume tiny event streaming', async () => {
    const fake = createTestSpi();
    const kernel = createHarnessSession(fake.spi, {
      maxRetainedBytes: DEFAULT_RETAINED_BYTES,
      maxRetainedEntries: 64,
    });

    const total = 10_000;
    for (let i = 1; i <= total; i += 1) {
      fake.emitFrame([{ type: 'text_delta', text: 'x' }]);
      if (i % 1_000 === 0) {
        const stats = kernel.retentionStats();
        assert.ok(stats.retainedEntries <= 64, `entry cap exceeded at ${i}: ${stats.retainedEntries}`);
        assert.ok(stats.retainedBytes <= DEFAULT_RETAINED_BYTES);
        assert.equal(stats.retainedEntries + stats.evictedEntries, i);
      }
    }

    const stats = kernel.retentionStats();
    const retained = kernel.records();
    assert.equal(retained.length, 64);
    assert.equal(stats.retainedEntries, 64);
    assert.equal(stats.evictedEntries, total - 64);
    assert.equal(stats.evictedThroughSeq, total - 64);
    assert.equal(stats.earliestRetainedSeq, total - 64 + 1);
    assert.equal(stats.highWaterSeq, total);
    assert.equal(retained[0]!.seq, total - 64 + 1);
    assert.equal(retained[retained.length - 1]!.seq, total);

    // Exact byte accounting invariant (zero drift) and strict monotonicity
    let recomputedBytes = 0;
    for (let i = 0; i < retained.length; i += 1) {
      recomputedBytes += estimateRawRecordBytes(retained[i]!);
      if (i > 0) assert.equal(retained[i]!.seq, retained[i - 1]!.seq + 1);
    }
    assert.equal(stats.retainedBytes, recomputedBytes);
    assert.equal(DEFAULT_MAX_RETAINED_ENTRIES, 4_096);
    await kernel.dispose();
  });

  it('enforces strict byte cap on sustained large-events and large-native streaming with live delivery intact', async () => {
    const fake = createTestSpi();
    const maxBytes = 4_096;
    const maxEntries = 200;
    const kernel = createHarnessSession(fake.spi, {
      maxRetainedBytes: maxBytes,
      maxRetainedEntries: maxEntries,
    });

    let liveRawCount = 0;
    let liveNativePresent = 0;
    const unsubRaw = kernel.subscribeRaw((rec) => {
      liveRawCount += 1;
      if (rec.kind === 'frame' && rec.native !== null) liveNativePresent += 1;
    });

    // Phase A: large events payloads (no native) -> must evict oldest entries from head
    for (let i = 0; i < 150; i += 1) {
      fake.emitFrame([{ type: 'text_delta', text: 'E'.repeat(300) }]);
      const stats = kernel.retentionStats();
      assert.ok(stats.retainedBytes <= maxBytes, `bytes exceeded cap: ${stats.retainedBytes} > ${maxBytes}`);
      assert.ok(stats.retainedEntries <= maxEntries);
      assert.equal(stats.retainedEntries + stats.evictedEntries, i + 1);
    }

    const afterEventsStats = kernel.retentionStats();
    assert.ok(afterEventsStats.retainedEntries > 0 && afterEventsStats.retainedEntries <= 12);
    assert.ok(afterEventsStats.evictedEntries >= 138);

    // Phase B: frames with large native payloads -> live observers still get full native, retained elides then evicts
    for (let i = 0; i < 100; i += 1) {
      fake.emitFrame([{ type: 'text_delta', text: 'S'.repeat(60) }], {
        native: { rawChunk: 'N'.repeat(1_200), idx: i },
      });
      const stats = kernel.retentionStats();
      assert.ok(stats.retainedBytes <= maxBytes, `bytes exceeded cap in native phase: ${stats.retainedBytes}`);
      assert.ok(stats.retainedEntries <= maxEntries);
    }

    assert.equal(liveRawCount, 250);
    assert.equal(liveNativePresent, 100, 'active live observers must receive unelided native payloads');

    const retained = kernel.records();
    const firstRetained = retained[0]!;
    assert.equal(firstRetained.kind, 'frame');
    assert.equal(firstRetained.elided, true, 'older frames with large native should be elided before eviction');
    assert.equal(firstRetained.native, null);

    // Recompute exact byte sum to verify zero drift across elisions + evictions
    const exactBytes = retained.reduce((sum, r) => sum + estimateRawRecordBytes(r), 0);
    assert.equal(kernel.retentionStats().retainedBytes, exactBytes);

    unsubRaw();
    await kernel.dispose();
  });

  it('accurately accounts and evicts non-frame request/response records with large payloads', async () => {
    const fake = createTestSpi();
    const maxBytes = 2_048;
    const kernel = createHarnessSession(fake.spi, {
      maxRetainedBytes: maxBytes,
      maxRetainedEntries: 100,
    });

    const largeReq = fake.emitRequest({
      op: 'prompt',
      inputId: 'in-large-1',
      text: '提示词'.repeat(200), // 200 * 9 = 1,800 UTF-8 bytes (> 64 flat estimate!)
    });
    const reqBytes = estimateRawRecordBytes(largeReq);
    assert.ok(reqBytes >= 1_800, `expected UTF-8 request bytes >= 1800, got ${reqBytes}`);
    assert.equal(kernel.retentionStats().retainedEntries, 1);
    assert.equal(kernel.retentionStats().retainedBytes, reqBytes);

    // Second large response pushes over 2,048 -> must evict largeReq from head
    const largeRes = fake.emitResponse({
      status: 'accepted',
      data: {
        blob: 'R'.repeat(1_200),
        binary: new Uint8Array(400),
      },
    });
    const resBytes = estimateRawRecordBytes(largeRes);
    assert.ok(resBytes >= 1_600, `expected response bytes >= 1600, got ${resBytes}`);

    const stats = kernel.retentionStats();
    assert.ok(stats.retainedBytes <= maxBytes, `retainedBytes ${stats.retainedBytes} must be <= ${maxBytes}`);
    assert.equal(stats.retainedEntries, 1);
    assert.equal(stats.evictedEntries, 1);
    assert.equal(stats.evictedThroughSeq, 1);
    assert.equal(kernel.records()[0]!.seq, 2);
    assert.equal(kernel.records()[0]!.kind, 'response');

    // Verify bounded-cost estimator handles cycles, deep nesting, BigInt, Map/Set, Error, and large arrays safely
    const cyclic: Record<string, unknown> = { label: 'cycle', count: 1234567890123456789012345n };
    cyclic.self = cyclic;
    const cyclicBytes = estimateValueBytes(cyclic);
    assert.ok(cyclicBytes > 20 && cyclicBytes < 1_000, `unexpected cyclic estimate: ${cyclicBytes}`);

    let deep: Record<string, unknown> = { leaf: 'end' };
    for (let i = 0; i < 100; i += 1) deep = { child: deep };
    const deepBytes = estimateValueBytes(deep);
    assert.ok(deepBytes > 100, `deep nested estimate should be positive, got ${deepBytes}`);

    const bigArray = Array.from({ length: 50_000 }, () => 'a'.repeat(100));
    const startedAt = Date.now();
    const bigArrayBytes = estimateValueBytes(bigArray);
    const elapsedMs = Date.now() - startedAt;
    assert.ok(bigArrayBytes >= 4_500_000 && bigArrayBytes <= 6_000_000, `extrapolated array bytes off: ${bigArrayBytes}`);
    assert.ok(elapsedMs < 200, `bounded-cost estimator should be fast, took ${elapsedMs}ms`);

    const richBytes = estimateValueBytes({
      map: new Map([['k1', 'v'.repeat(100)], ['k2', 'w'.repeat(100)]]),
      set: new Set(['s'.repeat(50), 't'.repeat(50)]),
      err: new Error('boom'),
      re: /abc+/g,
      buf: Buffer.alloc(256),
    });
    assert.ok(richBytes >= 550, `rich JS structures estimate too small: ${richBytes}`);

    await kernel.dispose();
  });

  it('handles events() and subscribeRaw() replay cleanly for in-window vs evicted/truncated cursors', async () => {
    const fake = createTestSpi();
    const kernel = createHarnessSession(fake.spi, {
      maxRetainedBytes: DEFAULT_RETAINED_BYTES,
      maxRetainedEntries: 20,
    });

    // Emit 100 frames -> seq 1..80 evicted, seq 81..100 retained
    for (let i = 1; i <= 100; i += 1) {
      fake.emitFrame([{ type: 'text_delta', text: `msg-${i}` }]);
    }
    assert.equal(kernel.retentionStats().evictedThroughSeq, 80);
    assert.equal(kernel.retentionStats().earliestRetainedSeq, 81);

    // 1. In-window cursor (afterSeq: 90) -> no gap, replays 91..100, then streams 101..103
    const inWindowGaps: ReplayGapInfo[] = [];
    const inWindowSeqs: number[] = [];
    const unsubInWindow = kernel.events(
      (ev) => { inWindowSeqs.push(ev.seq); },
      { afterSeq: 90, onGap: (g) => inWindowGaps.push(g) },
    );
    assert.equal(inWindowGaps.length, 0, 'in-window cursor must not trigger onGap');
    assert.deepEqual(inWindowSeqs, [91, 92, 93, 94, 95, 96, 97, 98, 99, 100]);

    // 2. Exact boundary cursor (afterSeq === evictedThroughSeq === 80) -> all records > 80 are retained -> no gap
    const boundaryGaps: ReplayGapInfo[] = [];
    const boundarySeqs: number[] = [];
    const unsubBoundary = kernel.events(
      (ev) => { boundarySeqs.push(ev.seq); },
      { afterSeq: 80, onGap: (g) => boundaryGaps.push(g) },
    );
    assert.equal(boundaryGaps.length, 0, 'exact boundary afterSeq === evictedThroughSeq has zero missed records');
    assert.equal(boundarySeqs.length, 20);
    assert.equal(boundarySeqs[0], 81);
    assert.equal(boundarySeqs[19], 100);

    // 3. Evicted/truncated cursor (afterSeq: 50) -> onGap fires BEFORE replay, then replays 81..100 monotonically
    const orderLog: string[] = [];
    const evictedGaps: ReplayGapInfo[] = [];
    const evictedSeqs: number[] = [];
    const unsubEvicted = kernel.events(
      (ev) => {
        if (orderLog.length < 2) orderLog.push(`ev:${ev.seq}`);
        evictedSeqs.push(ev.seq);
      },
      {
        afterSeq: 50,
        onGap: (g) => {
          orderLog.push(`gap:${g.requestedAfterSeq}->${g.firstRetainedSeq}`);
          evictedGaps.push(g);
        },
      },
    );
    assert.deepEqual(evictedGaps, [{
      requestedAfterSeq: 50,
      evictedThroughSeq: 80,
      firstRetainedSeq: 81,
      highWaterSeq: 100,
    }]);
    assert.deepEqual(orderLog, ['gap:50->81', 'ev:81']);
    assert.equal(evictedSeqs.length, 20);
    assert.equal(evictedSeqs[0], 81);
    assert.equal(evictedSeqs[19], 100);

    // 4. Evicted cursor without onGap + throwing onGap isolation + coalesced text replay
    const silentSeqs: number[] = [];
    const unsubSilent = kernel.events((ev) => { silentSeqs.push(ev.seq); }, { afterSeq: 0 });
    assert.equal(silentSeqs.length, 20);
    assert.equal(silentSeqs[0], 81);

    const throwingGapEvents: HarnessEvent[] = [];
    const unsubThrowingGap = kernel.events(
      (ev) => { throwingGapEvents.push(ev); },
      {
        afterSeq: 10,
        coalesceTextMs: 50,
        onGap: () => { throw new Error('onGap failure must be isolated'); },
      },
    );
    // Coalesced replay flushes synchronously into 1 combined text_delta event covering 81..100
    assert.equal(throwingGapEvents.length, 1);
    assert.equal(throwingGapEvents[0]!.type, 'text_delta');
    assert.ok((throwingGapEvents[0] as Extract<HarnessEvent, { type: 'text_delta' }>).text.startsWith('msg-81msg-82'));
    assert.ok((throwingGapEvents[0] as Extract<HarnessEvent, { type: 'text_delta' }>).text.endsWith('msg-99msg-100'));

    // 5. subscribeRaw() gap reporting + edge cursors (at head, beyond head, NaN)
    const rawGaps: ReplayGapInfo[] = [];
    const rawSeqs: number[] = [];
    const unsubRawEvicted = kernel.subscribeRaw(
      (rec) => { rawSeqs.push(rec.seq); },
      { afterSeq: 0, onGap: (g) => rawGaps.push(g) },
    );
    assert.equal(rawGaps.length, 1);
    assert.equal(rawGaps[0]!.evictedThroughSeq, 80);
    assert.equal(rawSeqs.length, 20);
    assert.equal(rawSeqs[0], 81);

    const headGaps: ReplayGapInfo[] = [];
    const headSeqs: number[] = [];
    const unsubHead = kernel.events(
      (ev) => { headSeqs.push(ev.seq); },
      { afterSeq: 100, onGap: (g) => headGaps.push(g) },
    );
    assert.equal(headGaps.length, 0);
    assert.deepEqual(headSeqs, []);

    const nanSeqs: number[] = [];
    const unsubNan = kernel.events((ev) => { nanSeqs.push(ev.seq); }, { afterSeq: Number.NaN });
    assert.deepEqual(nanSeqs, []);

    // 6. Emit live frames 101..103 -> all subscribers transition cleanly with zero duplicates and monotonic seq
    fake.emitFrame([{ type: 'text_delta', text: 'live-101' }]);
    fake.emitFrame([{ type: 'text_delta', text: 'live-102' }]);
    fake.emitFrame([{ type: 'text_delta', text: 'live-103' }]);

    assert.deepEqual(inWindowSeqs.slice(-4), [100, 101, 102, 103]);
    assert.deepEqual(evictedSeqs.slice(-4), [100, 101, 102, 103]);
    assert.deepEqual(rawSeqs.slice(-4), [100, 101, 102, 103]);
    assert.deepEqual(headSeqs, [101, 102, 103]);
    assert.deepEqual(nanSeqs, [101, 102, 103]);

    unsubInWindow();
    unsubBoundary();
    unsubEvicted();
    unsubSilent();
    unsubThrowingGap();
    unsubRawEvicted();
    unsubHead();
    unsubNan();
    await kernel.dispose();
  });

  it('handles single oversized entries and zero caps safely without infinite loops or breaking live consumers', async () => {
    const fake = createTestSpi();
    const maxBytes = 512;
    const kernel = createHarnessSession(fake.spi, {
      maxRetainedBytes: maxBytes,
      maxRetainedEntries: 50,
    });

    const liveEvents: HarnessEvent[] = [];
    const liveRaw: RawRecord[] = [];
    const unsubEv = kernel.events((ev) => liveEvents.push(ev));
    const unsubRaw = kernel.subscribeRaw((rec) => liveRaw.push(rec));

    // Seed 2 normal frames (seq 1, 2)
    fake.emitFrame([{ type: 'text_delta', text: 'normal-1' }]);
    fake.emitFrame([{ type: 'text_delta', text: 'normal-2' }]);
    assert.equal(kernel.retentionStats().retainedEntries, 2);

    // Case 1: Single frame with oversized native ONLY (baseBytes <= 512, nativeBytes > 512)
    fake.emitFrame([{ type: 'text_delta', text: 'tiny-ev' }], {
      native: { hugeNative: 'Z'.repeat(4_000) },
    });
    assert.ok(kernel.retentionStats().retainedBytes <= maxBytes);
    assert.equal(kernel.retentionStats().retainedEntries, 3);
    const seq3Retained = kernel.records().find((r) => r.seq === 3);
    assert.ok(seq3Retained && seq3Retained.kind === 'frame');
    assert.equal(seq3Retained.elided, true);
    assert.equal(seq3Retained.native, null);
    assert.equal(
      (liveRaw[2] as Extract<RawRecord, { kind: 'frame' }>).native !== null,
      true,
      'live observer must still receive unelided native payload',
    );

    // Case 2: Single frame whose non-elidable events payload alone exceeds maxRetainedBytes (seq 4)
    fake.emitFrame([
      { type: 'config_updated', model: 'm-oversized', effort: 'high', agentInitiated: false },
      { type: 'text_delta', text: 'O'.repeat(5_000) },
    ]);
    const afterOversizedFrame = kernel.retentionStats();
    assert.equal(afterOversizedFrame.retainedEntries, 0, 'oversized base entry must not violate byte cap');
    assert.equal(afterOversizedFrame.retainedBytes, 0);
    assert.equal(afterOversizedFrame.evictedThroughSeq, 4);
    assert.equal(afterOversizedFrame.evictedEntries, 4);
    assert.equal(kernel.model().value, 'm-oversized', 'folded state must still apply oversized frame');
    assert.equal(liveEvents.some((e) => e.seq === 4 && e.type === 'text_delta' && e.text.length === 5_000), true);

    // Subscribing right after oversized eviction reports gap with firstRetainedSeq: null
    const emptyWindowGaps: ReplayGapInfo[] = [];
    const unsubAfterOversized = kernel.events(() => {}, {
      afterSeq: 1,
      onGap: (g) => emptyWindowGaps.push(g),
    });
    assert.deepEqual(emptyWindowGaps, [{
      requestedAfterSeq: 1,
      evictedThroughSeq: 4,
      firstRetainedSeq: null,
      highWaterSeq: 4,
    }]);
    unsubAfterOversized();

    // Case 3: Subsequent normal frames recover cleanly into a contiguous suffix [5, 6]
    fake.emitFrame([{ type: 'text_delta', text: 'after-5' }]);
    fake.emitFrame([{ type: 'text_delta', text: 'after-6' }]);
    assert.deepEqual(kernel.records().map((r) => r.seq), [5, 6]);
    assert.ok(kernel.retentionStats().retainedBytes <= maxBytes);

    // Case 4: Oversized non-frame RequestRecord (seq 7)
    fake.emitRequest({ op: 'prompt', inputId: 'giant-req', text: 'Q'.repeat(4_000) });
    assert.equal(kernel.retentionStats().retainedEntries, 0);
    assert.equal(kernel.retentionStats().retainedBytes, 0);
    assert.equal(kernel.retentionStats().evictedThroughSeq, 7);
    assert.equal(liveRaw[liveRaw.length - 1]!.seq, 7);

    unsubEv();
    unsubRaw();
    await kernel.dispose();

    // Case 5: Zero caps (maxRetainedBytes: 0 and maxRetainedEntries: 0)
    const zeroBuf = new RetainedRecordBuffer({ maxBytes: 0, maxEntries: 10 });
    zeroBuf.push({
      kind: 'frame',
      sessionId: 's',
      agentPath: [],
      seq: 1,
      receivedAt: 1,
      frameType: 't',
      native: null,
      events: [{ type: 'text_delta', text: 'hi' }],
    });
    assert.equal(zeroBuf.length, 0);
    assert.equal(zeroBuf.bytes, 0);
    assert.equal(zeroBuf.stats().evictedEntries, 1);
    assert.deepEqual(zeroBuf.checkReplayGap(0), {
      requestedAfterSeq: 0,
      evictedThroughSeq: 1,
      firstRetainedSeq: null,
      highWaterSeq: 1,
    });
  });

  it('enforces maxRetainedBytes & maxRetainedEntries on StreamJsonSessionSpi', async () => {
    const spawner: ProcessSpawner = {
      kind: 'local',
      async spawn(): Promise<SpawnedProcessHandle> {
        const child = new EventEmitter() as unknown as SpawnedProcessHandle['child'] & EventEmitter;
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        Object.assign(child, { stdin, stdout, stderr, pid: 55555, exitCode: null, signalCode: null });
        const exit = (code: number | null, signal: NodeJS.Signals | null = null) => {
          (child as { exitCode: number | null }).exitCode = code;
          (child as { signalCode: NodeJS.Signals | null }).signalCode = signal;
          stdout.end();
          stderr.end();
          child.emit('exit', code, signal);
          child.emit('close', code, signal);
        };
        setImmediate(() => {
          for (let i = 0; i < 40; i += 1) {
            stdout.write(`${JSON.stringify({ idx: i, text: `chunk-${i}` })}\n`);
          }
          exit(0, null);
        });
        return {
          effectiveCwd: process.cwd(),
          pid: 55555,
          child,
          async killTree() { exit(null, 'SIGTERM'); },
          async cleanup() {},
        };
      },
    };

    const spi = new StreamJsonSessionSpi({
      driverId: 'test-stream-ring',
      capabilities: TEST_CAPS,
      spawner,
      buildTurnSpawn: () => ({ bin: 'fake', args: [], cwd: process.cwd(), env: {} }),
      createLineAdapter: () => ({
        parseLine(line: string) {
          const parsed = JSON.parse(line) as { idx: number; text: string };
          return {
            frameType: 'test/chunk',
            native: parsed,
            events: [{ type: 'text_delta', text: parsed.text }],
          };
        },
      }),
    });
    const kernel = createHarnessSession(spi, { maxRetainedBytes: 8_192, maxRetainedEntries: 12 });

    const turnDone = new Promise<void>((resolve) => {
      const unsub = kernel.events((ev) => {
        if (ev.type === 'turn_ended') {
          unsub();
          resolve();
        }
      });
    });

    await kernel.prompt({ inputId: 'stream-1', text: 'go' });
    await turnDone;

    const stats = kernel.retentionStats();
    assert.ok(stats.retainedEntries > 0 && stats.retainedEntries <= 12, `expected <= 12 entries, got ${stats.retainedEntries}`);
    assert.ok(stats.retainedBytes <= 8_192, `expected <= 8192 bytes, got ${stats.retainedBytes}`);
    assert.ok(stats.evictedEntries >= 28, `expected >= 28 evicted entries, got ${stats.evictedEntries}`);

    // The attached SPI follows the kernel window even if the driver default is larger.
    const replay: RawRecord[] = [];
    const stop = spi.subscribeRaw(r => replay.push(r), { afterSeq: 0 });
    stop();
    assert.deepEqual(spi.records(), kernel.records());
    assert.deepEqual(replay, kernel.records());

    const gaps: ReplayGapInfo[] = [];
    const replayedSeqs: number[] = [];
    const unsub = kernel.events(
      (ev) => { replayedSeqs.push(ev.seq); },
      { afterSeq: 0, onGap: (g) => gaps.push(g) },
    );
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0]!.evictedThroughSeq, stats.evictedThroughSeq);
    assert.equal(gaps[0]!.firstRetainedSeq, stats.earliestRetainedSeq);
    assert.ok(replayedSeqs.length > 0);
    for (let i = 1; i < replayedSeqs.length; i += 1) {
      assert.ok(replayedSeqs[i]! >= replayedSeqs[i - 1]!, 'replayed seq must be non-decreasing');
    }
    unsub();
    await kernel.dispose();
  });

  it('P1-1: realistic ~2.2 MiB NormalizedToolOutput does not compound across siblings or wipe 8 MiB buffer', async () => {
    const fake = createTestSpi();
    const kernel = createHarnessSession(fake.spi, {
      maxRetainedBytes: DEFAULT_RETAINED_BYTES, // 8 MiB
      maxRetainedEntries: 1_000,
    });

    // Seed prior records that must NOT be falsely wiped
    fake.emitFrame([{ type: 'config_updated', model: 'm-keep', effort: 'high', agentInitiated: false }]);
    fake.emitFrame([{ type: 'turn_started', inputId: 'in-tool' }]);

    // Realistic NormalizedToolOutput: `raw` is the FIRST property (~2.18 MiB array),
    // followed by 5 tiny sibling fields (`stdout`, `stderr`, `exitCode`, `isError`, `summary`).
    const rawItems = Array.from({ length: 2_000 }, (_, i) => ({
      index: i,
      path: `src/module-${i}.ts`,
      content: 'x'.repeat(1_050),
    }));
    const toolRecord = fake.emitFrame([
      {
        type: 'tool_ended',
        callId: 'call-big-1',
        toolName: 'search_repo',
        output: {
          raw: rawItems,
          stdout: 'matched 2000 files',
          stderr: '',
          exitCode: 0,
          isError: false,
          summary: 'ok',
        },
      },
    ]);

    const estBytes = estimateRawRecordBytes(toolRecord);
    const actualJsonBytes = Buffer.byteLength(JSON.stringify(toolRecord), 'utf8');
    assert.ok(actualJsonBytes > 2_000_000 && actualJsonBytes < 2_600_000, `sanity check actual=${actualJsonBytes}`);
    assert.ok(
      estBytes >= 1_800_000 && estBytes <= 3_000_000,
      `expected NormalizedToolOutput estimate close to actual (~2.2 MiB), got ${estBytes} (actual=${actualJsonBytes})`,
    );

    // Must NOT falsely exceed 8 MiB or wipe the prior retained records
    const stats = kernel.retentionStats();
    assert.equal(stats.retainedEntries, 3, 'all 3 records must remain retained in 8 MiB window');
    assert.equal(stats.evictedEntries, 0, 'must NOT trigger false buffer wipe');
    assert.ok(stats.retainedBytes < 3_100_000);

    // Deeply nested multi-level heterogeneous objects where leaf exhausts budget must NOT compound 5*5*5
    const deepNested = {
      level1: {
        level2: {
          hugeLeaf: Array.from({ length: 2_000 }, () => ({ a: 1, b: 2, c: 3, d: 'z'.repeat(200) })),
          s1: 'tiny',
          s2: 42,
          s3: true,
          s4: null,
        },
        s5: 'small',
        s6: 1,
        s7: false,
        s8: 'ok',
      },
      s9: 'a',
      s10: 'b',
      s11: 'c',
      s12: 'd',
    };
    const nestedEst = estimateValueBytes(deepNested);
    const nestedJson = Buffer.byteLength(JSON.stringify(deepNested), 'utf8');
    assert.ok(
      nestedEst >= nestedJson * 0.5 && nestedEst <= nestedJson * 2.0,
      `deeply nested estimate ${nestedEst} must not compound vs actual ${nestedJson}`,
    );

    // Heterogeneous array with 1 giant outlier + 999 tiny items must not inflate 15x
    const outlierArray = [{ giant: 'G'.repeat(2_000_000) }, ...Array.from({ length: 999 }, () => 'ok')];
    const outlierEst = estimateValueBytes(outlierArray);
    assert.ok(
      outlierEst >= 2_000_000 && outlierEst <= 2_200_000,
      `outlier array estimate should stay near 2 MiB, got ${outlierEst}`,
    );

    await kernel.dispose();
  });

  it('P1-2: preserves strict monotonic order and stops immediately on seal/unsubscribe during re-entrant onGap/replay', async () => {
    // (a) Synchronous re-entrant emit during onGap & replay preserves atomic gap+replay and monotonic seq
    const fake1 = createTestSpi();
    const kernel1 = createHarnessSession(fake1.spi, {
      maxRetainedBytes: DEFAULT_RETAINED_BYTES,
      maxRetainedEntries: 5,
    });
    for (let i = 1; i <= 10; i += 1) {
      fake1.emitFrame([{ type: 'text_delta', text: `r${i}` }]);
    }
    // Retained is now [6, 7, 8, 9, 10], evictedThroughSeq === 5

    const rawSeen: number[] = [];
    const rawGaps: ReplayGapInfo[] = [];
    const unsubRaw = kernel1.subscribeRaw(
      (rec) => {
        rawSeen.push(rec.seq);
        if (rec.seq === 8) {
          // Re-entrant emit during replay must be buffered until after replay completes
          fake1.emitFrame([{ type: 'text_delta', text: 'live-during-replay' }]);
        }
      },
      {
        afterSeq: 0,
        onGap: (gap) => {
          rawGaps.push(gap);
          // Re-entrant emits during onGap evict seq 6..7 from the live buffer,
          // yet atomic gap+replay snapshot must still deliver 6..10 before 11..13!
          fake1.emitFrame([{ type: 'text_delta', text: 'live-during-gap-1' }]);
          fake1.emitFrame([{ type: 'text_delta', text: 'live-during-gap-2' }]);
        },
      },
    );
    assert.deepEqual(rawGaps, [{
      requestedAfterSeq: 0,
      evictedThroughSeq: 5,
      firstRetainedSeq: 6,
      highWaterSeq: 10,
    }]);
    assert.deepEqual(rawSeen, [6, 7, 8, 9, 10, 11, 12, 13], 'must deliver replay 6..10 then buffered live 11..13 strictly in order');
    fake1.emitFrame([{ type: 'text_delta', text: 'live-after' }]);
    assert.deepEqual(rawSeen, [6, 7, 8, 9, 10, 11, 12, 13, 14]);
    unsubRaw();

    // (b) Re-entrant emit during events() with coalesceTextMs > 0 preserves coalesced text order
    const coalescedTexts: string[] = [];
    const unsubCoalesced = kernel1.events(
      (ev) => {
        if (ev.type === 'text_delta') coalescedTexts.push(ev.text);
      },
      {
        afterSeq: 0,
        coalesceTextMs: 50,
        onGap: () => {
          fake1.emitFrame([{ type: 'text_delta', text: '|LIVE-A' }]);
          fake1.emitFrame([{ type: 'text_delta', text: '|LIVE-B' }]);
        },
      },
    );
    // Replay of [10..14] flushed synchronously first; live A+B buffered & coalesced after replay
    assert.equal(coalescedTexts.length, 1);
    assert.equal(coalescedTexts[0], 'r10live-during-gap-1live-during-gap-2live-during-replaylive-after');
    unsubCoalesced(); // flushes coalesced live text
    assert.deepEqual(coalescedTexts, [
      'r10live-during-gap-1live-during-gap-2live-during-replaylive-after',
      '|LIVE-A|LIVE-B',
    ]);
    await kernel1.dispose();

    // (c) Synchronous seal() during onGap immediately aborts replay (zero replayed records delivered)
    const fake2 = createTestSpi();
    const kernel2 = createHarnessSession(fake2.spi, {
      maxRetainedBytes: DEFAULT_RETAINED_BYTES,
      maxRetainedEntries: 3,
    });
    for (let i = 1; i <= 6; i += 1) {
      fake2.emitFrame([{ type: 'text_delta', text: `s${i}` }]);
    }
    const afterSealRaw: number[] = [];
    const afterSealEvents: number[] = [];
    let sealPromise: Promise<unknown> | null = null;
    kernel2.events(
      (ev) => { afterSealEvents.push(ev.seq); },
      {
        afterSeq: 0,
        coalesceTextMs: 50,
        onGap: () => { sealPromise = kernel2.seal(); },
      },
    );
    assert.deepEqual(afterSealEvents, [], 'seal() during onGap must prevent any replayed events from being delivered');
    await sealPromise;

    // (d) Synchronous seal() mid-replay stops remaining replay items & pending coalesced flush
    const fake3 = createTestSpi();
    const kernel3 = createHarnessSession(fake3.spi, {
      maxRetainedBytes: DEFAULT_RETAINED_BYTES,
      maxRetainedEntries: 10,
    });
    for (let i = 1; i <= 5; i += 1) {
      fake3.emitFrame([{ type: 'text_delta', text: `k${i}` }]);
    }
    let seal3: Promise<unknown> | null = null;
    kernel3.subscribeRaw(
      (rec) => {
        afterSealRaw.push(rec.seq);
        if (rec.seq === 2) seal3 = kernel3.seal();
      },
      { afterSeq: 0 },
    );
    assert.deepEqual(afterSealRaw, [1, 2], 'seal() on seq 2 must stop replay before seq 3..5');
    await seal3;
  });

  it('P2-1 & P2-2: estimator never throws on hostile objects/malformed Errors, counts Error.cause/own keys, and avoids sparse array blowup', async () => {
    const fake = createTestSpi();
    const kernel = createHarnessSession(fake.spi, {
      maxRetainedBytes: 64 * 1024,
      maxRetainedEntries: 50,
    });

    // Hostile throwing getter on plain object + array + malformed Error (non-string name/message + throwing stack)
    const hostileObj: Record<string, unknown> = { ok: 'hello' };
    Object.defineProperty(hostileObj, 'boom', {
      enumerable: true,
      get() { throw new Error('getter explosion'); },
    });

    const hostileArr: unknown[] = ['a', 'b'];
    Object.defineProperty(hostileArr, 1, {
      enumerable: true,
      get() { throw new Error('array getter explosion'); },
    });

    const malformedErr = new Error('orig');
    Object.defineProperty(malformedErr, 'name', { get() { return 12345 as unknown as string; } });
    Object.defineProperty(malformedErr, 'message', { get() { return null as unknown as string; } });
    Object.defineProperty(malformedErr, 'stack', { get() { throw new Error('stack getter explosion'); } });

    const throwingProxy = new Proxy({}, {
      ownKeys() { throw new Error('ownKeys explosion'); },
    });

    const liveSeen: HarnessEvent[] = [];
    const unsub = kernel.events((ev) => liveSeen.push(ev));

    // Must NOT throw out of ingestRawRecord / retained.push, and must still update checkpoints + notify observers
    fake.emitFrame(
      [{ type: 'config_updated', model: 'm-safe', effort: 'medium', agentInitiated: false }],
      { native: { hostileObj, hostileArr, malformedErr, throwingProxy } },
    );
    assert.equal(kernel.model().value, 'm-safe');
    assert.equal(liveSeen.length, 1);
    assert.equal(kernel.retentionStats().retainedEntries, 1);

    // Error.cause + own enumerable properties + circular cause
    const rootCause = new Error('root failure detail '.repeat(100));
    const outerErr = new Error('outer', { cause: rootCause }) as Error & { responseBody?: string };
    outerErr.responseBody = 'B'.repeat(2_000);
    const errBytes = estimateValueBytes(outerErr);
    assert.ok(errBytes >= 4_000, `Error estimate must account for cause and own props, got ${errBytes}`);

    const cyclicErr = new Error('cycle-err') as Error & { cause?: unknown };
    cyclicErr.cause = cyclicErr;
    const cyclicErrBytes = estimateValueBytes(cyclicErr);
    assert.ok(cyclicErrBytes > 32 && cyclicErrBytes < 2_000, `cyclic Error.cause estimate off: ${cyclicErrBytes}`);

    // Sparse array blowup guard
    const emptySparse = new Array<unknown>(1_000_000);
    const emptySparseBytes = estimateValueBytes(emptySparse);
    assert.ok(emptySparseBytes <= 64, `empty sparse array must not blow up, got ${emptySparseBytes}`);

    const tailSparse = new Array<unknown>(1_000_000);
    tailSparse[999_999] = 'tail-marker';
    const tailSparseBytes = estimateValueBytes(tailSparse);
    assert.ok(tailSparseBytes < 1_000, `single-element tail sparse array must not blow up, got ${tailSparseBytes}`);

    unsub();
    await kernel.dispose();
  });

  it('Round-2 P1: accurately estimates large structured arrays and Maps/Sets without fake 24B fallback dilution', () => {
    // Repro 1: 200 x { nodes: Array(50) of 10-key objects } (~2.76 MB actual)
    const repro1 = Array.from({ length: 200 }, (_, i) => ({
      nodes: Array.from({ length: 50 }, (_, j) => ({
        k0: `n-${i}-${j}`, k1: 'alpha-0123456789', k2: 'beta-0123456789', k3: j, k4: i,
        k5: 'gamma-0123456789', k6: 'delta-0123456789', k7: true, k8: 'eps-0123456789', k9: 'zeta-0123456789',
      })),
    }));
    const actual1 = Buffer.byteLength(JSON.stringify(repro1), 'utf8');
    const est1 = estimateValueBytes(repro1);
    assert.ok(
      est1 >= actual1 * 0.5 && est1 <= actual1 * 2.0,
      `Repro 1 (200x nested 50x10-key) est=${est1} out of range vs actual=${actual1}`,
    );

    // Repro 2: 1,000 x 500-key objects (~18 MB actual)
    const repro2 = Array.from({ length: 1_000 }, (_, i) => {
      const obj: Record<string, string> = {};
      for (let k = 0; k < 500; k += 1) obj[`field_${k}`] = `value_${i}_${k}_abcdefghijkl`;
      return obj;
    });
    const actual2 = Buffer.byteLength(JSON.stringify(repro2), 'utf8');
    const est2 = estimateValueBytes(repro2);
    assert.ok(
      est2 >= actual2 * 0.5 && est2 <= actual2 * 2.0,
      `Repro 2 (1000x 500-key) est=${est2} out of range vs actual=${actual2}`,
    );

    // Repro 3: 500 x 100-key API issue objects with 8 KB body each (~4.85 MB actual)
    const repro3 = Array.from({ length: 500 }, (_, i) => {
      const issue: Record<string, unknown> = { id: `ISSUE-${i}`, body: 'B'.repeat(8_000) };
      for (let k = 0; k < 98; k += 1) issue[`meta_${k}`] = `m_${k}`;
      return issue;
    });
    const actual3 = Buffer.byteLength(JSON.stringify(repro3), 'utf8');
    const est3 = estimateValueBytes(repro3);
    assert.ok(
      est3 >= actual3 * 0.5 && est3 <= actual3 * 2.0,
      `Repro 3 (500x 100-key w/ 8KB body) est=${est3} out of range vs actual=${actual3}`,
    );

    // Complex nested outlier at index 0 + 999 tiny items must STILL not starve samples 1..63 or blow up
    const complexOutlier = [
      { nodes: Array.from({ length: 500 }, () => ({ a: 'A'.repeat(2_000), b: 1, c: 2, d: 3 })) },
      ...Array.from({ length: 999 }, () => 'ok'),
    ];
    const actualOutlier = Buffer.byteLength(JSON.stringify(complexOutlier), 'utf8');
    const estOutlier = estimateValueBytes(complexOutlier);
    assert.ok(
      estOutlier >= actualOutlier * 0.5 && estOutlier <= actualOutlier * 2.0,
      `complex outlier est=${estOutlier} out of range vs actual=${actualOutlier}`,
    );

    // Map & Set of 200 complex 100-key objects with 4 KB body each (~900 KB+ actual)
    const bigMap = new Map<string, Record<string, unknown>>();
    const bigSet = new Set<Record<string, unknown>>();
    for (let i = 0; i < 200; i += 1) {
      const entry: Record<string, unknown> = { id: i, body: 'M'.repeat(4_000) };
      for (let k = 0; k < 98; k += 1) entry[`f_${k}`] = `v_${k}`;
      bigMap.set(`k-${i}`, entry);
      bigSet.add(entry);
    }
    const mapEst = estimateValueBytes(bigMap);
    const setEst = estimateValueBytes(bigSet);
    assert.ok(mapEst >= 600_000 && mapEst <= 2_000_000, `Map est=${mapEst} should reflect ~1 MB`);
    assert.ok(setEst >= 600_000 && setEst <= 2_000_000, `Set est=${setEst} should reflect ~1 MB`);
  });
});
