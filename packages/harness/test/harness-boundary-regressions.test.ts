// Regression unit tests for verified boundary defects in:
// 1. HarnessSessionKernel.deliverEventToObserver (post-unsubscribe/seal event & timer leaks)
// 2. RetainedRecordBuffer (IEEE-754 float drift/negative bytes, NaN/Infinity/DoS guards, sparse-prefix 16B underestimation)
// 3. StreamJsonSessionSpi.emitRecord (re-entrant out-of-order delivery across observers)

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { HarnessCapabilities } from '../src/contracts/driver.ts';
import type { HarnessEvent, RawRecord, RuntimeEventBody } from '../src/contracts/records.ts';
import type { ControlOutcome, HarnessSessionSpi } from '../src/contracts/session.ts';
import { StreamJsonSessionSpi } from '../src/drivers/stream-json-session.ts';
import {
  estimateRawRecordBytes,
  estimateValueBytes,
  measureRawRecordBytes,
  RetainedRecordBuffer,
} from '../src/kernel/retained-record-buffer.ts';
import { createHarnessSession } from '../src/kernel/session-kernel.ts';

const TEST_CAPS: HarnessCapabilities = {
  transport: 'stdio',
  supportsPersistentSession: false,
  supportsResume: false,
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

  const emitFrame = (
    events: readonly RuntimeEventBody[],
    opts: {
      native?: unknown;
      sessionId?: string;
      agentPath?: readonly string[];
    } = {},
  ): RawRecord => {
    seq += 1;
    const rec: RawRecord = {
      kind: 'frame',
      sessionId: opts.sessionId ?? 'sess-root',
      agentPath: opts.agentPath ?? [],
      seq,
      receivedAt: 1_000 + seq,
      frameType: 'test/frame',
      native: opts.native ?? null,
      events,
    };
    for (const obs of [...observers]) obs(rec);
    return rec;
  };

  const spi: HarnessSessionSpi = {
    driverId: 'fake-boundary',
    rootSessionId: 'sess-root',
    externalSessionId: 'sess-root',
    capabilities: TEST_CAPS,
    async prompt(input): Promise<ControlOutcome> { return { ok: true, requestId: input.inputId }; },
    async queue(input): Promise<ControlOutcome> { return { ok: true, requestId: input.inputId }; },
    async abort(): Promise<ControlOutcome> { return { ok: true, requestId: 'abort' }; },
    setInteractionHandler() {},
    subscribeRaw(observer) {
      observers.add(observer);
      return () => { observers.delete(observer); };
    },
    records: () => [],
    async dispose() {},
  };

  return { spi, emitFrame };
}

function makeFrameRecord(seq: number, events: readonly RuntimeEventBody[], native: unknown = null): RawRecord {
  return {
    kind: 'frame',
    sessionId: 'sess-root',
    agentPath: [],
    seq,
    receivedAt: 1_000 + seq,
    frameType: 'test/frame',
    native,
    events,
  };
}

function createMinimalStreamSpi(): StreamJsonSessionSpi {
  return new StreamJsonSessionSpi({
    driverId: 'test-stream-reentrant',
    capabilities: TEST_CAPS,
    buildTurnSpawn: () => ({ bin: 'true', args: [], cwd: process.cwd(), env: {} }),
    createLineAdapter: () => ({ parseLine: () => ({ frameType: 'test/empty', events: [] }) }),
  });
}

describe('HarnessSessionKernel.deliverEventToObserver unsubscribe/seal leak regressions', () => {
  it('stops delivering subsequent non-text and provisional events when flushCoalesced triggers unsubscribe() or seal()', async () => {
    // (a) Unsubscribe during flushCoalesced before non-text event
    const fake1 = createTestSpi();
    const kernel1 = createHarnessSession(fake1.spi);
    const seen1: HarnessEvent[] = [];
    let unsub1: () => void = () => {};
    unsub1 = kernel1.events((ev) => {
      seen1.push(ev);
      if (ev.type === 'text_delta' && ev.text === 'buffered') {
        unsub1();
      }
    }, { coalesceTextMs: 50 });

    fake1.emitFrame([{ type: 'text_delta', text: 'buffered' }]);
    fake1.emitFrame([{ type: 'tool_started', callId: 'c1', toolName: 'bash' }]);

    assert.equal(seen1.length, 1);
    assert.equal(seen1[0]!.type, 'text_delta');
    await kernel1.dispose();

    // (b) Unsubscribe during flushCoalesced before provisional text_delta
    const fake2 = createTestSpi();
    const kernel2 = createHarnessSession(fake2.spi);
    const seen2: HarnessEvent[] = [];
    let unsub2: () => void = () => {};
    unsub2 = kernel2.events((ev) => {
      seen2.push(ev);
      if (ev.type === 'text_delta' && !ev.provisional) {
        unsub2();
      }
    }, { coalesceTextMs: 50 });

    fake2.emitFrame([{ type: 'text_delta', text: 'solid' }]);
    fake2.emitFrame([{ type: 'text_delta', text: 'provisional-leak', provisional: true }]);

    assert.equal(seen2.length, 1);
    assert.equal(seen2[0]!.type, 'text_delta');
    assert.equal((seen2[0] as Extract<HarnessEvent, { type: 'text_delta' }>).text, 'solid');
    await kernel2.dispose();

    // (c) seal() during flushCoalesced before non-text event (both live and replay paths)
    const fake3 = createTestSpi();
    const kernel3 = createHarnessSession(fake3.spi);
    const seen3: HarnessEvent[] = [];
    let sealPromise3: Promise<unknown> | null = null;
    kernel3.events((ev) => {
      seen3.push(ev);
      if (ev.type === 'text_delta') {
        sealPromise3 = kernel3.seal();
      }
    }, { coalesceTextMs: 50 });

    fake3.emitFrame([{ type: 'text_delta', text: 'flush-then-seal' }]);
    fake3.emitFrame([{ type: 'turn_ended', outcome: 'completed' }]);

    assert.equal(seen3.length, 1);
    assert.equal(seen3[0]!.type, 'text_delta');
    await sealPromise3;

    // (d) Replay path: seal() during flushCoalesced before non-text event
    const fake4 = createTestSpi();
    const kernel4 = createHarnessSession(fake4.spi);
    fake4.emitFrame([{ type: 'text_delta', text: 'replay-text' }]);
    fake4.emitFrame([{ type: 'tool_started', callId: 'c-replay', toolName: 'read' }]);

    const seen4: HarnessEvent[] = [];
    let sealPromise4: Promise<unknown> | null = null;
    kernel4.events((ev) => {
      seen4.push(ev);
      if (ev.type === 'text_delta') {
        sealPromise4 = kernel4.seal();
      }
    }, { afterSeq: 0, coalesceTextMs: 50 });

    assert.equal(seen4.length, 1);
    assert.equal(seen4[0]!.type, 'text_delta');
    await sealPromise4;
  });

  it('does not arm coalescing timer or leak delayed text_delta across (sessionId, agentPath) after unsubscribe() or seal()', async () => {
    // (a) Unsubscribe on cross-agentPath flush must not schedule 30ms timer for child stream text_delta
    const fake1 = createTestSpi();
    const kernel1 = createHarnessSession(fake1.spi);
    const seen1: HarnessEvent[] = [];
    let unsub1: () => void = () => {};
    unsub1 = kernel1.events((ev) => {
      seen1.push(ev);
      if (ev.type === 'text_delta' && ev.text === 'root-text') {
        unsub1();
      }
    }, { coalesceTextMs: 25 });

    fake1.emitFrame([{ type: 'text_delta', text: 'root-text' }], { agentPath: [] });
    fake1.emitFrame([{ type: 'text_delta', text: 'child-leak' }], { agentPath: ['worker-1'] });

    // Wait well past coalesceTextMs to prove no leaked timer delivers 'child-leak'
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(seen1.length, 1);
    assert.equal((seen1[0] as Extract<HarnessEvent, { type: 'text_delta' }>).text, 'root-text');
    await kernel1.dispose();

    // (b) seal() on cross-sessionId flush must not schedule timer or leak delayed event
    const fake2 = createTestSpi();
    const kernel2 = createHarnessSession(fake2.spi);
    const seen2: HarnessEvent[] = [];
    let sealPromise2: Promise<unknown> | null = null;
    kernel2.events((ev) => {
      seen2.push(ev);
      if (ev.type === 'text_delta' && ev.text === 'sess-a') {
        sealPromise2 = kernel2.seal();
      }
    }, { coalesceTextMs: 25 });

    fake2.emitFrame([{ type: 'text_delta', text: 'sess-a' }], { sessionId: 'sess-root' });
    fake2.emitFrame([{ type: 'text_delta', text: 'sess-b-leak' }], { sessionId: 'sess-child' });

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(seen2.length, 1);
    assert.equal((seen2[0] as Extract<HarnessEvent, { type: 'text_delta' }>).text, 'sess-a');
    await sealPromise2;
  });
});

describe('RetainedRecordBuffer byte estimation & budget boundary regressions', () => {
  it('prevents IEEE-754 float drift and negative retainedBytes on multi-branch nested DAGs and elision/eviction cycles', () => {
    // Construct a 4-level branching tree of large strided arrays whose raw product (> 10^20)
    // previously exceeded Number.MAX_SAFE_INTEGER, losing baseBytes on addition and driving
    // RetainedRecordBuffer.bytes negative after elision + popOldest().
    const makeLevel = (depth: number): unknown[] => {
      const len = 10_000_000;
      const arr: unknown[] = [];
      // Populate tail first so V8 uses dictionary-mode sparse storage (~KB instead of 80MB dense backing)
      arr[len - 1] = depth <= 1 ? 'X'.repeat(1_000) : makeLevel(depth - 1);
      // Place 3 more distinct populated elements at strided sample indices so trimmed average stays non-zero
      for (let s = 0; s < 3; s += 1) {
        const idx = Math.floor((s * (len - 1)) / 63);
        arr[idx] = depth <= 1 ? 'X'.repeat(1_000) : makeLevel(depth - 1);
      }
      return arr;
    };

    const deepBranchDag = makeLevel(4);
    const est = estimateValueBytes(deepBranchDag);
    assert.equal(Number.isSafeInteger(est), true, `expected safe integer estimate, got ${est}`);
    assert.ok(est > 0, `expected positive estimate, got ${est}`);

    const buf = new RetainedRecordBuffer({ maxBytes: 4_096, maxEntries: 3 });
    buf.push(makeFrameRecord(1, [{ type: 'text_delta', text: 'first-record' }]));
    const rec2 = makeFrameRecord(2, [{ type: 'text_delta', text: 'huge-native-record' }], deepBranchDag);
    const sizing2 = measureRawRecordBytes(rec2);
    assert.equal(Number.isSafeInteger(sizing2.baseBytes), true);
    assert.equal(Number.isSafeInteger(sizing2.nativeBytes), true);
    assert.equal(Number.isSafeInteger(sizing2.totalBytes), true);
    assert.equal(sizing2.totalBytes, sizing2.baseBytes + sizing2.nativeBytes);

    buf.push(rec2);
    assert.ok(buf.bytes >= 0, `retainedBytes must never be negative after elision: ${buf.bytes}`);
    assert.equal(
      buf.bytes,
      buf.records().reduce((sum, r) => sum + estimateRawRecordBytes(r), 0),
      'retainedBytes must exactly match sum of retained entries after eliding huge native',
    );

    // Push more entries to trigger popOldest() on both rec1 and elided rec2
    for (let seq = 3; seq <= 10; seq += 1) {
      buf.push(makeFrameRecord(seq, [{ type: 'text_delta', text: `tail-${seq}` }]));
      assert.ok(buf.bytes >= 0, `retainedBytes went negative at seq ${seq}: ${buf.bytes}`);
      assert.equal(Number.isSafeInteger(buf.bytes), true);
      assert.equal(
        buf.bytes,
        buf.records().reduce((sum, r) => sum + estimateRawRecordBytes(r), 0),
        `exact byte accounting drifted at seq ${seq}`,
      );
    }

    // Float lengths / sizes / byteLengths must normalize to exact integers via Math.ceil
    const floatArr = new Proxy([] as unknown[], {
      get(target, prop, receiver) {
        if (prop === 'length') return 10.3;
        return Reflect.get(target, prop, receiver);
      },
    });
    const floatMap = new Map<string, string>();
    Object.defineProperty(floatMap, 'size', { value: 7.4 });
    const floatU8 = new Uint8Array(8);
    Object.defineProperty(floatU8, 'byteLength', { value: 11.2 });

    assert.equal(Number.isSafeInteger(estimateValueBytes(floatArr)), true);
    assert.equal(Number.isSafeInteger(estimateValueBytes(floatMap)), true);
    assert.equal(Number.isSafeInteger(estimateValueBytes(floatU8)), true);

    // Finite huge options (e.g. 1e20) must clamp to Number.MAX_SAFE_INTEGER so accounting stays exact
    const hugeCapBuf = new RetainedRecordBuffer({ maxBytes: 1e20, maxEntries: 1e20 });
    assert.equal(hugeCapBuf.maxBytes, Number.MAX_SAFE_INTEGER);
    assert.equal(hugeCapBuf.maxEntries, Number.MAX_SAFE_INTEGER);
  });

  it('guards against NaN/Infinity/negative collection metadata pollution and infinite-iterator DoS', () => {
    // 1. Map with spoofed size: NaN and infinite iterator (previously hung forever because visited >= NaN is always false)
    let mapIterSteps = 0;
    const nanInfiniteMap = new Map<string, string>();
    Object.defineProperty(nanInfiniteMap, 'size', { value: Number.NaN });
    nanInfiniteMap[Symbol.iterator] = function* () {
      while (true) {
        mapIterSteps += 1;
        if (mapIterSteps > 10_000) throw new Error('unbounded Map iteration DoS');
        yield [`k${mapIterSteps}`, 'val'];
      }
    };
    const nanMapEst = estimateValueBytes(nanInfiniteMap);
    assert.ok(mapIterSteps <= 65, `expected bounded Map sampling (<=65), ran ${mapIterSteps}`);
    assert.equal(Number.isSafeInteger(nanMapEst), true, `Map(size:NaN) produced invalid estimate: ${nanMapEst}`);
    assert.ok(nanMapEst > 0);

    // 2. Set with spoofed size: NaN and infinite iterator
    let setIterSteps = 0;
    const nanInfiniteSet = new Set<string>();
    Object.defineProperty(nanInfiniteSet, 'size', { value: Number.NaN });
    nanInfiniteSet[Symbol.iterator] = function* () {
      while (true) {
        setIterSteps += 1;
        if (setIterSteps > 10_000) throw new Error('unbounded Set iteration DoS');
        yield `item-${setIterSteps}`;
      }
    };
    const nanSetEst = estimateValueBytes(nanInfiniteSet);
    assert.ok(setIterSteps <= 65, `expected bounded Set sampling (<=65), ran ${setIterSteps}`);
    assert.equal(Number.isSafeInteger(nanSetEst), true, `Set(size:NaN) produced invalid estimate: ${nanSetEst}`);
    assert.ok(nanSetEst > 0);

    // 3. Empty Map/Set with NaN / Infinity / -Infinity / negative / non-number size
    const hostileValues: unknown[] = [];
    for (const badSize of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -42, 'oops']) {
      const m = new Map<string, string>([['a', 'b']]);
      Object.defineProperty(m, 'size', { value: badSize });
      hostileValues.push(m);

      const mEmpty = new Map<string, string>();
      Object.defineProperty(mEmpty, 'size', { value: badSize });
      hostileValues.push(mEmpty);

      const s = new Set<string>(['x']);
      Object.defineProperty(s, 'size', { value: badSize });
      hostileValues.push(s);

      const sEmpty = new Set<string>();
      Object.defineProperty(sEmpty, 'size', { value: badSize });
      hostileValues.push(sEmpty);

      const arrProxy = new Proxy([] as unknown[], {
        get(target, prop, receiver) {
          if (prop === 'length') return badSize;
          if (prop === 'NaN' || prop === 'Infinity') return 'poison';
          return Reflect.get(target, prop, receiver);
        },
        has(target, prop) {
          if (prop === 'NaN' || prop === 'Infinity') return true;
          return Reflect.has(target, prop);
        },
      });
      hostileValues.push(arrProxy);

      const u8 = new Uint8Array(4);
      Object.defineProperty(u8, 'byteLength', { value: badSize });
      hostileValues.push(u8);
    }

    const buf = new RetainedRecordBuffer({ maxBytes: 4_096, maxEntries: 50 });
    let seq = 0;
    for (const val of hostileValues) {
      const est = estimateValueBytes(val);
      assert.equal(Number.isSafeInteger(est) && est >= 0, true, `hostile value produced non-safe estimate: ${est}`);
      seq += 1;
      buf.push(makeFrameRecord(seq, [{ type: 'text_delta', text: `ok-${seq}` }], val));
      assert.equal(Number.isSafeInteger(buf.bytes), true, `totalBytes polluted at seq ${seq}: ${buf.bytes}`);
      assert.ok(buf.bytes >= 0 && buf.bytes <= 4_096, `totalBytes out of bounds at seq ${seq}: ${buf.bytes}`);
      assert.equal(
        buf.bytes,
        buf.records().reduce((sum, r) => sum + estimateRawRecordBytes(r), 0),
      );
    }
  });

  it('does not underestimate sparse-prefix arrays to 16B when walk budget is exhausted', () => {
    // Spend exactly 1023 of MAX_WALK_NODES (1024): 1 for key 'exhaustBudget' + 1022 keys inside it,
    // leaving budget.remaining === 1 so walking sibling key 'target' decrements budget to 0 right
    // as walkArrayBytes(target) is entered.
    const exhaustBudget: Record<string, number> = {};
    for (let i = 0; i < 1_022; i += 1) {
      exhaustBudget[`k${i}`] = i;
    }

    const baseEst = estimateValueBytes({ exhaustBudget });

    // (a) Small array: sparse prefix [hole, hole], followed by 18 non-leaf objects
    const sparseSmall = new Array<unknown>(20);
    for (let i = 2; i < 20; i += 1) {
      sparseSmall[i] = { payload: 'S'.repeat(200) };
    }
    const smallEst = estimateValueBytes({ exhaustBudget, target: sparseSmall });
    const smallDelta = smallEst - baseEst;
    // Must account for the 18 unmeasured object slots (18 * 24 = 432B + key overhead), NOT 16B!
    assert.ok(smallDelta >= 400, `small sparse-prefix array underestimated (delta=${smallDelta})`);

    // (b) Large array: sparse prefix [hole], followed by 999 non-leaf objects
    const sparseLarge = new Array<unknown>(1_000);
    for (let i = 1; i < 1_000; i += 1) {
      sparseLarge[i] = { payload: 'L'.repeat(500) };
    }
    const largeEst = estimateValueBytes({ exhaustBudget, target: sparseLarge });
    const largeDelta = largeEst - baseEst;
    // Must account for unmeasured tail [stoppedIndex .. 999] * 24 (~23.6 KB), NOT 16B!
    assert.ok(largeDelta >= 20_000, `large sparse-prefix array underestimated to ~16B (delta=${largeDelta})`);

    // (c) Truly all-sparse array after budget exhaustion still returns tiny 16B constant
    const allSparse = new Array<unknown>(1_000_000);
    const allSparseDelta = estimateValueBytes({ exhaustBudget, target: allSparse }) - baseEst;
    assert.ok(allSparseDelta <= 64, `all-sparse array should remain tiny, got delta=${allSparseDelta}`);

    // (d) Single non-leaf element at ANY stride position (k=0, k=1, k=32, k=63) in a 1M sparse array
    // after budget exhaustion must stay bounded (~26B + key overhead) and never blow up to ~24 MB
    const len = 1_000_000;
    const stridePositions: Array<{ k: number; idx: number }> = [
      { k: 0, idx: 0 },
      { k: 1, idx: Math.floor((1 * (len - 1)) / 63) }, // 15_873
      { k: 32, idx: Math.floor((32 * (len - 1)) / 63) },
      { k: 63, idx: len - 1 },
    ];
    for (const { k, idx } of stridePositions) {
      const singleSparse = new Array<unknown>(len);
      singleSparse[idx] = { only: true, k };
      const delta = estimateValueBytes({ exhaustBudget, target: singleSparse }) - baseEst;
      assert.ok(
        delta >= 25 && delta < 500,
        `single-element sparse array at k=${k} (idx=${idx}) must neither underestimate nor blow up, got delta=${delta}`,
      );
    }
  });
});

describe('StreamJsonSessionSpi.emitRecord re-entrant ordering regressions', () => {
  it('delivers strictly monotonic seq across live and replaying observers under nested synchronous re-entrant emits', async () => {
    const spi = createMinimalStreamSpi();

    // Seed initial retained records: seq 1 (withdraw request) and seq 2 (withdraw rejected response)
    await spi.withdraw('seed-0');

    const obsASeqs: number[] = [];
    const obsBSeqs: number[] = [];
    const obsCSeqs: number[] = [];
    let obsATriggered = false;
    let obsBTriggered = false;

    // Register obsA (non-replaying) FIRST
    const unsubA = spi.subscribeRaw((rec) => {
      obsASeqs.push(rec.seq);
      // Synchronously emit seq 5 & seq 6 while outer emitRecord(seq 3) is still dispatching!
      if (!obsATriggered && rec.seq === 3) {
        obsATriggered = true;
        void spi.withdraw('reentrant-from-obsA');
      }
    });

    // Register obsC (non-replaying) AFTER obsA
    const unsubC = spi.subscribeRaw((rec) => {
      obsCSeqs.push(rec.seq);
    });

    // Register obsB (replaying afterSeq: 0) LAST; during replay of seq 1, trigger seq 3 & seq 4
    const unsubB = spi.subscribeRaw((rec) => {
      obsBSeqs.push(rec.seq);
      if (!obsBTriggered && rec.seq === 1) {
        obsBTriggered = true;
        void spi.withdraw('during-obsB-replay');
      }
    }, { afterSeq: 0 });

    assert.deepEqual(obsASeqs, [3, 4, 5, 6], 'obsA must see strictly increasing live seqs');
    assert.deepEqual(obsCSeqs, [3, 4, 5, 6], 'obsC must see strictly increasing live seqs without out-of-order re-entrancy');
    assert.deepEqual(obsBSeqs, [1, 2, 3, 4, 5, 6], 'replaying obsB must receive replay [1,2] then pendingLive [3,4,5,6] in strict seq order');

    unsubA();
    unsubB();
    unsubC();
    await spi.dispose();
  });

  it('preserves unsubscribe() and dispose() semantics during re-entrant emitRecord dispatch', async () => {
    // (a) Unsubscribing a sibling observer during re-entrant emit prevents both current and queued deliveries
    const spi1 = createMinimalStreamSpi();
    const seen1: number[] = [];
    const seen2: number[] = [];
    let unsub2: () => void = () => {};

    const unsub1 = spi1.subscribeRaw((rec) => {
      seen1.push(rec.seq);
      if (rec.seq === 1) {
        void spi1.withdraw('queued-reentrant');
        unsub2();
      }
    });
    unsub2 = spi1.subscribeRaw((rec) => {
      seen2.push(rec.seq);
    });

    await spi1.withdraw('trigger');
    assert.deepEqual(seen1, [1, 2, 3, 4]);
    assert.deepEqual(seen2, [], 'unsubscribed sibling must receive neither current nor queued records');

    // Normal dispose delivers exited response to remaining live observer, then clears observers
    let sawExited = false;
    const unsubExit = spi1.subscribeRaw((rec) => {
      if (rec.kind === 'response' && rec.body.status === 'exited') sawExited = true;
    });
    await spi1.dispose();
    assert.equal(sawExited, true, 'dispose() must still deliver exited response to live observers');
    unsub1();
    unsubExit();

    // (b) Synchronous re-entrant dispose() from inside an observer callback (publishing === true)
    // must discard stale queued non-terminal records AND still deliver terminal 'exited' to all live observers
    const spi2 = createMinimalStreamSpi();
    const obs1Records: RawRecord[] = [];
    const obs2Records: RawRecord[] = [];
    spi2.subscribeRaw((rec) => {
      obs1Records.push(rec);
      if (rec.seq === 1) {
        void spi2.withdraw('stale-queued-before-dispose');
        void spi2.dispose();
      }
    });
    spi2.subscribeRaw((rec) => {
      obs2Records.push(rec);
    });

    await spi2.withdraw('trigger-dispose');

    assert.equal(obs1Records.length, 2, 'obs1 must see triggering seq 1 followed by terminal exited');
    assert.equal(obs1Records[0]!.seq, 1);
    assert.equal(obs1Records[0]!.kind, 'request');
    assert.equal(obs1Records[1]!.kind, 'response');
    assert.equal(obs1Records[1]!.body.status, 'exited');

    assert.equal(obs2Records.length, 1, 'obs2 must receive terminal exited and zero stale/post-dispose records');
    assert.equal(obs2Records[0]!.kind, 'response');
    assert.equal(obs2Records[0]!.body.status, 'exited');
    assert.equal(obs2Records[0]!.seq, obs1Records[1]!.seq);
  });
});
