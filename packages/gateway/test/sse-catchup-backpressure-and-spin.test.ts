import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import type { RouteContext } from '../src/routes/context.ts';
import {
  DEFAULT_MAX_SSE_BACKPRESSURE_BYTES,
  DEFAULT_SSE_LIVE_SHED_HIGH_WATER_BYTES,
  getSyncResponseCacheStats,
  handleSyncAndSse,
  publishLiveEvent,
  resolveMaxSseBackpressureBytes,
  resolveSseLiveShedHighWaterBytes,
  writeSseChunk,
} from '../src/routes/sync-and-sse.ts';
import { GatewayServer } from '../src/server.ts';
import { sleep } from './helpers/async.ts';
import { FakeSseResponse } from './helpers/http.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function makeRouteCtx(store: GatewayRoStore, dbPath: string): RouteContext {
  const config = loadGatewayConfig({
    stateDbPath: dbPath,
    tracesDir: path.join(path.dirname(dbPath), 'traces'),
    socketPath: path.join(path.dirname(dbPath), 'kernel.sock'),
    host: '127.0.0.1',
    port: 0,
    ssePollMs: 5_000,
    sseHeartbeatMs: 60_000,
  });
  return {
    config,
    store,
    bridge: {} as RouteContext['bridge'],
    auth: new GatewayAuth(config),
    adapters: {} as RouteContext['adapters'],
    startedAt: Date.now(),
    settingsOverlay: new Map(),
    activeSseCloseFns: new Set(),
  };
}

describe('P0 Group 2: SSE catch-up backpressure & zero-progress spin protection', () => {
  it('pauses sync catch-up on backpressure until drain and cleans up drain listener on disconnect', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sse-bp-sync-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      for (let i = 1; i <= 600; i += 1) {
        kdb.appendSyncAction('overview_block', `ov-bp-${i}`, 'upsert', { id: `ov-bp-${i}` }, now + i);
      }
    });

    const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
    const ctx = makeRouteCtx(store, dbPath);

    try {
      // 1. Write index 0 is `: connected`, write index 1 is page 1 (seq 1..500) -> return false (backpressured)
      const req1 = new EventEmitter() as IncomingMessage;
      req1.headers = {};
      const res1 = new FakeSseResponse([1]);

      const handled = await handleSyncAndSse({
        ctx,
        req: req1,
        res: res1 as unknown as ServerResponse,
        method: 'GET',
        url: new URL('http://127.0.0.1/api/sync/stream?since=0'),
        pathname: '/api/sync/stream',
      });
      assert.equal(handled, true);
      assert.equal(res1.chunks.length, 2, 'only connected header + page 1 should be written before drain');

      // Wait multiple ticks — catch-up MUST remain paused while backpressured
      await sleep(40);
      assert.equal(res1.chunks.length, 2, 'must not hammer socket while backpressured before drain');

      // Emit drain -> page 2 (seq 501..600) must now flush
      res1.emit('drain');
      await sleep(30);
      assert.equal(res1.chunks.length, 3, 'page 2 must flush after drain');
      assert.match(res1.chunks[2]!, /id: 600\n/);
      req1.emit('close');

      // 2. Disconnect while waiting for drain MUST remove the catch-up drain listener
      const req2 = new EventEmitter() as IncomingMessage;
      req2.headers = {};
      const res2 = new FakeSseResponse([1]);
      await handleSyncAndSse({
        ctx,
        req: req2,
        res: res2 as unknown as ServerResponse,
        method: 'GET',
        url: new URL('http://127.0.0.1/api/sync/stream?since=0'),
        pathname: '/api/sync/stream',
      });
      assert.equal(res2.chunks.length, 2);
      assert.equal(res2.listenerCount('drain'), 2, 'base drain + catch-up drain listener attached');

      req2.emit('close');
      assert.equal(res2.listenerCount('drain'), 1, 'catch-up drain listener must be removed on cleanup');
      res2.emit('drain');
      await sleep(25);
      assert.equal(res2.chunks.length, 2, 'closed subscriber must not write after late drain');
    } finally {
      for (const closeFn of [...ctx.activeSseCloseFns]) closeFn();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drains queued live frames once in order across repeated backpressure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sse-live-drain-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
    const ctx = makeRouteCtx(store, dbPath);
    const req = new EventEmitter() as IncomingMessage;
    req.headers = {};
    const res = new FakeSseResponse([0, 1]);
    const send = (text: string) => publishLiveEvent(store, { actorId: 'root', kind: 'token', text, ts: Date.now() });
    try {
      await handleSyncAndSse({
        ctx, req, res: res as unknown as ServerResponse, method: 'GET',
        url: new URL('http://127.0.0.1/api/sync/stream'), pathname: '/api/sync/stream',
      });
      send('one');
      send('two');
      res.emit('drain');
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(res.chunks.length, 2);
      send('three');
      assert.equal(res.chunks.length, 2);
      res.emit('drain');
      await new Promise<void>((resolve) => setImmediate(resolve));
      send('four');
      assert.deepEqual(res.chunks.slice(1).map((chunk) => JSON.parse(chunk.split('data: ')[1]!).text),
        ['one', 'two', 'three', 'four']);
    } finally {
      req.emit('close');
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits sync runCatchup cleanly without 100% CPU spin when cursor cannot advance below latestSyncSeq', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sse-nospin-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.appendSyncAction('overview_block', 'ov-1', 'upsert', { id: 'ov-1' }, now);

    const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
    const ctx = makeRouteCtx(store, dbPath);

    try {
      let getSyncCalls = 0;
      store.getLatestSyncSeq = () => 500;
      store.getSync = (() => {
        getSyncCalls += 1;
        return { actions: [], hasMore: false, seq: 500 };
      }) as typeof store.getSync;

      const req = new EventEmitter() as IncomingMessage;
      req.headers = {};
      const res = new FakeSseResponse();

      await handleSyncAndSse({
        ctx,
        req,
        res: res as unknown as ServerResponse,
        method: 'GET',
        url: new URL('http://127.0.0.1/api/sync/stream?since=100'),
        pathname: '/api/sync/stream',
      });

      await sleep(80);
      assert.ok(
        getSyncCalls <= 2,
        `runCatchup must exit immediately on zero cursor progress instead of spinning (getSync called ${getSyncCalls} times)`,
      );

      // Verify subscriber exited catchingUp cleanly so subsequent live events deliver immediately
      const delivered = publishLiveEvent(store, {
        actorId: 'root',
        turnId: 'turn-live-after-nospin',
        kind: 'status',
        text: 'idle',
        ts: now + 100,
      });
      assert.equal(delivered, 1);
      assert.ok(
        res.chunks.some((c) => c.includes('event: live') && c.includes('turn-live-after-nospin')),
        'subscriber must transition out of catchingUp and deliver live frames directly',
      );
      req.emit('close');
    } finally {
      for (const closeFn of [...ctx.activeSseCloseFns]) closeFn();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

class BufferedSseResponse extends EventEmitter {
  readonly chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  writableLength = 0;
  statusCode = 200;
  private readonly socketHighWaterMark: number;
  private readonly autoDrain: boolean;

  constructor(opts: { socketHighWaterMark?: number; autoDrain?: boolean } = {}) {
    super();
    this.socketHighWaterMark = opts.socketHighWaterMark ?? 16 * 1024;
    this.autoDrain = opts.autoDrain ?? false;
  }

  writeHead(status: number): this {
    this.statusCode = status;
    return this;
  }

  flushHeaders(): void {}

  write(chunk: Buffer | string): boolean {
    if (this.destroyed || this.writableEnded) return false;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    this.chunks.push(buf.toString('utf8'));
    if (!this.autoDrain) {
      this.writableLength += buf.byteLength;
    }
    return this.writableLength < this.socketHighWaterMark;
  }

  drainTo(bytes = 0): void {
    this.writableLength = Math.max(0, bytes);
    if (this.writableLength < this.socketHighWaterMark) {
      this.emit('drain');
    }
  }

  end(): this {
    this.writableEnded = true;
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

function makeBackpressureRouteCtx(
  store: GatewayRoStore,
  dbPath: string,
  env: NodeJS.ProcessEnv = {},
  ssePollMs = 20,
): RouteContext {
  const config = loadGatewayConfig({
    stateDbPath: dbPath,
    tracesDir: path.join(path.dirname(dbPath), 'traces'),
    socketPath: path.join(path.dirname(dbPath), 'kernel.sock'),
    host: '127.0.0.1',
    port: 0,
    ssePollMs,
    sseHeartbeatMs: 60_000,
    requireAuth: false,
  });
  return {
    config,
    store,
    bridge: {} as RouteContext['bridge'],
    auth: new GatewayAuth(config),
    adapters: {} as RouteContext['adapters'],
    startedAt: Date.now(),
    settingsOverlay: new Map(),
    activeSseCloseFns: new Set(),
    env,
  };
}

describe('R70 #3: Online SSE live backpressure shedding', () => {
  it('resolves live shed high-water threshold with default, env override, and hard-cap clamping', () => {
    assert.equal(
      resolveSseLiveShedHighWaterBytes(DEFAULT_MAX_SSE_BACKPRESSURE_BYTES, undefined, {}),
      DEFAULT_SSE_LIVE_SHED_HIGH_WATER_BYTES,
    );
    assert.equal(
      resolveSseLiveShedHighWaterBytes(64 * 1024, undefined, {}),
      32 * 1024,
      'default shed watermark must clamp to half of maxBackpressureBytes when hard cap is small',
    );
    assert.equal(
      resolveSseLiveShedHighWaterBytes(DEFAULT_MAX_SSE_BACKPRESSURE_BYTES, undefined, {
        LEAF_SSE_LIVE_SHED_BYTES: '524288',
      }),
      524288,
    );
    assert.equal(
      resolveSseLiveShedHighWaterBytes(128 * 1024, undefined, {
        LEAF_SSE_LIVE_SHED_BYTES: '999999',
      }),
      128 * 1024,
      'env override must not exceed maxBackpressureBytes',
    );
    assert.equal(resolveSseLiveShedHighWaterBytes(DEFAULT_MAX_SSE_BACKPRESSURE_BYTES, 131072, {}), 131072);
    assert.equal(resolveSseLiveShedHighWaterBytes(0, 1024, {}), 0);
  });

  it('queues reply deltas across a blocked socket and drains them before subsequent live events', async () => {
    const dir = makeTmpDir('leaf-live-drain-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
    const ctx = makeBackpressureRouteCtx(store, dbPath);
    const req = new EventEmitter() as IncomingMessage;
    req.headers = {};
    const res = new BufferedSseResponse();
    try {
      await handleSyncAndSse({
        ctx, req, res: res as unknown as ServerResponse, method: 'GET',
        url: new URL('http://127.0.0.1/api/sync/stream?liveBatch=1'), pathname: '/api/sync/stream',
      });
      const send = (text: string) => publishLiveEvent(store, { actorId: 'root', kind: 'token', text, ts: Date.now() });
      send('x'.repeat(DEFAULT_SSE_LIVE_SHED_HIGH_WATER_BYTES));
      const middle = Array.from({ length: 20 }, (_, i) => `[M${i}]`);
      for (const word of middle) send(word);
      await sleep(40);
      assert.ok(!res.chunks.join('').includes('[M0]'));
      res.drainTo();
      send('[end]');
      await sleep(40);
      const replay = res.chunks.filter(chunk => chunk.includes('event: live')).map(chunk => JSON.parse(chunk.split('data: ')[1]!).text);
      assert.deepEqual(replay.slice(1), [middle.join(''), '[end]']);
      assert.equal(getSyncResponseCacheStats(store).droppedLiveFrames, 0);
    } finally {
      req.emit('close');
      store.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sheds online disposable live frames above high-water mark while preserving authoritative sync/live frames and recovering on drain', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r70-sse-live-shed-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      for (let i = 1; i <= 30; i += 1) {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, 'running', ?)`,
          )
          .run(`worker-${i}`, `worker-${i}`, now);
      }
      kdb.appendSyncAction('issue', 'I-R70-INIT', 'upsert', { step: 'init' }, now);
    });

    const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
    const ctx = makeBackpressureRouteCtx(store, dbPath, {}, 15);

    try {
      const slowReq = new EventEmitter() as IncomingMessage;
      slowReq.headers = {};
      const slowRes = new BufferedSseResponse({ autoDrain: false });

      const healthyReq = new EventEmitter() as IncomingMessage;
      healthyReq.headers = {};
      const healthyRes = new BufferedSseResponse({ autoDrain: true });

      const initSeq = store.getLatestSyncSeq();
      await handleSyncAndSse({
        ctx,
        req: slowReq,
        res: slowRes as unknown as ServerResponse,
        method: 'GET',
        url: new URL(`http://127.0.0.1/api/sync/stream?since=${initSeq}`),
        pathname: '/api/sync/stream',
      });
      await handleSyncAndSse({
        ctx,
        req: healthyReq,
        res: healthyRes as unknown as ServerResponse,
        method: 'GET',
        url: new URL(`http://127.0.0.1/api/sync/stream?since=${initSeq}`),
        pathname: '/api/sync/stream',
      });

      // Ensure both subscribers are in online mode (catchingUp === false) and drained initially.
      slowRes.drainTo(0);
      await sleep(10);
      assert.equal(getSyncResponseCacheStats(store).syncSubscribers, 2);
      assert.equal(getSyncResponseCacheStats(store).droppedLiveFrames, 0);

      // Simulate 30 concurrent workers emitting > 5 MiB of disposable live frames (exceeds 4 MiB hard cap if unshed).
      const payload16k = 't'.repeat(16 * 1024);
      const totalDisposableEvents = 360; // ~5.8 MiB raw payload
      const kinds = ['token', 'thinking', 'tool_stdout'] as const;
      for (let i = 0; i < totalDisposableEvents; i += 1) {
        const actorId = `worker-${(i % 30) + 1}`;
        const kind = kinds[i % kinds.length]!;
        const delivered = publishLiveEvent(store, {
          actorId,
          turnId: `turn-${actorId}`,
          kind,
          text: payload16k,
          ts: now + 10 + i,
        });
        assert.ok(delivered >= 1, 'healthy subscriber must always receive live frame');
      }
      // Also verify running-status keepalive is treated as disposable while backpressured.
      const keepaliveDelivered = publishLiveEvent(store, {
        actorId: 'worker-1',
        turnId: 'turn-worker-1',
        kind: 'status',
        text: 'running',
        ts: now + 1000,
      });
      assert.equal(keepaliveDelivered, 1, 'running keepalive should be shed on slow subscriber and delivered to healthy');

      const statsAfterBurst = getSyncResponseCacheStats(store);
      assert.equal(slowRes.destroyed, false, 'slow subscriber must NOT be destroyed by disposable live burst');
      assert.equal(slowRes.writableEnded, false, 'slow subscriber must remain open');
      assert.equal(statsAfterBurst.syncSubscribers, 2, 'both subscribers must remain active');
      assert.ok(
        slowRes.writableLength <= DEFAULT_SSE_LIVE_SHED_HIGH_WATER_BYTES,
        `slow subscriber buffer (${slowRes.writableLength}) must stay <= live shed watermark (${DEFAULT_SSE_LIVE_SHED_HIGH_WATER_BYTES})`,
      );
      assert.ok(
        statsAfterBurst.droppedLiveFrames > 300,
        `expected >300 shed disposable frames, got ${statsAfterBurst.droppedLiveFrames}`,
      );
      // Healthy subscriber must receive every single disposable event (plus keepalive).
      const healthyLiveCount = healthyRes.chunks.filter((c) => c.includes('event: live')).length;
      assert.equal(healthyLiveCount, totalDisposableEvents + 1);

      // Non-disposable live events (tool_start, tool_end, terminal status) MUST still be delivered to slow subscriber.
      const toolStartDelivered = publishLiveEvent(store, {
        actorId: 'worker-1',
        turnId: 'turn-worker-1',
        kind: 'tool_start',
        toolName: 'run_command',
        ts: now + 2000,
      });
      const doneStatusDelivered = publishLiveEvent(store, {
        actorId: 'worker-1',
        turnId: 'turn-worker-1',
        kind: 'status',
        text: 'completed',
        ts: now + 2001,
      });
      assert.equal(toolStartDelivered, 2, 'tool_start must bypass disposable shedding');
      assert.equal(doneStatusDelivered, 2, 'terminal status must bypass disposable shedding');
      assert.ok(slowRes.chunks.some((c) => c.includes('"kind":"tool_start"') && c.includes('run_command')));
      assert.ok(slowRes.chunks.some((c) => c.includes('"kind":"status"') && c.includes('"text":"completed"')));

      // Authoritative event: sync MUST still be delivered to slow subscriber without disconnecting.
      const authSeq = kdb.appendSyncAction('issue', 'I-R70-AUTH', 'upsert', { important: true }, now + 3000);
      const deadline = Date.now() + 2000;
      while (!slowRes.chunks.some((c) => c.includes(`id: ${authSeq}\n`)) && Date.now() < deadline) {
        await sleep(15);
      }
      assert.ok(
        slowRes.chunks.some((c) => c.includes(`id: ${authSeq}\n`) && c.includes('I-R70-AUTH')),
        'authoritative sync frame must be delivered to slow subscriber during disposable shedding',
      );
      assert.equal(slowRes.destroyed, false);

      // Once the slow client drains below watermark, disposable live streaming must resume normally.
      const droppedBeforeDrain = getSyncResponseCacheStats(store).droppedLiveFrames;
      slowRes.drainTo(0);
      const resumedDelivered = publishLiveEvent(store, {
        actorId: 'worker-2',
        turnId: 'turn-worker-2',
        kind: 'token',
        text: 'resumed-after-drain',
        ts: now + 4000,
      });
      assert.equal(resumedDelivered, 2, 'disposable token must deliver again after drain');
      assert.equal(getSyncResponseCacheStats(store).droppedLiveFrames, droppedBeforeDrain);
      assert.ok(slowRes.chunks.some((c) => c.includes('resumed-after-drain')));

      slowReq.emit('close');
      healthyReq.emit('close');
    } finally {
      for (const closeFn of [...ctx.activeSseCloseFns]) closeFn();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still disconnects wedged subscriber when authoritative/non-disposable frames exceed hard backpressure cap', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r70-sse-hardcap-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.appendSyncAction('issue', 'I-HC-0', 'upsert', { ok: true }, now);

    const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
    const ctx = makeBackpressureRouteCtx(
      store,
      dbPath,
      {
        LEAF_SSE_MAX_BACKPRESSURE_BYTES: String(128 * 1024),
        LEAF_SSE_LIVE_SHED_BYTES: String(32 * 1024),
      },
      15,
    );

    try {
      const req = new EventEmitter() as IncomingMessage;
      req.headers = {};
      const res = new BufferedSseResponse({ autoDrain: false });

      await handleSyncAndSse({
        ctx,
        req,
        res: res as unknown as ServerResponse,
        method: 'GET',
        url: new URL(`http://127.0.0.1/api/sync/stream?since=${store.getLatestSyncSeq()}`),
        pathname: '/api/sync/stream',
      });
      res.drainTo(0);

      // Pump 512 KiB of disposable tokens (> 4x hard cap): must shed, NOT disconnect.
      const chunk8k = 'd'.repeat(8 * 1024);
      for (let i = 0; i < 64; i += 1) {
        publishLiveEvent(store, { actorId: 'worker-1', kind: 'token', text: chunk8k, ts: now + i });
      }
      assert.equal(res.destroyed, false, 'disposable tokens alone must not hit hard disconnect cap');
      assert.equal(getSyncResponseCacheStats(store).syncSubscribers, 1);
      assert.ok(getSyncResponseCacheStats(store).droppedLiveFrames > 0);

      // Now pump authoritative sync actions exceeding the 128 KiB hard cap: MUST disconnect.
      const bigSyncPad = 's'.repeat(64 * 1024);
      for (let i = 1; i <= 10 && !res.destroyed; i += 1) {
        kdb.appendSyncAction('issue', `I-HC-${i}`, 'upsert', { pad: bigSyncPad }, now + 1000 + i);
        await sleep(25);
      }
      assert.equal(res.destroyed, true, 'authoritative sync backlog past hard cap must still destroy wedged subscriber');
      assert.equal(getSyncResponseCacheStats(store).syncSubscribers, 0);
    } finally {
      for (const closeFn of [...ctx.activeSseCloseFns]) closeFn();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('end-to-end TCP GatewayServer keeps paused subscriber alive across 30-worker disposable burst and delivers sync on resume', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r70-sse-e2e-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.appendSyncAction('issue', 'I-E2E-0', 'upsert', { step: 0 }, now);

    const prevMaxBp = process.env.LEAF_SSE_MAX_BACKPRESSURE_BYTES;
    const prevShed = process.env.LEAF_SSE_LIVE_SHED_BYTES;
    process.env.LEAF_SSE_MAX_BACKPRESSURE_BYTES = String(512 * 1024);
    process.env.LEAF_SSE_LIVE_SHED_BYTES = String(64 * 1024);

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath: path.join(dir, 'kernel.sock'),
      requireAuth: false,
      ssePollMs: 15,
      sseHeartbeatMs: 30_000,
    });
    const { url, port } = await gw.start();
    const healthyAc = new AbortController();
    let pausedSocket: net.Socket | null = null;

    try {
      const startSeq = gw.store.getLatestSyncSeq();
      const healthyRes = await fetch(`${url}/api/sync/stream?since=${startSeq}`, {
        signal: healthyAc.signal,
      });
      assert.equal(healthyRes.status, 200);

      pausedSocket = net.createConnection({ host: '127.0.0.1', port });
      await new Promise<void>((resolve, reject) => {
        pausedSocket!.once('connect', resolve);
        pausedSocket!.once('error', reject);
      });
      let pausedClosed = false;
      pausedSocket.on('close', () => {
        pausedClosed = true;
      });
      pausedSocket.on('error', () => {});
      pausedSocket.write(
        `GET /api/sync/stream?since=${startSeq} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`,
      );
      await new Promise<void>((resolve) => {
        pausedSocket!.once('data', () => {
          pausedSocket!.pause();
          resolve();
        });
      });

      const reader = healthyRes.body!.getReader();
      const dec = new TextDecoder();
      let healthyLiveFrames = 0;
      const drainHealthy = (async () => {
        let buf = '';
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const blocks = buf.split('\n\n');
            buf = blocks.pop() ?? '';
            for (const block of blocks) {
              if (block.includes('event: live')) healthyLiveFrames += 1;
            }
          }
        } catch {
          // Aborted on cleanup
        }
      })();

      for (let i = 0; i < 40 && getSyncResponseCacheStats(gw.store).syncSubscribers < 2; i += 1) {
        await sleep(15);
      }
      assert.equal(getSyncResponseCacheStats(gw.store).syncSubscribers, 2);

      // Blast > 10 MiB of disposable tool_stdout frames across 30 workers to saturate Linux loopback TCP recv+send buffers
      // and exercise real kernel backpressure on pausedSocket while keeping per-tick burst (32 KiB) below 64 KiB for healthyRes.
      const chunk16k = 'x'.repeat(16 * 1024);
      const totalBurst = 640;
      for (let i = 0; i < totalBurst; i += 1) {
        publishLiveEvent(gw.store, {
          actorId: `worker-${(i % 30) + 1}`,
          turnId: `turn-${i % 30}`,
          kind: 'tool_stdout',
          text: chunk16k,
          ts: now + 100 + i,
        });
        if (i % 2 === 1) await sleep(1);
      }
      await sleep(50);

      const midStats = getSyncResponseCacheStats(gw.store);
      assert.equal(pausedClosed, false, 'paused TCP client must stay connected under disposable live flood');
      assert.equal(midStats.syncSubscribers, 2, 'both subscribers must remain registered');
      assert.ok(midStats.droppedLiveFrames > 0, `expected droppedLiveFrames > 0, got ${midStats.droppedLiveFrames}`);

      // Emit an authoritative sync event and verify the resumed TCP client receives it without reconnecting.
      const finalSeq = kdb.appendSyncAction('issue', 'I-E2E-SURVIVED', 'upsert', { survived: true }, now + 50_000);
      let receivedByPaused = '';
      pausedSocket.on('data', (chunk) => {
        receivedByPaused += chunk.toString('utf8');
      });
      pausedSocket.resume();

      const deadline = Date.now() + 5000;
      while (!receivedByPaused.includes('I-E2E-SURVIVED') && Date.now() < deadline) {
        await sleep(20);
      }
      assert.ok(
        receivedByPaused.includes(`id: ${finalSeq}\n`) && receivedByPaused.includes('I-E2E-SURVIVED'),
        'resumed subscriber must receive authoritative sync event on the original SSE connection',
      );
      assert.equal(pausedClosed, false);

      const healthyDeadline = Date.now() + 5000;
      while (healthyLiveFrames < totalBurst && Date.now() < healthyDeadline) {
        await sleep(20);
      }
      assert.equal(healthyLiveFrames, totalBurst, 'healthy subscriber must receive all live frames');

      healthyAc.abort();
      await drainHealthy;
    } finally {
      if (prevMaxBp === undefined) delete process.env.LEAF_SSE_MAX_BACKPRESSURE_BYTES;
      else process.env.LEAF_SSE_MAX_BACKPRESSURE_BYTES = prevMaxBp;
      if (prevShed === undefined) delete process.env.LEAF_SSE_LIVE_SHED_BYTES;
      else process.env.LEAF_SSE_LIVE_SHED_BYTES = prevShed;
      pausedSocket?.destroy();
      healthyAc.abort();
      await gw.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 8 C-3: Pre-serialized sync caches & SSE fan-out', () => {
  it('caches /api/sync and /api/feed responses per data_version and fans out shared SSE frames', async () => {
    const dir = makeTmpDir('leaf-w8c3-sse-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'root', NULL, NULL, 'idle', 'test-model', '.', -1, 0, ?)`,
        )
        .run(now);
      kdb.appendSyncAction('issue', 'I1', 'upsert', { step: 1 }, now);
    });

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath: path.join(dir, 'kernel.sock'),
      requireAuth: false,
      ssePollMs: 15,
      sseHeartbeatMs: 30_000,
    });
    const { url } = await gw.start();
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    try {
      // 1. Pre-serialized /api/sync and /api/feed cache hit + invalidation
      const r1 = await fetch(`${url}/api/sync?since=0&limit=50`);
      assert.equal(r1.status, 200);
      const body1 = (await r1.json()) as { actions: Array<{ seq: number; entityId: string }> };
      assert.equal(body1.actions.length, 1);

      const r1Cached = await fetch(`${url}/api/sync?since=0&limit=50`);
      assert.equal(r1Cached.status, 200);
      assert.deepEqual(await r1Cached.json(), body1);
      assert.ok(getSyncResponseCacheStats(gw.store).entries >= 1);

      // 2. Open two concurrent /api/sync/stream subscribers at the same cursor
      const startSeq = body1.actions[0]!.seq;
      const [sse1, sse2] = await Promise.all([
        fetch(`${url}/api/sync/stream?since=${startSeq}`, { signal: ac1.signal }),
        fetch(`${url}/api/sync/stream?since=${startSeq}`, { signal: ac2.signal }),
      ]);
      assert.equal(sse1.status, 200);
      assert.equal(sse2.status, 200);

      const readUntilSeq = async (res: Response, targetSeq: number): Promise<number[]> => {
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const seqs: number[] = [];
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            const parsed = JSON.parse(dataLine.slice(6)) as { seq: number };
            seqs.push(parsed.seq);
            if (parsed.seq >= targetSeq) {
              reader.releaseLock();
              return seqs;
            }
          }
        }
        reader.releaseLock();
        return seqs;
      };

      // Write a new sync action and verify both subscribers receive it + /api/sync cache invalidates
      const seq2 = kdb.appendSyncAction('issue', 'I2', 'upsert', { step: 2 }, now + 100);
      const [got1, got2] = await Promise.all([
        readUntilSeq(sse1, seq2),
        readUntilSeq(sse2, seq2),
      ]);
      assert.ok(got1.includes(seq2), `sub1 missed seq ${seq2}: ${JSON.stringify(got1)}`);
      assert.ok(got2.includes(seq2), `sub2 missed seq ${seq2}: ${JSON.stringify(got2)}`);
      assert.ok(getSyncResponseCacheStats(gw.store).syncFrameEntries >= 1);

      const r2 = await fetch(`${url}/api/sync?since=0&limit=50`);
      const body2 = (await r2.json()) as { actions: Array<{ seq: number; entityId: string }> };
      assert.equal(body2.actions.length, 2);
      assert.equal(body2.actions[1]!.entityId, 'I2');
    } finally {
      ac1.abort();
      ac2.abort();
      await gw.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-3 regression: disconnects stalled/backpressured SSE subscriber while healthy subscribers keep receiving frames', async () => {
    // 1. Unit-level check of writeSseChunk backpressure circuit breaker & env override
    assert.equal(resolveMaxSseBackpressureBytes(undefined, { LEAF_SSE_MAX_BACKPRESSURE_BYTES: '8192' }), 8192);
    let slowCleaned = 0;
    let slowDestroyed = 0;
    const mockSlowRes = {
      destroyed: false,
      writableEnded: false,
      writableLength: 4097,
      write: () => false,
      end: () => {
        mockSlowRes.writableEnded = true;
      },
      destroy: () => {
        slowDestroyed += 1;
        mockSlowRes.destroyed = true;
      },
    };
    const slowSub = {
      res: mockSlowRes as unknown as ServerResponse,
      closed: false,
      backpressured: false,
      maxBackpressureBytes: 4096,
      cleanup: () => {
        slowCleaned += 1;
        slowSub.closed = true;
      },
    };
    assert.equal(writeSseChunk(slowSub, 'data: {}\n\n'), false);
    assert.equal(slowSub.closed, true);
    assert.equal(slowCleaned, 1);
    assert.equal(slowDestroyed, 1);

    // Persistent backpressure (already backpressured, write returns false, and writableLength exceeds threshold)
    let postCleaned = 0;
    let postDestroyed = 0;
    const mockPostRes = {
      destroyed: false,
      writableEnded: false,
      writableLength: 2048,
      write: () => {
        mockPostRes.writableLength = 5000;
        return false;
      },
      end: () => {
        mockPostRes.writableEnded = true;
      },
      destroy: () => {
        postDestroyed += 1;
        mockPostRes.destroyed = true;
      },
    };
    const postSub = {
      res: mockPostRes as unknown as ServerResponse,
      closed: false,
      backpressured: true,
      maxBackpressureBytes: 4096,
      cleanup: () => {
        postCleaned += 1;
        postSub.closed = true;
      },
    };
    assert.equal(writeSseChunk(postSub, 'data: {"big":true}\n\n'), false);
    assert.equal(postSub.closed, true);
    assert.equal(postSub.backpressured, true);
    assert.equal(postCleaned, 1);
    assert.equal(postDestroyed, 1);

    // 2. End-to-end check with real GatewayServer: stalled TCP subscriber vs healthy fetch subscriber
    const dir = makeTmpDir('leaf-w8c3-sse-bp-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'root', NULL, NULL, 'idle', 'test-model', '.', -1, 0, ?)`,
        )
        .run(now);
      kdb.appendSyncAction('issue', 'I0', 'upsert', { step: 0 }, now);
    });

    const prevBackpressureEnv = process.env.LEAF_SSE_MAX_BACKPRESSURE_BYTES;
    process.env.LEAF_SSE_MAX_BACKPRESSURE_BYTES = '4096';
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath: path.join(dir, 'kernel.sock'),
      requireAuth: false,
      ssePollMs: 15,
      sseHeartbeatMs: 30_000,
    });
    const { url, port } = await gw.start();
    const healthyAc = new AbortController();
    let stalledSocket: net.Socket | null = null;

    try {
      const startSeq = (await (await fetch(`${url}/api/sync?since=0&limit=10`)).json() as {
        actions: Array<{ seq: number }>;
      }).actions[0]!.seq;

      // Connect a healthy SSE subscriber
      const healthyRes = await fetch(`${url}/api/sync/stream?since=${startSeq}`, {
        signal: healthyAc.signal,
      });
      assert.equal(healthyRes.status, 200);

      // Connect a stalled raw TCP subscriber that pauses reading immediately after subscribing
      stalledSocket = net.createConnection({ host: '127.0.0.1', port });
      await new Promise<void>((resolve, reject) => {
        stalledSocket!.once('connect', resolve);
        stalledSocket!.once('error', reject);
      });
      let stalledClosed = false;
      const stalledClosedPromise = new Promise<void>((resolve) => {
        stalledSocket!.once('close', () => {
          stalledClosed = true;
          resolve();
        });
      });
      stalledSocket.on('error', () => {
        // ECONNRESET expected when server destroys stalled connection
      });
      stalledSocket.write(
        `GET /api/sync/stream?since=${startSeq} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`,
      );
      // Wait for initial response bytes then pause socket so kernel recv buffer fills up
      await new Promise<void>((resolve) => {
        stalledSocket!.once('data', () => {
          stalledSocket!.pause();
          resolve();
        });
      });

      // Pump large sync payloads while draining healthy subscriber in parallel
      const healthySeqs: number[] = [];
      const reader = healthyRes.body!.getReader();
      const dec = new TextDecoder();
      let drainBuf = '';
      const drainHealthy = (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            drainBuf += dec.decode(value, { stream: true });
            const frames = drainBuf.split('\n\n');
            drainBuf = frames.pop() ?? '';
            for (const frame of frames) {
              const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
              if (!dataLine) continue;
              const parsed = JSON.parse(dataLine.slice(6)) as { seq: number };
              healthySeqs.push(parsed.seq);
            }
          }
        } catch {
          // Aborted on cleanup
        }
      })();

      const bigPayload = 'x'.repeat(256 * 1024);
      assert.equal(getSyncResponseCacheStats(gw.store).syncSubscribers, 2);

      let lastSeq = startSeq;
      for (let i = 1; i <= 60 && getSyncResponseCacheStats(gw.store).syncSubscribers > 1; i += 1) {
        lastSeq = kdb.appendSyncAction('issue', `BP-${i}`, 'upsert', { pad: bigPayload }, now + i);
        await new Promise((r) => setTimeout(r, 20));
      }

      // Server-side circuit breaker must have evicted the stalled subscriber while keeping the healthy one
      assert.equal(
        getSyncResponseCacheStats(gw.store).syncSubscribers,
        1,
        'Expected stalled SSE subscriber to be evicted by backpressure circuit breaker',
      );

      // Resume paused client socket so Node drains any buffered bytes and observes the server-initiated close
      stalledSocket.resume();
      await Promise.race([
        stalledClosedPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Expected stalled SSE socket to close after server destroy')), 5000),
        ),
      ]);
      assert.equal(stalledClosed, true);

      // Push one more action after stalled disconnect and verify healthy subscriber still receives it
      const finalSeq = kdb.appendSyncAction('issue', 'BP-FINAL', 'upsert', { ok: true }, now + 10_000);
      const waitDeadline = Date.now() + 5000;
      while (!healthySeqs.includes(finalSeq) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(
        healthySeqs.includes(finalSeq),
        `Healthy subscriber should still receive finalSeq=${finalSeq} (lastSeq=${lastSeq}, got=${healthySeqs.length} frames)`,
      );

      healthyAc.abort();
      await drainHealthy;
    } finally {
      if (prevBackpressureEnv === undefined) delete process.env.LEAF_SSE_MAX_BACKPRESSURE_BYTES;
      else process.env.LEAF_SSE_MAX_BACKPRESSURE_BYTES = prevBackpressureEnv;
      stalledSocket?.destroy();
      healthyAc.abort();
      await gw.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
