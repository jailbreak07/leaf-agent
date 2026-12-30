import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { openKernelDb } from '../../kernel/src/index.ts';
import { GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import type { RouteContext } from '../src/routes/context.ts';
import { handleSyncAndSse, publishLiveEvent } from '../src/routes/sync-and-sse.ts';
import { buildCompatSyncResponse, toCompatSyncActions } from '../src/routes/sync-vnext-compat.ts';
import { FakeSseResponse } from './helpers/http.ts';
import { makeTmpEnv } from './helpers/tmp.ts';

interface ParsedLiveEvent {
  actorId: string;
  turnId?: string;
  liveSeq?: number;
  kind: string;
  text?: string;
  toolName?: string;
  meta?: Record<string, unknown>;
}

function parseLiveFrames(rawBody: string): {
  events: ParsedLiveEvent[];
  liveBatchFrames: number;
  singleLiveFrames: number;
  resetPayloads: Array<Record<string, unknown>>;
} {
  const events: ParsedLiveEvent[] = [];
  const resetPayloads: Array<Record<string, unknown>> = [];
  let liveBatchFrames = 0;
  let singleLiveFrames = 0;
  for (const block of rawBody.split('\n\n')) {
    if (!block.trim()) continue;
    if (block.startsWith('event: live_batch\ndata: ')) {
      liveBatchFrames += 1;
      const arr = JSON.parse(block.slice('event: live_batch\ndata: '.length)) as ParsedLiveEvent[];
      events.push(...arr);
    } else if (block.startsWith('event: live\ndata: ')) {
      singleLiveFrames += 1;
      events.push(JSON.parse(block.slice('event: live\ndata: '.length)) as ParsedLiveEvent);
    } else if (block.startsWith('event: reset\ndata: ')) {
      resetPayloads.push(JSON.parse(block.slice('event: reset\ndata: '.length)) as Record<string, unknown>);
    }
  }
  return { events, liveBatchFrames, singleLiveFrames, resetPayloads };
}

function createFixture(t: TestContext, prefix: string) {
  const { dir, dbPath, tracesDir } = makeTmpEnv(prefix);
  const db = openKernelDb(dbPath);
  const store = new GatewayRoStore({ dbPath, tracesDir });
  const config = loadGatewayConfig({
    stateDbPath: dbPath,
    tracesDir,
    socketPath: path.join(dir, 'kernel.sock'),
    ssePollMs: 60_000,
    sseHeartbeatMs: 60_000,
    requireAuth: false,
  });
  const ctx: RouteContext = {
    config,
    store,
    env: {},
    auth: new GatewayAuth(config),
    activeSseCloseFns: new Set(),
    bridge: {} as RouteContext['bridge'],
    adapters: {} as RouteContext['adapters'],
    startedAt: Date.now(),
    settingsOverlay: new Map(),
  };
  t.after(() => {
    for (const close of [...ctx.activeSseCloseFns]) close();
    store.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function connect(opts: { since?: number; liveBatch?: boolean; batch?: boolean; pause?: number[] } = {}) {
    const req = new EventEmitter() as IncomingMessage;
    req.headers = {};
    const res = new FakeSseResponse(opts.pause ?? []);
    const url = new URL(`/api/sync/stream?since=${opts.since ?? 0}`, 'http://127.0.0.1');
    if (opts.batch) url.searchParams.set('batch', '1');
    if (opts.liveBatch) url.searchParams.set('liveBatch', '1');
    await handleSyncAndSse({
      ctx,
      req,
      res: res as unknown as ServerResponse,
      method: 'GET',
      url,
      pathname: url.pathname,
    });
    return {
      req,
      res,
      body: () => res.chunks.slice(1).join(''),
    };
  }

  return { dir, db, store, ctx, connect };
}

function seedRunningWorkers(db: ReturnType<typeof openKernelDb>, count: number, now: number): string[] {
  const ids: string[] = [];
  const stmt = db.raw.prepare(
    `INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, 'running', ?)`,
  );
  db.inTransaction(() => {
    for (let i = 0; i < count; i += 1) {
      const id = `worker-${i}`;
      ids.push(id);
      stmt.run(id, id, now);
    }
  });
  return ids;
}

function rotateDbEpoch(db: ReturnType<typeof openKernelDb>, nextEpoch: string): void {
  db.raw
    .prepare(
      `INSERT INTO kernel_meta (key, val, updated_at) VALUES ('db_epoch', ?, ?)
       ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
    )
    .run(nextEpoch, Date.now());
}

describe('High-concurrency SSE liveBatch scaling, epoch caching, and compat projection hot path', () => {
  it('batches 30 workers x 300 buffered frames on liveBatch=1 reconnect with <= 2 getDbEpoch() queries and zero drops', async (t) => {
    const { db, store, connect } = createFixture(t, 'sse-scale-reconnect-');
    const now = Date.now();
    const workers = seedRunningWorkers(db, 30, now);

    // 30 workers x 100 steps x 3 frames (tool_start, tool_stdout, tool_end) = 9,000 buffered frames.
    let ts = now;
    for (const actorId of workers) {
      for (let step = 0; step < 100; step += 1) {
        const callId = `${actorId}-c${step}`;
        publishLiveEvent(store, {
          actorId,
          turnId: `turn-${actorId}`,
          kind: 'tool_start',
          toolName: 'run_command',
          text: `cmd ${step}`,
          meta: { callId },
          ts: ++ts,
        });
        publishLiveEvent(store, {
          actorId,
          turnId: `turn-${actorId}`,
          kind: 'tool_stdout',
          toolName: 'run_command',
          text: `out-${step}`,
          meta: { callId },
          ts: ++ts,
        });
        publishLiveEvent(store, {
          actorId,
          turnId: `turn-${actorId}`,
          kind: 'tool_end',
          toolName: 'run_command',
          text: `ok ${step}`,
          meta: { callId },
          ts: ++ts,
        });
      }
    }

    const epochSpy = t.mock.method(store, 'getDbEpoch');
    const dvSpy = t.mock.method(store, 'getDataVersion');
    const stringifySpy = t.mock.method(JSON, 'stringify');

    const t0 = performance.now();
    const sub = await connect({ since: 0, liveBatch: true });
    const elapsedMs = performance.now() - t0;

    const dbEpochCalls = epochSpy.mock.callCount();
    const dvCalls = dvSpy.mock.callCount();
    const stringifyCalls = stringifySpy.mock.callCount();
    const writeChunks = sub.res.chunks.length - 1; // exclude `: connected`
    const parsed = parseLiveFrames(sub.body());

    t.diagnostic(
      `reconnect 30x300 (9,000 frames, liveBatch=1): ${elapsedMs.toFixed(2)}ms, chunks=${writeChunks}, ` +
        `live_batch=${parsed.liveBatchFrames}, single_live=${parsed.singleLiveFrames}, ` +
        `getDbEpoch=${dbEpochCalls}, getDataVersion=${dvCalls}, JSON.stringify=${stringifyCalls}`,
    );

    assert.ok(dbEpochCalls <= 2, `expected <= 2 getDbEpoch() queries on 9,000-frame reconnect, got ${dbEpochCalls}`);
    assert.ok(dvCalls <= 10, `expected <= 10 getDataVersion() queries on reconnect, got ${dvCalls}`);
    assert.ok(parsed.liveBatchFrames >= 10, `expected live_batch frames during catch-up, got ${parsed.liveBatchFrames}`);
    assert.ok(writeChunks <= 120, `expected batched catch-up chunks <= 120 (vs 9,000), got ${writeChunks}`);
    assert.ok(stringifyCalls <= 120, `expected <= 120 JSON.stringify calls (batched, 0 per-frame), got ${stringifyCalls}`);
    assert.equal(parsed.events.length, 9_000, 'all 9,000 active-turn frames must be replayed with zero drops');

    // Verify per-actor ordering and monotonic liveSeq across all 30 workers.
    const countsByActor = new Map<string, number>();
    const lastSeqByActor = new Map<string, number>();
    for (const ev of parsed.events) {
      const prevSeq = lastSeqByActor.get(ev.actorId) ?? 0;
      assert.ok(typeof ev.liveSeq === 'number' && ev.liveSeq > prevSeq, `non-monotonic liveSeq for ${ev.actorId}`);
      lastSeqByActor.set(ev.actorId, ev.liveSeq);
      countsByActor.set(ev.actorId, (countsByActor.get(ev.actorId) ?? 0) + 1);
    }
    for (const actorId of workers) {
      assert.equal(countsByActor.get(actorId), 300, `missing frames for ${actorId}`);
      assert.equal(lastSeqByActor.get(actorId), 300, `unexpected final liveSeq for ${actorId}`);
    }

    sub.req.emit('close');
  });

  it('respects backpressure during batched liveBatch=1 catch-up and fences epoch rotation across drain', async (t) => {
    const { db, store, connect } = createFixture(t, 'sse-scale-bp-fence-');
    const now = Date.now();
    const workers = seedRunningWorkers(db, 10, now);
    let ts = now;
    for (const actorId of workers) {
      for (let step = 0; step < 60; step += 1) {
        publishLiveEvent(store, {
          actorId,
          turnId: `turn-${actorId}`,
          kind: 'tool_start',
          toolName: 'read_file',
          text: `file-${step}`,
          meta: { callId: `${actorId}-${step}` },
          ts: ++ts,
        });
      }
    }

    // Pause after the first batched catch-up chunk (write index 1).
    const sub1 = await connect({ since: 0, liveBatch: true, pause: [1] });
    const chunksBeforeDrain = sub1.res.chunks.length;
    assert.equal(chunksBeforeDrain, 2, 'must pause after `: connected` + first live_batch chunk');
    const firstBatch = parseLiveFrames(sub1.body());
    assert.ok(firstBatch.events.length > 0 && firstBatch.events.length < 600);

    // Resuming drain completes all 600 frames without loss.
    sub1.res.emit('drain');
    for (let i = 0; i < 20 && parseLiveFrames(sub1.body()).events.length < 600; i += 1) {
      await nextTurn();
    }
    assert.equal(parseLiveFrames(sub1.body()).events.length, 600);
    sub1.req.emit('close');

    // Now pause a second subscriber mid-catchup and rotate db_epoch before drain fires.
    const sub2 = await connect({ since: 0, liveBatch: true, pause: [1] });
    const beforeRotateCount = parseLiveFrames(sub2.body()).events.length;
    assert.ok(beforeRotateCount > 0 && beforeRotateCount < 600);

    const nextEpoch = `epoch-catchup-rotated-${Date.now()}`;
    rotateDbEpoch(db, nextEpoch);
    sub2.res.emit('drain');
    await nextTurn();
    await nextTurn();

    const afterRotate = parseLiveFrames(sub2.body());
    assert.equal(afterRotate.events.length, beforeRotateCount, 'no pre-reset replay frames may be written after epoch rotation');
    assert.equal(afterRotate.resetPayloads.length, 1, 'subscriber must receive event: reset after epoch rotation');
    assert.equal(afterRotate.resetPayloads[0]?.reason, 'db_epoch_mismatch');
    assert.equal(afterRotate.resetPayloads[0]?.dbEpoch, nextEpoch);
    assert.equal(sub2.res.writableEnded, true);
  });

  it('eliminates dead per-token frame.buf serialization and PRAGMA data_version spam for 10,000 deltas x 5 liveBatch=1 subscribers', async (t) => {
    const { db, store, connect } = createFixture(t, 'sse-scale-fanout-');
    const now = Date.now();
    const workers = seedRunningWorkers(db, 30, now);

    const subs = [];
    for (let i = 0; i < 5; i += 1) {
      subs.push(await connect({ since: 0, liveBatch: true }));
    }

    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const epochSpy = t.mock.method(store, 'getDbEpoch');
    const dvSpy = t.mock.method(store, 'getDataVersion');
    const stringifySpy = t.mock.method(JSON, 'stringify');

    const expectedByActor = new Map<string, string[]>();
    for (const id of workers) expectedByActor.set(id, []);

    const t0 = performance.now();
    const totalDeltas = 10_000;
    for (let i = 0; i < totalDeltas; i += 1) {
      const actorId = workers[i % workers.length]!;
      const text = `t${i}|`;
      expectedByActor.get(actorId)!.push(text);
      if (i > 0 && i % 1000 === 0) {
        t.mock.timers.tick(16);
      }
      publishLiveEvent(store, {
        actorId,
        turnId: `turn-${actorId}`,
        kind: 'token',
        text,
        ts: Date.now(),
      });
    }
    t.mock.timers.tick(20);
    const elapsedMs = performance.now() - t0;

    const dbEpochCalls = epochSpy.mock.callCount();
    const dvCalls = dvSpy.mock.callCount();
    const stringifyCalls = stringifySpy.mock.callCount();

    t.diagnostic(
      `fanout 10,000 tokens x 5 liveBatch=1 subs: ${elapsedMs.toFixed(2)}ms, ` +
        `getDbEpoch=${dbEpochCalls}, getDataVersion=${dvCalls}, JSON.stringify=${stringifyCalls}`,
    );

    assert.equal(dbEpochCalls, 0, `expected 0 getDbEpoch() queries during steady-state fan-out, got ${dbEpochCalls}`);
    assert.ok(dvCalls <= 100, `expected <= 100 PRAGMA data_version queries (vs 10,000), got ${dvCalls}`);
    // 5 subscribers x ~11 flushes = ~55 JSON.stringify calls (0 per-token frame.buf materializations).
    assert.ok(
      stringifyCalls <= 200,
      `expected <= 200 JSON.stringify calls (0 dead per-token frame.buf serializations), got ${stringifyCalls}`,
    );

    for (let s = 0; s < subs.length; s += 1) {
      const parsed = parseLiveFrames(subs[s]!.body());
      assert.ok(parsed.liveBatchFrames >= 8, `subscriber ${s} expected batched live_batch frames`);
      const byActor = new Map<string, string>();
      for (const ev of parsed.events) {
        byActor.set(ev.actorId, (byActor.get(ev.actorId) ?? '') + (ev.text ?? ''));
      }
      for (const actorId of workers) {
        assert.equal(
          byActor.get(actorId),
          expectedByActor.get(actorId)!.join(''),
          `subscriber ${s} stream mismatch for ${actorId}`,
        );
      }
    }

    // Verify epoch fencing still fires when db_epoch rotates during an open liveBatch window.
    const rotatedEpoch = `epoch-fanout-rotated-${Date.now()}`;
    publishLiveEvent(store, {
      actorId: workers[0]!,
      turnId: `turn-${workers[0]}`,
      kind: 'token',
      text: 'FIRST-AFTER-IDLE',
      ts: Date.now(),
    });
    publishLiveEvent(store, {
      actorId: workers[0]!,
      turnId: `turn-${workers[0]}`,
      kind: 'token',
      text: 'SHOULD-BE-FENCED',
      ts: Date.now(),
    });
    rotateDbEpoch(db, rotatedEpoch);
    t.mock.timers.tick(20);

    for (const sub of subs) {
      const body = sub.body();
      assert.equal(body.includes('SHOULD-BE-FENCED'), false, 'buffered delta must not flush after db_epoch rotation');
      const parsed = parseLiveFrames(body);
      assert.equal(parsed.resetPayloads.length, 1);
      assert.equal(parsed.resetPayloads[0]?.reason, 'db_epoch_mismatch');
      assert.equal(parsed.resetPayloads[0]?.dbEpoch, rotatedEpoch);
      sub.req.emit('close');
    }
  });

  it('eliminates SQLite polling when publishing 30,000 tokens with 0 subscribers while preserving reconnect epoch isolation', async (t) => {
    const { db, store, connect } = createFixture(t, 'sse-scale-zero-subs-');
    const now = Date.now();
    const workers = seedRunningWorkers(db, 30, now);

    // Prime hub once so initialization queries are separated from steady-state 0-sub publishing.
    publishLiveEvent(store, { actorId: workers[0]!, turnId: 'turn-init', kind: 'status', text: 'running', ts: now });

    const epochSpy = t.mock.method(store, 'getDbEpoch');
    const dvSpy = t.mock.method(store, 'getDataVersion');
    const stringifySpy = t.mock.method(JSON, 'stringify');

    const t0 = performance.now();
    for (let i = 0; i < 30_000; i += 1) {
      const actorId = workers[i % workers.length]!;
      publishLiveEvent(store, {
        actorId,
        turnId: `turn-${actorId}`,
        kind: 'token',
        text: `tok-${i} `,
        ts: now + i,
      });
    }
    const publishMs = performance.now() - t0;

    // Measure baseline cost of 30,000 raw PRAGMA data_version calls on the same store for honest apples-to-apples ratio.
    const dvT0 = performance.now();
    for (let i = 0; i < 30_000; i += 1) {
      store.getDataVersion();
    }
    const baselineDvMs = performance.now() - dvT0;

    const zeroSubDvCalls = dvSpy.mock.callCount() - 30_000;
    const zeroSubEpochCalls = epochSpy.mock.callCount();
    const zeroSubStringifyCalls = stringifySpy.mock.callCount();

    t.diagnostic(
      `0-sub 30,000 tokens: publish=${publishMs.toFixed(2)}ms vs 30k raw PRAGMA data_version=${baselineDvMs.toFixed(2)}ms, ` +
        `dvCalls=${zeroSubDvCalls}, dbEpochCalls=${zeroSubEpochCalls}, stringifyCalls=${zeroSubStringifyCalls}`,
    );

    assert.equal(zeroSubDvCalls, 0, `expected 0 PRAGMA data_version queries with 0 subscribers, got ${zeroSubDvCalls}`);
    assert.equal(zeroSubEpochCalls, 0, `expected 0 getDbEpoch() queries with 0 subscribers, got ${zeroSubEpochCalls}`);
    assert.equal(zeroSubStringifyCalls, 0, `expected 0 JSON.stringify calls with 0 subscribers, got ${zeroSubStringifyCalls}`);

    // Epoch safety with 0 subscribers: rotating db_epoch before a subscriber connects must evict old buffered tokens.
    rotateDbEpoch(db, `epoch-zero-sub-rotated-${Date.now()}`);
    const freshSub = await connect({ since: 0, liveBatch: true });
    assert.equal(parseLiveFrames(freshSub.body()).events.length, 0, 'stale pre-rotation tokens must not replay after epoch change');
    freshSub.req.emit('close');
  });

  it('avoids structuredClone overhead in toCompatSyncActions readOnly hot hits while preserving cache isolation', (t) => {
    const { db, store } = createFixture(t, 'sync-compat-hotpath-');
    const now = Date.now();
    db.inTransaction(() => {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, status_line, updated_at)
           VALUES ('root', 'root', 'Root', 'idle', NULL, ?),
                  ('worker-1', 'worker', 'Worker 1', 'held', 'manual hold', ?)`,
        )
        .run(now, now);
      for (let i = 1; i <= 50; i += 1) {
        const issueId = `T${i}`;
        db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
             VALUES (?, ?, ?, ?, 'doing', 2, 'root', ?, ?, ?, '{}')`,
          )
          .run(issueId, i, `Task ${i}`, `Summary paragraph for task ${i}. `.repeat(8), now, now, now);
      }
      for (let seq = 1; seq <= 500; seq += 1) {
        if (seq % 10 === 0) {
          db.appendSyncAction('actor', 'worker-1', 'upsert', { id: 'worker-1', nested: { n: seq } }, now + seq);
        } else if (seq % 2 === 0) {
          const issueId = `T${((seq / 2 - 1) % 50) + 1}`;
          db.appendSyncAction('issue', issueId, 'upsert', { title: `Task ${issueId}`, nested: { n: seq } }, now + seq);
        } else {
          db.appendSyncAction(
            'message',
            `msg-${seq}`,
            'upsert',
            { kind: 'say', senderId: 'root', text: `Message payload ${seq} `.repeat(6) },
            now + seq,
          );
        }
      }
    });

    const page = store.getSync(0, 500);
    assert.equal(page.actions.length, 500);

    // Cold readOnly fill
    const coldT0 = performance.now();
    const coldReadOnly = toCompatSyncActions(store, page.actions, { readOnly: true });
    const coldMs = performance.now() - coldT0;
    assert.equal(coldReadOnly.length, 500);

    // Warm readOnly hits vs JSON.stringify
    const iterations = 10;
    const warmRoT0 = performance.now();
    let warmReadOnly: Array<Record<string, unknown>> = [];
    for (let i = 0; i < iterations; i += 1) {
      warmReadOnly = toCompatSyncActions(store, page.actions, { readOnly: true });
    }
    const warmRoAvgMs = (performance.now() - warmRoT0) / iterations;

    const jsonT0 = performance.now();
    let serialized = '';
    for (let i = 0; i < iterations; i += 1) {
      serialized = JSON.stringify(warmReadOnly);
    }
    const jsonAvgMs = (performance.now() - jsonT0) / iterations;

    // Warm mutable hits (default mode)
    const warmMutT0 = performance.now();
    let warmMutable: Array<Record<string, unknown>> = [];
    for (let i = 0; i < iterations; i += 1) {
      warmMutable = toCompatSyncActions(store, page.actions);
    }
    const warmMutAvgMs = (performance.now() - warmMutT0) / iterations;

    t.diagnostic(
      `toCompatSyncActions (500 actions, ${(Buffer.byteLength(serialized) / 1024).toFixed(1)} KiB): ` +
        `cold=${coldMs.toFixed(2)}ms, warm(readOnly)=${warmRoAvgMs.toFixed(3)}ms, ` +
        `warm(mutable)=${warmMutAvgMs.toFixed(3)}ms, JSON.stringify=${jsonAvgMs.toFixed(3)}ms`,
    );

    assert.equal(JSON.stringify(warmMutable), serialized, 'readOnly and mutable projections must serialize identically');
    assert.ok(
      warmRoAvgMs < jsonAvgMs,
      `expected readOnly hot hit (${warmRoAvgMs.toFixed(3)}ms) to be faster than JSON.stringify (${jsonAvgMs.toFixed(3)}ms)`,
    );

    // Cache immutability guarantee for readOnly callers: attempting mutation must throw in strict mode.
    const roIssue = warmReadOnly.find((a) => a.entityType === 'issue')!;
    const roActor = warmReadOnly.find((a) => a.entityType === 'actor')!;
    assert.equal(Object.isFrozen(roIssue), true);
    assert.equal(Object.isFrozen(roIssue.payload), true);
    assert.equal(Object.isFrozen(roActor), true);
    assert.equal(Object.isFrozen(roActor.payload), true);
    assert.throws(() => {
      (roIssue.payload as Record<string, unknown>).title = 'tampered';
    }, TypeError);

    // Default mutable callers can safely mutate nested fields without corrupting cached projections.
    const mutIssue = warmMutable.find((a) => a.entityType === 'issue')!;
    const mutActor = warmMutable.find((a) => a.entityType === 'actor')!;
    (mutIssue.payload as Record<string, unknown>).title = 'mutated-issue';
    ((mutActor.payload as Record<string, unknown>).runtimeState as Record<string, unknown>).kind = 'mutated-runtime';

    const afterMutation = buildCompatSyncResponse(store, 0, 500, { readOnly: true }) as {
      actions: Array<{ entityType: string; payload: Record<string, unknown> }>;
    };
    assert.notEqual(
      afterMutation.actions.find((a) => a.entityType === 'issue')?.payload.title,
      'mutated-issue',
    );
    assert.equal(
      (afterMutation.actions.find((a) => a.entityType === 'actor')?.payload.runtimeState as { kind?: string })?.kind,
      'held',
    );
  });
});
