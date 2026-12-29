import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { openKernelDb } from '../../kernel/src/index.ts';
import { GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import type { RouteContext } from '../src/routes/context.ts';
import { getSyncResponseCacheStats, handleSyncAndSse, MAX_SSE_CACHE_BYTES, MAX_SYNC_BATCH_BYTES, publishLiveEvent, RELEASE_CANARY_ACTOR_ID, SSE_DRAIN_TIMEOUT_MS } from '../src/routes/sync-and-sse.ts';
import { sleep } from './helpers/async.ts';
import { FakeSseResponse } from './helpers/http.ts';
import { makeTmpEnv } from './helpers/tmp.ts';

describe("Negotiated live burst coalescing and byte budgets", () => {
  function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
    const { dir, dbPath, tracesDir } = makeTmpEnv('sse-budget-');
    const db = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    const config = loadGatewayConfig({
      stateDbPath: dbPath, tracesDir, socketPath: path.join(dir, 'kernel.sock'),
      ssePollMs: 60_000, sseHeartbeatMs: 60_000, requireAuth: false,
    });
    const ctx: RouteContext = {
      config, store, env, auth: new GatewayAuth(config), activeSseCloseFns: new Set(),
      bridge: {} as RouteContext['bridge'], adapters: {} as RouteContext['adapters'],
      startedAt: Date.now(), settingsOverlay: new Map(),
    };
    t.after(() => {
      for (const close of ctx.activeSseCloseFns) close();
      store.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    async function connect(since = 0, pause: number[] = [], pending = 0, opts: { batch?: string; liveBatch?: string; lastId?: number } = {}) {
      const req = new EventEmitter() as IncomingMessage;
      req.headers = opts.lastId ? { 'last-event-id': String(opts.lastId) } : {};
      const res = new FakeSseResponse(pause);
      res.writableLength = pending;
      const chunks: Buffer[] = [];
      const write = res.write.bind(res);
      // Preserve the actual bytes even if a write splits a UTF-8 code point.
      res.write = (chunk) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        return write(chunk);
      };
      const url = new URL('/api/sync/stream?since=' + since, 'http://localhost');
      if (opts.batch) url.searchParams.set('batch', opts.batch);
      if (opts.liveBatch) url.searchParams.set('liveBatch', opts.liveBatch);
      await handleSyncAndSse({ ctx, req, res: res as unknown as ServerResponse, method: 'GET', url, pathname: url.pathname });
      const body = () => Buffer.concat(chunks.slice(1)).toString('utf8');
      const ids = () => Array.from(body().matchAll(/^id: (\d+)$/gm), (match) => Number(match[1]));
      return { req, res, chunks, body, ids };
    }
    return { ctx, db, store, connect, stats: () => getSyncResponseCacheStats(store) };
  }

  async function until(sent: () => boolean) {
    for (let i = 0; i < 100 && !sent(); i++) await nextTurn();
    assert.ok(sent(), 'catch-up did not finish');
  }

  function syncEvents(body: string) {
    return body.trimEnd().split('\n\n').map(block => {
      const [id, event, data] = block.split('\n');
      const parsed = JSON.parse(data!.slice('data: '.length));
      const actions: { seq: number; payload: { text: string } }[] = Array.isArray(parsed) ? parsed : [parsed];
      assert.equal(event, actions.length > 1 ? 'event: sync_batch' : 'event: sync');
      assert.equal(id, 'id: ' + actions.at(-1)!.seq);
      assert.ok(actions.every((a, i) => a.seq === actions[0]!.seq + i));
      return actions;
    });
  }

  it('coalesces only negotiated live bursts, preserving filtered gaps and Last-Event-ID replay', async (t) => {
    const { db, ctx, connect } = fixture(t);
    ctx.config.ssePollMs = 50;
    t.mock.timers.enable({ apis: ['setInterval'] });
    const legacy = await connect();
    const batched = await connect(0, [], 0, { batch: '1' });
    db.inTransaction(() => {
      for (let i = 1; i <= 504; i++) {
        if (i === 502) db.appendSyncAction('actor', RELEASE_CANARY_ACTOR_ID, 'upsert', {});
        else db.appendSyncAction('message', 'm' + i, 'upsert', { kind: 'say', text: '消息 ' + i });
      }
    });
    t.mock.timers.tick(50);
    await until(() => batched.body().includes('id: 504\n'));
    const batches = syncEvents(batched.body());
    assert.deepEqual(batched.ids(), [500, 501, 504]);
    assert.deepEqual(batches.map(a => a.length), [500, 1, 2]);
    assert.equal(legacy.ids().length, 503);
    assert.doesNotMatch(legacy.body(), /event: sync_batch/);
    assert.deepEqual(batches.flat(), syncEvents(legacy.body()).flat());
    const replay = await connect(0, [], 0, { batch: '1', lastId: 500 });
    assert.deepEqual(syncEvents(replay.body()), batches.slice(1));
    assert.deepEqual((await connect(500, [], 0, { batch: '0' })).ids(), [501, 503, 504]);
  });

  it('sends idle deltas immediately and coalesces cross-worker bursts until the end of the 16 ms subscriber window', async t => {
    const { store, connect } = fixture(t);
    const { body } = await connect(0, [], 0, { liveBatch: '1' });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const send = (actorId: string, text: string) => publishLiveEvent(store, {
      actorId, turnId: 'turn', ts: Date.now(), kind: 'token', text,
    });
    // First delta after subscriber silence flushes immediately (0 ms latency).
    send('root', 'first');
    assert.match(body(), /"text":"first"/);
    // Subsequent deltas across any actor within the 16 ms subscriber window coalesce into one live_batch.
    send('other', 'independent');
    assert.doesNotMatch(body(), /independent/);
    t.mock.timers.tick(9);
    send('root', 'second');
    send('root', 'third');
    t.mock.timers.tick(6);
    assert.doesNotMatch(body(), /second/);
    t.mock.timers.tick(1);
    assert.match(body(), /event: live_batch\n/);
    assert.match(body(), /"text":"independent"/);
    assert.match(body(), /"text":"secondthird"/);
    // After >= 16 ms of subscriber silence, the next delta flushes immediately again.
    t.mock.timers.tick(16);
    send('root', 'again');
    assert.match(body(), /"text":"again"/);
  });

  it('coalesces 36 concurrent workers streaming at 40 Hz with >90% frame reduction and zero lost deltas', async t => {
    const { store, connect } = fixture(t);
    const { body, chunks } = await connect(0, [], 0, { liveBatch: '1' });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const workers = 36;
    const deltasPerWorker = 20;
    const totalDeltas = workers * deltasPerWorker;
    const chunksBefore = chunks.length;

    // 36 workers each streaming at 40 Hz (25 ms per actor), staggered ~0.7 ms apart (~500 ms total).
    // With per-actor flush tracking this produced 0 live_batch frames (720 unbatched writes);
    // with per-subscriber flush tracking, >90% coalesce into 16 ms live_batch frames.
    const schedule: Array<{ atMs: number; actorId: string; seq: number }> = [];
    for (let w = 0; w < workers; w++) {
      const offsetMs = Math.floor((w * 25) / workers);
      for (let d = 0; d < deltasPerWorker; d++) {
        schedule.push({ atMs: offsetMs + d * 25, actorId: `w-${w}`, seq: d });
      }
    }
    schedule.sort((a, b) => a.atMs - b.atMs || a.actorId.localeCompare(b.actorId));

    let clock = 0;
    for (const item of schedule) {
      if (item.atMs > clock) {
        t.mock.timers.tick(item.atMs - clock);
        clock = item.atMs;
      }
      publishLiveEvent(store, {
        actorId: item.actorId,
        turnId: `turn-${item.actorId}`,
        ts: Date.now(),
        kind: 'token',
        text: `[${item.actorId}:${item.seq}]`,
      });
    }
    t.mock.timers.tick(20);

    const writtenChunks = chunks.length - chunksBefore;
    const rawBody = body();
    const liveBatchFrames = (rawBody.match(/event: live_batch\n/g) ?? []).length;
    const singleLiveFrames = (rawBody.match(/event: live\n/g) ?? []).length;
    const totalFrames = liveBatchFrames + singleLiveFrames;
    const coalescingPct = ((totalDeltas - totalFrames) / totalDeltas) * 100;

    assert.ok(liveBatchFrames >= 20, `expected >= 20 live_batch frames, got ${liveBatchFrames}`);
    assert.ok(coalescingPct > 90, `expected >90% coalescing at 36x40Hz, got ${coalescingPct.toFixed(1)}% (${totalFrames} frames / ${totalDeltas} deltas, ${writtenChunks} chunks)`);

    // Reassemble every worker's stream and verify zero dropped or reordered deltas.
    const reassembled = new Map<string, string>();
    for (const block of rawBody.split('\n\n')) {
      if (block.startsWith('event: live_batch\ndata: ')) {
        const arr = JSON.parse(block.slice('event: live_batch\ndata: '.length)) as Array<{ actorId: string; text?: string }>;
        for (const ev of arr) {
          reassembled.set(ev.actorId, (reassembled.get(ev.actorId) ?? '') + (ev.text ?? ''));
        }
      } else if (block.startsWith('event: live\ndata: ')) {
        const ev = JSON.parse(block.slice('event: live\ndata: '.length)) as { actorId: string; text?: string };
        reassembled.set(ev.actorId, (reassembled.get(ev.actorId) ?? '') + (ev.text ?? ''));
      }
    }
    for (let w = 0; w < workers; w++) {
      const actorId = `w-${w}`;
      const expected = Array.from({ length: deltasPerWorker }, (_, d) => `[${actorId}:${d}]`).join('');
      assert.equal(reassembled.get(actorId), expected, `mismatch for ${actorId}`);
    }
  });

  it('carries the replay chunk boundary and text offsets into a mid-turn batch', async t => {
    const { db, store, connect } = fixture(t);
    db.raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root','root','root','running',1)");
    const send = (text: string) => publishLiveEvent(store, {
      actorId: 'root', turnId: 'turn', ts: Date.now(), kind: 'token', text,
      meta: { liveChunkStart: -1, liveTextEnd: 123, liveSeqStart: -2 },
    });
    const word = '🌱'.repeat(50);
    for (let i = 0; i < 600; i++) send(word);
    const { body } = await connect(0, [], 0, { liveBatch: '1' });
    send(word);
    assert.match(body(), /"liveSeq":601/);
    for (let i = 1; i < 100; i++) send(word);
    publishLiveEvent(store, { actorId: 'root', turnId: 'turn', kind: 'tool_start', ts: Date.now() });
    const line = body().split('event: live_batch\ndata: ')[1]?.split('\n')[0];
    assert.ok(line);
    const batch = JSON.parse(line);
    assert.deepEqual(batch.map((e: { liveSeq: number; text: string; meta: object }) => [e.liveSeq, e.text.length, e.meta]), [
      [655, 5400, { liveSeqStart: 602, liveChunkStart: 1, liveTextEnd: 65500 }],
      [700, 4500, { liveSeqStart: 656, liveChunkStart: 656, liveTextEnd: 70000 }],
    ]);
    const replay = await connect(0, [], 0, { liveBatch: '1' });
    const frames = replay.body().split('event: live\ndata: ').slice(1).map(row => JSON.parse(row.split('\n')[0]!));
    assert.deepEqual(frames.slice(0, 2).map(e => [e.liveSeq, e.text.length, e.meta]), [
      [655, 65500, { liveSeqStart: 1, liveChunkStart: 1, liveTextEnd: 65500 }],
      [700, 4500, { liveSeqStart: 656, liveChunkStart: 656, liveTextEnd: 70000 }],
    ]);
  });

  it('sends a heartbeat between catch-up pages but never inside a split event', async t => {
    const { db, ctx, connect } = fixture(t);
    ctx.config.sseHeartbeatMs = 100;
    t.mock.timers.enable({ apis: ['setInterval'] });
    const text = 'z'.repeat(100_000);
    for (let i = 1; i <= 3; i++) db.appendSyncAction('message', 'm' + i, 'upsert', { kind: 'say', text: i === 3 ? text.repeat(3) : text });
    const { body, ids, chunks } = await connect(0, [], 0, { batch: '1', liveBatch: '1' });
    assert.deepEqual(ids(), [1]);
    t.mock.timers.tick(100);
    assert.match(body(), /\n\n: ping .*\nevent: ping\n/);
    await until(() => ids().includes(3));
    assert.ok(!body().endsWith('\n\n'));
    const before = chunks.length;
    t.mock.timers.tick(100);
    assert.equal(chunks.length, before);
    await until(() => body().endsWith('\n\n'));
    const events = body().trimEnd().split('\n\n').filter(block => block.startsWith('id: '));
    assert.deepEqual(syncEvents(events.join('\n\n')).flat().map(a => a.payload.text), [text, text, text.repeat(3)]);
  });

  it('caps batch UTF-8 bytes, respects drain and sends an oversized action as one sync event', async (t) => {
    const { db, connect } = fixture(t);
    const text = '界'.repeat(110_000);
    for (let i = 1; i <= 9; i++) {
      db.appendSyncAction('message', 'm' + i, 'upsert', { kind: 'say', text: i === 4 ? text.repeat(4) : text });
    }
    const { res, chunks, body, ids } = await connect(0, [1], 0, { batch: '1' });
    await nextTurn();
    assert.deepEqual(ids(), [3]);
    res.emit('drain');
    await until(() => res.chunks.at(-1)?.includes('id: 9\n') === true);
    assert.ok(chunks.every(chunk => chunk.length <= MAX_SYNC_BATCH_BYTES));
    assert.ok(body().split('\n\n').every(block => !block.includes('event: sync_batch') || Buffer.byteLength(block) + 2 <= MAX_SYNC_BATCH_BYTES));
    const events = syncEvents(body());
    assert.deepEqual(events.flat().map(a => a.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(events[1]!.map(a => a.seq), [4]);
    assert.equal(events[1]![0]!.payload.text, text.repeat(4));
  });

  it('caps a 500-message page by bytes, pauses at batch boundaries and evicts both caches by UTF-8 size', async (t) => {
    const { db, store, connect, stats } = fixture(t);
    const text = '界'.repeat(3700);
    db.inTransaction(() => {
      for (let i = 1; i <= 500; i++) db.appendSyncAction('message', 'm' + i, 'upsert', { kind: 'say', text });
    });
    const { res, req, chunks, body, ids } = await connect(0, [1, 2]);
    await nextTurn();
    assert.equal(chunks.length, 2);
    const first = ids();
    assert.ok(first.length > 1 && first.length < 500);
    res.emit('drain');
    await nextTurn();
    assert.equal(chunks.length, 3);
    assert.equal(ids()[first.length], first.length + 1);
    res.emit('drain');
    await until(() => res.chunks.at(-1)?.includes('id: 500\n') === true);
    req.emit('close');

    assert.deepEqual(ids(), Array.from({ length: 500 }, (_, i) => i + 1));
    assert.ok(Buffer.byteLength(body()) > 5 * 1024 * 1024);
    assert.ok(chunks.slice(1).every((chunk) => chunk.length <= MAX_SYNC_BATCH_BYTES));
    const cached = stats();
    assert.equal(cached.syncSubscribers, 0);
    const frames = body().split('\n\n').slice(0, -1).map((frame) => Buffer.byteLength(frame) + 2);
    const actions = store.getSync(0, 500).actions.map((action) => Buffer.byteLength(JSON.stringify(action)));
    function checkSuffix(sizes: number[], count: number, bytes: number) {
      assert.ok(count > 0 && count < sizes.length);
      assert.equal(bytes, sizes.slice(-count).reduce((a, b) => a + b, 0));
      assert.ok(bytes <= MAX_SSE_CACHE_BYTES && bytes + sizes.at(-count - 1)! > MAX_SSE_CACHE_BYTES);
    }
    checkSuffix(frames, cached.syncFrameEntries, cached.syncFrameBytes);
    checkSuffix(actions, cached.recentSyncActionEntries, cached.recentSyncActionBytes);

    const reads = t.mock.method(store, 'getSync');
    const start = 500 - cached.recentSyncActionEntries;
    const hit = await connect(start);
    await until(() => hit.res.chunks.at(-1)?.includes('id: 500\n') === true);
    assert.equal(reads.mock.callCount(), 0);
    const miss = await connect(start - 1);
    await until(() => miss.res.chunks.at(-1)?.includes('id: 500\n') === true);
    assert.deepEqual(reads.mock.calls.map((c) => c.arguments[0]), [start - 1]);
    assert.deepEqual(miss.ids(), [start, ...hit.ids()]);
  });

  it('skips an oversized action, replays its missing prefix and finishes a split event before queued live data', async (t) => {
    const { db, store, connect, stats } = fixture(t);
    const text = '流'.repeat(Math.ceil(MAX_SSE_CACHE_BYTES / 3));
    db.appendSyncAction('message', 'm1', 'upsert', { kind: 'say', text: 'first' });
    db.appendSyncAction('actor', RELEASE_CANARY_ACTOR_ID, 'upsert', {});
    db.appendSyncAction('message', 'm3', 'upsert', { kind: 'say', text });
    db.appendSyncAction('message', 'm4', 'upsert', { kind: 'say', text: 'last' });
    const { res, req, chunks, body, ids } = await connect(0, [2]);
    await until(() => chunks.length === 3);
    assert.equal(chunks[2]!.length, MAX_SYNC_BATCH_BYTES);
    publishLiveEvent(store, { actorId: 'root', kind: 'status', text: 'idle', ts: Date.now() });
    await nextTurn();
    assert.equal(chunks.length, 3);
    res.emit('drain');
    await until(() => res.chunks.at(-1)?.includes('event: live') === true);
    req.emit('close');
    assert.deepEqual(ids(), [1, 3, 4]);
    assert.ok(chunks.every((chunk) => chunk.length <= MAX_SYNC_BATCH_BYTES));
    const data = body().split('\n\n').slice(0, -1).map((frame) => JSON.parse(frame.split('data: ')[1]!));
    assert.equal(data[1].payload.text, text);
    assert.equal(data[2].payload.text, 'last');
    assert.equal(data[3].text, 'idle');
    assert.equal(stats().recentSyncActionEntries, 1);
    assert.equal(stats().syncFrameEntries, 3); // first, filtered (empty), last
    assert.equal(stats().syncFrameBytes, chunks[1]!.length + chunks.at(-2)!.length);
    const reads = t.mock.method(store, 'getSync');
    assert.deepEqual((await connect(3)).ids(), [4]);
    assert.equal(reads.mock.callCount(), 0);
    const replay = await connect(1);
    await until(() => replay.res.chunks.at(-1)?.includes('id: 4\n') === true);
    assert.deepEqual(replay.ids(), [3, 4]);
    assert.deepEqual(reads.mock.calls.map((c) => c.arguments[0]), [1]);
  });

  it('replaces a mutable frame at the same seq without double charging and clears accounting on rollback', async (t) => {
    const { db, connect, stats } = fixture(t);
    db.raw.exec(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root','root','root','idle',1);
      INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
      VALUES ('m', 'root', 'assistant', 'say', 'initial', 1, '{}')`);
    db.appendSyncAction('message', 'm', 'upsert', {});
    const update = db.raw.prepare('UPDATE messages_meta SET summary = ? WHERE id = ?');
    for (const summary of ['initial', '新'.repeat(1000), 'x'.repeat(MAX_SSE_CACHE_BYTES), 'small']) {
      update.run(summary, 'm');
      const { body, req, res } = await connect();
      await until(() => res.chunks.at(-1)?.endsWith('\n\n') === true);
      req.emit('close');
      assert.ok(body().includes(summary));
      const bytes = Buffer.byteLength(body());
      assert.equal(stats().syncFrameBytes, bytes > MAX_SSE_CACHE_BYTES ? 0 : bytes);
      assert.equal(stats().syncFrameEntries, bytes > MAX_SSE_CACHE_BYTES ? 0 : 1);
    }
    db.raw.exec('DELETE FROM sync_actions');
    await connect();
    assert.equal(stats().syncFrameBytes, 0);
    assert.equal(stats().recentSyncActionBytes, 0);
  });

  it('bounds repeated reads when the first page evicts most of its own actions', async (t) => {
    const { db, store, connect } = fixture(t);
    const text = 'z'.repeat(200 * 1024);
    db.inTransaction(() => {
      for (let i = 1; i <= 64; i++) db.appendSyncAction('message', 'm' + i, 'upsert', { kind: 'say', text });
    });
    let rows = 0;
    const read = store.getSync.bind(store);
    store.getSync = (since, limit) => {
      const page = read(since, limit);
      rows += page.actions.length;
      return page;
    };
    const { res, ids } = await connect();
    await until(() => res.chunks.at(-1)?.includes('id: 64\n') === true);
    assert.deepEqual(ids(), Array.from({ length: 64 }, (_, i) => i + 1));
    assert.ok(rows <= 3 * 64, 'each small write must not reread the whole remaining prefix');
  });

  it('observes progress, cancels old deadlines on drain and gives each new wait a full interval', async (t) => {
    const { db, connect, stats } = fixture(t, { LEAF_SSE_MAX_BACKPRESSURE_BYTES: '4096' });
    for (let i = 1; i <= 3; i++) db.appendSyncAction('message', 'm' + i, 'upsert', { kind: 'say', text: 'a'.repeat(3000) });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { res, chunks, ids } = await connect(0, [1, 2], 3000);
    res.writableLength = 1500;
    t.mock.timers.tick(SSE_DRAIN_TIMEOUT_MS);
    assert.equal(stats().syncSubscribers, 1);
    assert.deepEqual(ids(), [1]);
    t.mock.timers.tick(SSE_DRAIN_TIMEOUT_MS - 1);
    res.emit('drain');
    await nextTurn();
    t.mock.timers.tick(SSE_DRAIN_TIMEOUT_MS - 1);
    assert.deepEqual(ids(), [1, 2]);
    assert.equal(res.destroyed, false);
    res.emit('drain');
    await nextTurn();
    t.mock.timers.tick(SSE_DRAIN_TIMEOUT_MS * 2);
    assert.deepEqual(ids(), [1, 2, 3]);
    assert.ok(chunks.every((c) => c.length <= 4096));
    assert.equal(stats().syncSubscribers, 1);
  });

  it('evicts only the stalled sync subscriber, releases its shared slot and ignores late drain', async (t) => {
    const { db, ctx, connect, stats } = fixture(t, { LEAF_SSE_MAX_CONNECTIONS: '2' });
    db.appendSyncAction('message', 'm', 'upsert', { kind: 'say', text: 'x'.repeat(MAX_SYNC_BATCH_BYTES) });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stalled = await connect(0, [1]);
    const healthy = await connect(1);
    t.mock.timers.tick(SSE_DRAIN_TIMEOUT_MS - 1);
    assert.equal(ctx.activeSseCloseFns.size, 2);
    t.mock.timers.tick(1);
    assert.equal(ctx.activeSseCloseFns.size, 1);
    assert.equal(stats().syncSubscribers, 1);
    assert.equal(stalled.res.destroyed, true);
    assert.equal(healthy.res.destroyed, false);
    stalled.res.emit('drain');
    await nextTurn();
    assert.equal(stalled.chunks.length, 2);
    const replacement = await connect(0, [1]);
    assert.equal(stats().syncSubscribers, 2);
    t.mock.timers.tick(SSE_DRAIN_TIMEOUT_MS);
    assert.equal(replacement.res.destroyed, true);
    assert.equal(stats().syncSubscribers, 1);
    assert.equal(ctx.activeSseCloseFns.size, 1);
  });

  it('cancels the drain wait on response close and explicit shutdown', async (t) => {
    const { ctx, connect, stats } = fixture(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = await connect(0, [0]);
    const second = await connect(0, [0]);
    first.res.emit('close');
    assert.equal(stats().syncSubscribers, 1);
    for (const close of ctx.activeSseCloseFns) close();
    assert.equal(stats().syncSubscribers, 0);
    t.mock.timers.tick(SSE_DRAIN_TIMEOUT_MS * 2);
    for (const { res } of [first, second]) {
      assert.equal(res.destroyed, false);
      assert.equal(res.listenerCount('drain'), 1);
      assert.equal(res.writableEnded, true);
    }
  });

  it('coalesces a 200-update issue burst to 1 latest full snapshot, shrinks wire bytes dramatically, and preserves monotonic seq, clientMutationId, messages, deletes, and reconnect replay', async (t) => {
    const { db, connect } = fixture(t);
    const now = Date.now();
    const bodyWithEmbeds = [
      'Quarterly rollout summary with embedded artifacts.',
      '![[deliverables/rollout/summary.html|Rollout Summary]]',
      '![[deliverables/rollout/metrics.md|Metrics Report]]',
      'Detail paragraph '.repeat(25),
    ].join('\n');

    db.raw.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Coordinator', 'idle', ?)`).run(now);
    db.raw
      .prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
         VALUES ('I1', 1, 'Hot burst issue', ?, 'doing', 1, 'root', ?, ?, ?, '{}')`,
      )
      .run(bodyWithEmbeds, now, now, now);

    // 1. Burst 200 updates to the exact same issue in one transaction (including a clientMutationId on seq 42)
    db.inTransaction(() => {
      for (let i = 1; i <= 200; i += 1) {
        db.appendSyncAction(
          'issue',
          'I1',
          'upsert',
          i === 42 ? { title: 'Hot burst issue', clientMutationId: 'cmid-burst-42' } : { title: 'Hot burst issue' },
          now + i,
        );
      }
    });

    const burst = await connect(0, [], 0, { batch: '1' });
    await until(() => burst.body().includes('id: 200\n'));
    const burstBytes = Buffer.byteLength(burst.body(), 'utf8');
    const burstBatches = syncEvents(burst.body());
    const burstActions = burstBatches.flat() as unknown as Array<{
      seq: number;
      entityType: string;
      entityId: string;
      op: string;
      clientMutationId?: string;
      payload: Record<string, unknown> | null;
    }>;

    // Monotonic contiguous seq 1..200 with zero gaps
    assert.equal(burstActions.length, 200);
    assert.deepEqual(
      burstActions.map((a) => a.seq),
      Array.from({ length: 200 }, (_, i) => i + 1),
    );
    // Exactly 1 full issue snapshot emitted (at the latest seq 200), 199 compact coalesced stubs
    const fullIssueSnapshots = burstActions.filter((a) => a.entityType === 'issue' && a.op === 'upsert');
    assert.equal(fullIssueSnapshots.length, 1, `expected 1 full issue snapshot, got ${fullIssueSnapshots.length}`);
    assert.equal(fullIssueSnapshots[0]!.seq, 200);
    assert.equal(fullIssueSnapshots[0]!.entityId, 'I1');
    assert.equal(fullIssueSnapshots[0]!.payload?.title, 'Hot burst issue');
    assert.equal(fullIssueSnapshots[0]!.payload?.status, 'doing');
    assert.equal((fullIssueSnapshots[0]!.payload?.artifactCount as number) >= 2, true);

    const coalescedStubs = burstActions.filter((a) => a.entityId === 'internal:coalesced' && a.op === 'delete');
    assert.equal(coalescedStubs.length, 199);
    // Preserves clientMutationId on superseded intermediate action
    const stub42 = burstActions.find((a) => a.seq === 42);
    assert.equal(stub42?.clientMutationId, 'cmid-burst-42');

    // Wire bytes must shrink drastically compared to emitting 200 full snapshots
    const singleFullSnapshotBytes = Buffer.byteLength(JSON.stringify(fullIssueSnapshots[0]), 'utf8');
    const uncoalescedEstimatedBytes = singleFullSnapshotBytes * 200;
    t.diagnostic(
      `200-update issue burst: coalesced=${burstBytes} B vs uncoalesced~=${uncoalescedEstimatedBytes} B (${((1 - burstBytes / uncoalescedEstimatedBytes) * 100).toFixed(1)}% reduction)`,
    );
    assert.ok(
      burstBytes < uncoalescedEstimatedBytes * 0.25,
      `expected >75% wire shrinkage (got ${burstBytes} B vs ~${uncoalescedEstimatedBytes} B)`,
    );

    // Reconnect from Last-Event-ID: 150 still delivers contiguous 151..200 with latest full snapshot at 200
    const replay = await connect(0, [], 0, { batch: '1', lastId: 150 });
    await until(() => replay.body().includes('id: 200\n'));
    const replayActions = syncEvents(replay.body()).flat() as unknown as Array<{
      seq: number;
      entityType: string;
      entityId: string;
      op: string;
    }>;
    assert.deepEqual(
      replayActions.map((a) => a.seq),
      Array.from({ length: 50 }, (_, i) => i + 151),
    );
    assert.equal(replayActions.filter((a) => a.entityType === 'issue' && a.op === 'upsert').length, 1);
    assert.equal(replayActions.at(-1)!.seq, 200);
    assert.equal(replayActions.at(-1)!.entityType, 'issue');

    // 2. Interleaved messages, deletes (barriers), and actor status transitions are never dropped
    db.raw
      .prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
         VALUES ('I2', 2, 'Delete barrier issue', 'body', 'todo', 2, 'root', ?, ?, ?, '{}')`,
      )
      .run(now, now, now);
    db.inTransaction(() => {
      db.appendSyncAction('issue', 'I2', 'upsert', { title: 'v1' }, now + 301); // 201 -> coalesced by 202
      db.appendSyncAction('issue', 'I2', 'upsert', { title: 'v2' }, now + 302); // 202 -> kept before delete barrier
      db.appendSyncAction('message', 'msg-a', 'upsert', { kind: 'say', text: 'Distinct message A' }, now + 303); // 203 -> kept
      db.appendSyncAction('message', 'msg-b', 'upsert', { kind: 'say', text: 'Distinct message B' }, now + 304); // 204 -> kept
      db.appendSyncAction('issue', 'I2', 'delete', { reason: 'purged' }, now + 305); // 205 -> delete barrier (kept)
      db.appendSyncAction('issue', 'I2', 'upsert', { title: 'recreated' }, now + 306); // 206 -> kept after delete barrier
      db.appendSyncAction('actor', 'synthetic-a', 'upsert', { kind: 'worker', status: 'running' }, now + 307); // 207 -> kept (running)
      db.appendSyncAction('actor', 'synthetic-a', 'upsert', { kind: 'worker', status: 'idle' }, now + 308); // 208 -> coalesced by 209 (same status)
      db.appendSyncAction('actor', 'synthetic-a', 'upsert', { kind: 'worker', status: 'idle' }, now + 309); // 209 -> latest actor idle
    });

    const mixed = await connect(200, [], 0, { batch: '1' });
    await until(() => mixed.body().includes('id: 209\n'));
    const mixedActions = syncEvents(mixed.body()).flat() as unknown as Array<{
      seq: number;
      entityType: string;
      entityId: string;
      op: string;
      payload: Record<string, unknown> | null;
    }>;
    assert.deepEqual(
      mixedActions.map((a) => a.seq),
      [201, 202, 203, 204, 205, 206, 207, 208, 209],
    );
    assert.equal(mixedActions[0]!.entityId, 'internal:coalesced'); // 201 superseded by 202
    assert.equal(mixedActions[1]!.entityType, 'issue');
    assert.equal(mixedActions[1]!.op, 'upsert'); // 202 preserved before delete barrier
    assert.equal(mixedActions[2]!.entityType, 'message');
    assert.equal(mixedActions[2]!.payload?.text, 'Distinct message A'); // 203 preserved
    assert.equal(mixedActions[3]!.entityType, 'message');
    assert.equal(mixedActions[3]!.payload?.text, 'Distinct message B'); // 204 preserved
    assert.equal(mixedActions[4]!.entityType, 'issue');
    assert.equal(mixedActions[4]!.op, 'delete'); // 205 delete tombstone preserved
    assert.equal(mixedActions[5]!.entityType, 'issue');
    assert.equal(mixedActions[5]!.op, 'upsert'); // 206 post-delete upsert preserved
    assert.equal(mixedActions[6]!.entityType, 'actor');
    assert.equal(mixedActions[6]!.payload?.status, 'running'); // 207 actor running preserved
    assert.equal(mixedActions[7]!.entityId, 'internal:coalesced'); // 208 idle superseded by 209 idle
    assert.equal(mixedActions[8]!.entityType, 'actor');
    assert.equal(mixedActions[8]!.payload?.status, 'idle'); // 209 latest actor idle preserved

    // 3. When maxBytes splits a burst mid-way, the last emitted seq in chunk 1 keeps its full snapshot
    const splitBudget = singleFullSnapshotBytes + 600;
    const tightFixture = fixture(t, { LEAF_SSE_MAX_BACKPRESSURE_BYTES: String(splitBudget) });
    tightFixture.db.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Coordinator', 'idle', ?)`)
      .run(now);
    tightFixture.db.raw
      .prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
         VALUES ('I1', 1, 'Split burst issue', ?, 'doing', 1, 'root', ?, ?, ?, '{}')`,
      )
      .run(bodyWithEmbeds, now, now, now);
    tightFixture.db.inTransaction(() => {
      for (let i = 1; i <= 25; i += 1) {
        tightFixture.db.appendSyncAction('issue', 'I1', 'upsert', { title: 'Split burst issue' }, now + i);
      }
    });
    const splitSub = await tightFixture.connect(0, [1], 0, { batch: '1' });
    await nextTurn();
    const firstBatchActions = syncEvents(splitSub.body()).flat() as unknown as Array<{
      seq: number;
      entityType: string;
      op: string;
    }>;
    assert.ok(firstBatchActions.length > 0 && firstBatchActions.length < 25);
    assert.equal(
      firstBatchActions.at(-1)!.entityType,
      'issue',
      'last action before a maxBytes split must remain a full issue snapshot',
    );
    assert.equal(firstBatchActions.at(-1)!.op, 'upsert');
    splitSub.res.emit('drain');
    await until(() => splitSub.body().includes('id: 25\n'));
    const allSplitActions = syncEvents(splitSub.body()).flat() as unknown as Array<{
      seq: number;
      entityType: string;
      op: string;
    }>;
    assert.deepEqual(
      allSplitActions.map((a) => a.seq),
      Array.from({ length: 25 }, (_, i) => i + 1),
    );
    assert.equal(allSplitActions.at(-1)!.entityType, 'issue');
    assert.equal(allSplitActions.at(-1)!.op, 'upsert');
  });
});

describe("SSE pre-write backpressure cap, shared hydration, and ping suppression", () => {
  class TrackedSseResponse extends EventEmitter {
    readonly chunks: string[] = [];
    writableEnded = false;
    destroyed = false;
    writableLength = 0;
    peakWritableLength = 0;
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
        if (this.writableLength > this.peakWritableLength) {
          this.peakWritableLength = this.writableLength;
        }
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

  function makeCtx(
    store: GatewayRoStore,
    dbPath: string,
    env: NodeJS.ProcessEnv = {},
    ssePollMs = 15,
    sseHeartbeatMs = 60_000,
  ): RouteContext {
    const config = loadGatewayConfig({
      stateDbPath: dbPath,
      tracesDir: path.join(path.dirname(dbPath), 'traces'),
      socketPath: path.join(path.dirname(dbPath), 'kernel.sock'),
      host: '127.0.0.1',
      port: 0,
      ssePollMs,
      sseHeartbeatMs,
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

  function extractSyncIds(chunks: string[]): number[] {
    const ids: number[] = [];
    const full = chunks.join('');
    for (const match of full.matchAll(/^id:\s*(\d+)$/gm)) {
      ids.push(Number(match[1]));
    }
    return ids;
  }

  describe('SSE pre-write backpressure cap, shared hydration & heartbeat suppression', () => {
    it('enforces maxBackpressureBytes strictly before writing chunks and never blocks healthy sibling SSE streams', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5318-sse-cap-'));
      const dbPath = path.join(dir, 'state.db');
      const kdb = openKernelDb(dbPath);
      const now = Date.now();
      kdb.appendSyncAction('issue', 'I-CAP-0', 'upsert', { step: 0 }, now);

      const maxCap = 96 * 1024;
      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      const ctx = makeCtx(
        store,
        dbPath,
        {
          LEAF_SSE_MAX_BACKPRESSURE_BYTES: String(maxCap),
          LEAF_SSE_LIVE_SHED_BYTES: String(32 * 1024),
        },
        15,
      );

      try {
        const slowReq = new EventEmitter() as IncomingMessage;
        slowReq.headers = {};
        const slowRes = new TrackedSseResponse({ autoDrain: false, socketHighWaterMark: 16 * 1024 });

        const healthyReq = new EventEmitter() as IncomingMessage;
        healthyReq.headers = {};
        const healthyRes = new TrackedSseResponse({ autoDrain: true });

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
        slowRes.drainTo(0);

        // Trigger backpressure via disposable live events (just above 16 KiB high-water mark)
        const pad8k = 'x'.repeat(8 * 1024);
        for (let i = 0; i < 6; i += 1) {
          publishLiveEvent(store, { actorId: 'w-1', kind: 'token', text: pad8k, ts: now + i });
        }
        assert.equal(slowRes.destroyed, false);
        assert.ok(slowRes.writableLength >= 16 * 1024);

        // Append large authoritative sync actions (48 KiB each). Pre-write guard must abort
        // BEFORE pushing slowRes.writableLength past maxCap (96 KiB).
        const bigPad = 's'.repeat(48 * 1024);
        const expectedSeqs: number[] = [];
        for (let i = 1; i <= 5; i += 1) {
          expectedSeqs.push(kdb.appendSyncAction('issue', `I-CAP-${i}`, 'upsert', { pad: bigPad }, now + 100 + i));
          await sleep(25);
        }

        assert.equal(slowRes.destroyed, true, 'wedged subscriber exceeding hard cap must be destroyed');
        assert.ok(
          slowRes.peakWritableLength <= maxCap,
          `pre-write backpressure guard violated: peakWritableLength=${slowRes.peakWritableLength} > maxCap=${maxCap}`,
        );
        assert.equal(getSyncResponseCacheStats(store).syncSubscribers, 1, 'healthy subscriber must stay registered');

        // Wait briefly to confirm healthy subscriber received every single authoritative event cleanly
        const deadline = Date.now() + 2000;
        while (extractSyncIds(healthyRes.chunks).length < expectedSeqs.length && Date.now() < deadline) {
          await sleep(15);
        }
        assert.deepEqual(extractSyncIds(healthyRes.chunks), expectedSeqs);

        healthyReq.emit('close');
      } finally {
        for (const closeFn of [...ctx.activeSseCloseFns]) closeFn();
        store.close();
        kdb.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('flushes front-of-stream clients first with shared syncFrameCache, suppresses pings on backpressured sockets, and yields on large uncached pages', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5318-sse-shared-'));
      const dbPath = path.join(dir, 'state.db');
      const kdb = openKernelDb(dbPath);
      const now = Date.now();

      // Seed 260 uncached sync actions to exercise chunked hydration yielding (> 64 chunk size)
      kdb.inTransaction(() => {
        for (let i = 1; i <= 260; i += 1) {
          kdb.appendSyncAction('overview_block', `ov-s-${i}`, 'upsert', { id: `ov-s-${i}`, idx: i }, now + i);
        }
      });

      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      // Short heartbeat interval (30ms) to verify backpressured sockets do NOT receive ping bloat
      const ctx = makeCtx(store, dbPath, {}, 15, 30);

      try {
        const fastReq = new EventEmitter() as IncomingMessage;
        fastReq.headers = {};
        const fastRes = new TrackedSseResponse({ autoDrain: true });

        const lagReq = new EventEmitter() as IncomingMessage;
        lagReq.headers = {};
        const lagRes = new TrackedSseResponse({ autoDrain: true });

        const bpReq = new EventEmitter() as IncomingMessage;
        bpReq.headers = {};
        const bpRes = new TrackedSseResponse({ autoDrain: false, socketHighWaterMark: 1024 });

        // Connect fast client at head (seq=260), lagging client at seq=0, and backpressured client at head
        await handleSyncAndSse({
          ctx,
          req: fastReq,
          res: fastRes as unknown as ServerResponse,
          method: 'GET',
          url: new URL('http://127.0.0.1/api/sync/stream?since=260'),
          pathname: '/api/sync/stream',
        });
        await handleSyncAndSse({
          ctx,
          req: lagReq,
          res: lagRes as unknown as ServerResponse,
          method: 'GET',
          url: new URL('http://127.0.0.1/api/sync/stream?since=0'),
          pathname: '/api/sync/stream',
        });
        await handleSyncAndSse({
          ctx,
          req: bpReq,
          res: bpRes as unknown as ServerResponse,
          method: 'GET',
          url: new URL('http://127.0.0.1/api/sync/stream?since=260'),
          pathname: '/api/sync/stream',
        });

        // Push bpRes into backpressured state (> 1024 bytes) and verify heartbeat timer skips it
        publishLiveEvent(store, { actorId: 'w-bp', kind: 'token', text: 'b'.repeat(2048), ts: now + 500 });
        const bpWritableAfterPush = bpRes.writableLength;
        const bpPingCountBefore = bpRes.chunks.filter((c) => c.includes('event: ping')).length;
        await sleep(110);
        const bpPingCountAfter = bpRes.chunks.filter((c) => c.includes('event: ping')).length;
        assert.equal(bpPingCountAfter, bpPingCountBefore, 'heartbeat must skip already-backpressured SSE sockets');
        assert.equal(bpRes.writableLength, bpWritableAfterPush, 'backpressured socket must not accumulate ping bytes');

        // Append 40 more sync actions (seq 261..300) and verify both fast & lag receive exact monotonic ranges
        kdb.inTransaction(() => {
          for (let i = 261; i <= 300; i += 1) {
            kdb.appendSyncAction('overview_block', `ov-s-${i}`, 'upsert', { id: `ov-s-${i}`, idx: i }, now + i);
          }
        });

        const deadline = Date.now() + 3000;
        while (
          (extractSyncIds(fastRes.chunks).length < 40 || extractSyncIds(lagRes.chunks).length < 300) &&
          Date.now() < deadline
        ) {
          await sleep(15);
        }

        const fastIds = extractSyncIds(fastRes.chunks);
        const lagIds = extractSyncIds(lagRes.chunks);
        assert.equal(fastIds.length, 40, `expected 40 frames on fast client, got ${fastIds.length}`);
        assert.equal(fastIds[0], 261);
        assert.equal(fastIds[39], 300);

        assert.equal(lagIds.length, 300, `expected 300 frames on lagging client, got ${lagIds.length}`);
        for (let i = 0; i < 300; i += 1) {
          assert.equal(lagIds[i], i + 1, `lagging client frame ${i} out of order`);
        }

        // Draining bpRes should allow it to receive the pending frames and resume heartbeats cleanly
        bpRes.drainTo(0);
        await sleep(80);
        const bpIds = extractSyncIds(bpRes.chunks);
        assert.equal(bpIds[bpIds.length - 1], 300, 'drained socket must catch up to latest seq');

        const cacheStats = getSyncResponseCacheStats(store);
        assert.ok(cacheStats.syncFrameEntries >= 40, 'shared syncFrameCache must be populated across cursor groups');

        fastReq.emit('close');
        lagReq.emit('close');
        bpReq.emit('close');
      } finally {
        for (const closeFn of [...ctx.activeSseCloseFns]) closeFn();
        store.close();
        kdb.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
