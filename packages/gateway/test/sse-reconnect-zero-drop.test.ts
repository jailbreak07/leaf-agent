import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { GatewayRoStore, GatewayServer } from '../src/index.ts';
import {
  getSyncResponseCacheStats,
  MAX_ACTIVE_LIVE_ACTORS,
  MAX_ACTIVE_LIVE_EVENTS_PER_ACTOR,
  MAX_PENDING_CATCHUP_FRAMES,
  publishLiveEvent,
  RUNNING_ACTORS_SQL,
} from '../src/routes/sync-and-sse.ts';
import { toCompatActor } from '../src/routes/sync-vnext-mappers.ts';

interface ParsedSseFrame {
  id: number | null;
  event: string | null;
  data: Record<string, unknown>;
}

async function readSseUntil(
  url: string,
  opts: {
    headers?: Record<string, string>;
    stopWhen: (frames: readonly ParsedSseFrame[]) => boolean;
    timeoutMs?: number;
  },
): Promise<ParsedSseFrame[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8_000);
  const frames: ParsedSseFrame[] = [];

  try {
    const res = await fetch(url, { headers: opts.headers, signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (!opts.stopWhen(frames)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      let sep = buf.indexOf('\n\n');
      while (sep !== -1) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        sep = buf.indexOf('\n\n');

        let id: number | null = null;
        let event: string | null = null;
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('id:')) {
            const parsed = Number.parseInt(line.slice(3).trim(), 10);
            if (Number.isFinite(parsed)) id = parsed;
          } else if (line.startsWith('event:')) {
            event = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length > 0) {
          frames.push({
            id,
            event,
            data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
          });
          if (opts.stopWhen(frames)) break;
        }
      }
    }
    controller.abort();
    return frames;
  } finally {
    clearTimeout(timeout);
  }
}

describe('Gateway SSE reconnect zero-frame-drop buffering', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let kdb: KernelDb;
  let store: GatewayRoStore;
  let gw: GatewayServer;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sse-zero-drop-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'Leaf Root', NULL, NULL, 'idle', 'mock', '/ws', -1, 0, ?)`,
        )
        .run(now);
    });

    store = new GatewayRoStore({ dbPath, tracesDir });
    gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(tmpDir, 'settings.json'),
      socketPath: path.join(tmpDir, 'kernel.sock'),
      ssePollMs: 10,
      sseHeartbeatMs: 60_000,
      outbound: { log: () => {} },
    });
    const addr = await gw.start();
    baseUrl = addr.url;
  });

  afterEach(async () => {
    await gw.close();
    store.close();
    kdb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps the reconnect cursor on an empty sync page when a post commits just after the SELECT', async (t) => {
    const post = (text: string) => kdb.inTransaction(() => {
      const now = Date.now();
      const { lastInsertRowid } = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
         VALUES ('user', 'root', 'post', ?, 'normal', ?, ?)`,
      ).run(JSON.stringify({ text }), now, now);
      return kdb.appendSyncAction('inbox', String(lastInsertRowid), 'upsert', { senderId: 'root', kind: 'post' }, now);
    });
    post('准备就绪');
    const since = post('开始处理');

    // Commit on the writer after SQLite has materialized the empty page, before getSync chooses its cursor.
    const stmt = store['agentsStore']['stmtSyncSince'];
    const read = stmt.all.bind(stmt);
    let committedSeq = 0;
    t.mock.method(stmt, 'all', (cursor: number, limit: number) => {
      const rows = read(cursor, limit);
      committedSeq = post('校验未过，暂停上线');
      return rows;
    }, { times: 1 });

    const res = await fetch(`${baseUrl}/api/sync?since=${since}`);
    assert.equal(res.status, 200);
    const page = await res.json();
    assert.equal(committedSeq, since + 1);
    assert.deepEqual(page.actions, []);
    assert.equal(page.seq, since);

    const frames = await readSseUntil(`${baseUrl}/api/sync/stream?since=${page.seq}`, {
      stopWhen: (list) => list.some((f) => f.event === 'sync'),
    });
    const sync = frames.find((f) => f.event === 'sync')!;
    assert.equal(sync.id, committedSeq);
    assert.equal((sync.data.payload as { text: string }).text, '校验未过，暂停上线');
  });

  it('buffers live events and concurrent sync actions emitted during catch-up without drops or duplicates', async () => {
    const now = Date.now();
    const initialCount = 520; // > 500 page size so catch-up spans multiple ticks
    kdb.inTransaction(() => {
      for (let i = 1; i <= initialCount; i += 1) {
        kdb.appendSyncAction('overview_block', `ov-${i}`, 'upsert', { id: `ov-${i}`, title: `T${i}` }, now + i);
      }
    });

    // Keep an existing subscriber open so the hub sync poll timer is active before reconnect
    const peerController = new AbortController();
    const peerRes = await fetch(`${baseUrl}/api/sync/stream?since=${initialCount}`, {
      signal: peerController.signal,
    });
    assert.equal(peerRes.status, 200);
    const peerReader = peerRes.body!.getReader();
    await peerReader.read(); // wait for `: connected`

    // Intercept catch-up `store.getSync` to inject BOTH a live event AND new sync actions mid-catchup
    const origGetSync = store.getSync.bind(store);
    let injectedDuringCatchup = false;
    let deliveredDuringCatchup = 0;
    let midCatchupSeq = 0;
    let tailSeq = 0;

    store.getSync = ((since: number, limit?: number) => {
      const page = origGetSync(since, limit);
      if (!injectedDuringCatchup && since === 0) {
        injectedDuringCatchup = true;
        // 1. Live event emitted synchronously inside the catch-up window (previously dropped!)
        deliveredDuringCatchup = publishLiveEvent(store, {
          actorId: 'root',
          turnId: 'turn-catchup-1',
          kind: 'thinking',
          text: 'emitted-during-catchup',
          ts: now + 10_000,
        });
        // 2. Durable sync action committed synchronously during catch-up
        midCatchupSeq = kdb.appendSyncAction(
          'overview_block',
          'ov-mid-catchup',
          'upsert',
          { id: 'ov-mid-catchup', title: 'MidCatchup' },
          now + 10_001,
        );
        // 3. Another durable sync action committed asynchronously while catch-up finishes
        setTimeout(() => {
          tailSeq = kdb.appendSyncAction(
            'overview_block',
            'ov-tail-catchup',
            'upsert',
            { id: 'ov-tail-catchup', title: 'TailCatchup' },
            now + 10_002,
          );
        }, 5);
      }
      return page;
    }) as typeof store.getSync;

    try {
      const expectedLastSeq = initialCount + 2;
      const frames = await readSseUntil(`${baseUrl}/api/sync/stream`, {
        headers: { 'Last-Event-ID': '0' },
        stopWhen: (list) => {
          const hasLastSync = list.some((f) => f.event === 'sync' && f.id === expectedLastSeq);
          const hasLive = list.some(
            (f) => f.event === 'live' && f.data.text === 'emitted-during-catchup',
          );
          return hasLastSync && hasLive;
        },
        timeoutMs: 8_000,
      });

      assert.equal(injectedDuringCatchup, true);
      assert.ok(
        deliveredDuringCatchup >= 2,
        `expected both peer and reconnecting subscriber to receive live event during catch-up, got ${deliveredDuringCatchup}`,
      );
      assert.equal(midCatchupSeq, initialCount + 1);
      assert.equal(tailSeq, initialCount + 2);

      const syncFrames = frames.filter((f) => f.event === 'sync');
      const liveFrames = frames.filter(
        (f) => f.event === 'live' && f.data.text === 'emitted-during-catchup',
      );
      assert.equal(liveFrames.length, 1, 'live event emitted during catch-up must be delivered exactly once');
      assert.equal(syncFrames.length, expectedLastSeq, 'must deliver every sync action with zero drops and zero duplicates');

      // Verify strict monotonic ordering 1..expectedLastSeq with no gaps or duplicates
      for (let i = 0; i < syncFrames.length; i += 1) {
        const expectedSeq = i + 1;
        assert.equal(syncFrames[i]!.id, expectedSeq, `frame[${i}] expected seq ${expectedSeq}`);
        assert.equal(syncFrames[i]!.data.seq, expectedSeq);
      }
    } finally {
      store.getSync = origGetSync;
      peerController.abort();
      await peerReader.cancel().catch(() => {});
    }
  });

  it('deduplicates buffered poll sync frames strictly by seq > lastSentSeq when poll fires mid-catchup', async () => {
    const now = Date.now();
    const initialCount = 505;
    kdb.inTransaction(() => {
      for (let i = 1; i <= initialCount; i += 1) {
        kdb.appendSyncAction('overview_block', `ov-dedup-${i}`, 'upsert', { id: `ov-dedup-${i}` }, now + i);
      }
    });

    // Arm setImmediate delay only after page 1 of catch-up begins so fetch internals are untouched
    const origGetSync = store.getSync.bind(store);
    const origSetImmediate = globalThis.setImmediate;
    let armDelay = false;
    let delayedCatchup = false;
    let writeTimer: ReturnType<typeof setTimeout> | null = null;

    store.getSync = ((since: number, limit?: number) => {
      const page = origGetSync(since, limit);
      if (since === 0 && !delayedCatchup) {
        armDelay = true;
        // Emit a new sync action + live event while catch-up is paused between page 1 and page 2
        writeTimer = setTimeout(() => {
          kdb.appendSyncAction('overview_block', 'ov-dedup-mid-poll', 'upsert', { id: 'ov-dedup-mid-poll' }, now + 9_000);
          publishLiveEvent(store, {
            actorId: 'root',
            turnId: 'turn-dedup-1',
            kind: 'token',
            text: 'mid-poll-live',
            ts: now + 9_001,
          });
        }, 5);
      }
      return page;
    }) as typeof store.getSync;

    globalThis.setImmediate = ((fn: (...args: unknown[]) => void, ...args: unknown[]) => {
      if (armDelay && !delayedCatchup) {
        armDelay = false;
        delayedCatchup = true;
        return setTimeout(() => {
          // Commit one more sync action right after poll timer has buffered overlapping frames
          kdb.appendSyncAction('overview_block', 'ov-dedup-after-poll', 'upsert', { id: 'ov-dedup-after-poll' }, now + 10_000);
          fn(...args);
        }, 40) as unknown as NodeJS.Immediate;
      }
      return origSetImmediate(fn, ...args);
    }) as typeof globalThis.setImmediate;

    try {
      const expectedLastSeq = initialCount + 2;
      const frames = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
        stopWhen: (list) =>
          list.some((f) => f.event === 'sync' && f.id === expectedLastSeq) &&
          list.some((f) => f.event === 'live' && f.data.text === 'mid-poll-live'),
        timeoutMs: 8_000,
      });

      assert.equal(delayedCatchup, true);
      const syncFrames = frames.filter((f) => f.event === 'sync');
      const liveFrames = frames.filter((f) => f.event === 'live' && f.data.text === 'mid-poll-live');
      assert.equal(liveFrames.length, 1);
      assert.equal(syncFrames.length, expectedLastSeq);
      for (let i = 0; i < syncFrames.length; i += 1) {
        assert.equal(syncFrames[i]!.id, i + 1);
      }
    } finally {
      if (writeTimer) clearTimeout(writeTimer);
      store.getSync = origGetSync;
      globalThis.setImmediate = origSetImmediate;
    }
  });

  it('cleans up subscriber state cleanly when client disconnects mid-catchup', async () => {
    const now = Date.now();
    kdb.inTransaction(() => {
      for (let i = 1; i <= 600; i += 1) {
        kdb.appendSyncAction('overview_block', `ov-dc-${i}`, 'upsert', { id: `ov-dc-${i}` }, now + i);
      }
    });

    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/sync/stream?since=0`, { signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    // Read just the first chunk and abort immediately mid-catchup
    await reader.read();
    controller.abort();
    await reader.cancel().catch(() => {});

    // Wait briefly for close event propagation
    for (let i = 0; i < 40 && getSyncResponseCacheStats(store).syncSubscribers > 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(getSyncResponseCacheStats(store).syncSubscribers, 0);
  });

  it('P1 #6 regression: skips duplicate backlog buffering from tickSync during catch-up', async () => {
    const now = Date.now();
    const initialCount = 520;
    kdb.inTransaction(() => {
      for (let i = 1; i <= initialCount; i += 1) {
        kdb.appendSyncAction('overview_block', `ov-bound-${i}`, 'upsert', { id: `ov-bound-${i}` }, now + i);
      }
    });

    // 1. Verify tickSync firing mid-catchup does NOT invoke redundant store.getSync reads for the catching-up subscriber
    const origGetSync = store.getSync.bind(store);
    const origSetImmediate = globalThis.setImmediate;
    let armDelay = false;
    let pausedOnce = false;
    const getSyncSinceArgs: number[] = [];
    let writeTimer: ReturnType<typeof setTimeout> | null = null;

    store.getSync = ((since: number, limit?: number) => {
      getSyncSinceArgs.push(since);
      const page = origGetSync(since, limit);
      if (since === 0 && !pausedOnce) {
        armDelay = true;
        writeTimer = setTimeout(() => {
          kdb.appendSyncAction('overview_block', 'ov-bound-new', 'upsert', { id: 'ov-bound-new' }, now + 9_000);
        }, 5);
      }
      return page;
    }) as typeof store.getSync;

    globalThis.setImmediate = ((fn: (...args: unknown[]) => void, ...args: unknown[]) => {
      if (armDelay && !pausedOnce) {
        armDelay = false;
        pausedOnce = true;
        // Hold catch-up across multiple 10ms tickSync intervals
        return setTimeout(() => fn(...args), 50) as unknown as NodeJS.Immediate;
      }
      return origSetImmediate(fn, ...args);
    }) as typeof globalThis.setImmediate;

    try {
      const frames = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
        stopWhen: (list) => list.some((f) => f.event === 'sync' && f.id === initialCount + 1),
        timeoutMs: 8_000,
      });
      const syncFrames = frames.filter((f) => f.event === 'sync');
      assert.equal(syncFrames.length, initialCount + 1);
      // Only catch-up should query since=0 (once for ring/page1) and since=500 (page2); tickSync must NOT duplicate historical pages
      const zeroReads = getSyncSinceArgs.filter((s) => s === 0).length;
      assert.ok(zeroReads <= 2, `expected at most initial page1 reads from since=0 (no tickSync duplication), got ${JSON.stringify(getSyncSinceArgs)}`);
    } finally {
      if (writeTimer) clearTimeout(writeTimer);
      store.getSync = origGetSync;
      globalThis.setImmediate = origSetImmediate;
    }
  });

  it('keeps control-only overflow bounded and cleans up the subscriber', async () => {
    const now = Date.now();
    kdb.appendSyncAction('overview_block', 'ov', 'upsert', {}, now);
    const origGetSync = store.getSync.bind(store);
    let overflowTriggered = false;
    store.getSync = ((since: number, limit?: number) => {
      const page = origGetSync(since, limit);
      if (!overflowTriggered && since === 0) {
        overflowTriggered = true;
        for (let i = 0; i <= MAX_PENDING_CATCHUP_FRAMES; i += 1) {
          publishLiveEvent(store, {
            actorId: 'root',
            turnId: 'turn-overflow',
            kind: 'tool_end',
            text: `tool-${i}`,
            ts: now + 20_000 + i,
          });
        }
      }
      return page;
    }) as typeof store.getSync;

    try {
      const frames = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
        stopWhen: (list) => list.some((f) => f.event === 'reset'),
        timeoutMs: 8_000,
      });
      const resetFrame = frames.find((f) => f.event === 'reset');
      assert.ok(resetFrame, 'overflowing pendingFrames during catch-up must emit event: reset');
      assert.equal(resetFrame.data.reason, 'catchup_buffer_overflow');

      for (let i = 0; i < 40 && getSyncResponseCacheStats(store).syncSubscribers > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(getSyncResponseCacheStats(store).syncSubscribers, 0, 'overflowed subscriber must be cleaned up');
    } finally {
      store.getSync = origGetSync;
    }
  });

  it('keeps monotonic live sequences across 100 interleaved running workers', async () => {
    const ts = Date.now();
    const ids = Array.from({ length: 100 }, (_, i) => `worker-${i}`);
    const insert = kdb.raw.prepare("INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, 'running', ?)");
    kdb.inTransaction(() => { for (const id of ids) insert.run(id, id, ts); });
    let actorReads = 0;
    const getAgent = store.getAgent.bind(store);
    store.getAgent = (id) => { actorReads++; return getAgent(id); };
    for (const actorId of ids) publishLiveEvent(store, { actorId, turnId: actorId, kind: 'status', text: 'running', ts });
    assert.equal(actorReads, 0, 'keepalives share a running actor snapshot');
    for (const text of ['first', 'second']) {
      for (const actorId of ids) publishLiveEvent(store, { actorId, turnId: actorId, kind: 'token', text, ts });
    }
    const frames = await readSseUntil(`${baseUrl}/api/sync/stream`, {
      stopWhen: (list) => list.at(-1)?.data.actorId === ids.at(-1) && list.at(-1)?.data.text === 'firstsecond',
    });
    for (const id of ids) {
      const replay = frames.filter((f) => f.data.actorId === id);
      assert.deepEqual(replay.map((f) => f.data.liveSeq), [1, 3], id);
      assert.equal(replay[1]?.data.text, 'firstsecond');
      assert.deepEqual(replay[1]?.data.meta, { liveSeqStart: 2 });
    }
  });

  it('bounds unsubscribed turns, pruning ghosts before evicting any running worker', async () => {
    const ts = Date.now();
    const token = (actorId: string) => publishLiveEvent(store, { actorId, kind: 'token', ts });
    const size = () => getSyncResponseCacheStats(store).activeLiveTurns;
    const insert = kdb.raw.prepare("INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, 'running', ?)");
    kdb.inTransaction(() => {
      for (let i = 0; i <= MAX_ACTIVE_LIVE_ACTORS; i++) insert.run(`w${i}`, `w${i}`, ts);
    });
    token('w0');
    for (let i = 1; i < MAX_ACTIVE_LIVE_ACTORS; i++) token(`ghost${i}`);
    assert.equal(size(), MAX_ACTIVE_LIVE_ACTORS);
    token('w1');
    assert.equal(size(), 2);
    for (let i = 2; i < MAX_ACTIVE_LIVE_ACTORS; i++) token(`w${i}`);
    token('foreign');
    assert.equal(size(), MAX_ACTIVE_LIVE_ACTORS);
    token('w0');
    token(`w${MAX_ACTIVE_LIVE_ACTORS}`);
    assert.equal(size(), MAX_ACTIVE_LIVE_ACTORS);
    const frames = await readSseUntil(`${baseUrl}/api/sync/stream`, {
      stopWhen: (list) => list.at(-1)?.data.actorId === `w${MAX_ACTIVE_LIVE_ACTORS}`,
    });
    assert.equal(frames.some((f) => f.data.actorId === 'w1'), false, 'oldest running worker displaced at hard cap');
    assert.deepEqual(frames.filter((f) => f.data.actorId === 'w0').map((f) => f.data.liveSeq), [1, 2]);
  });

  it('tolerates failed running queries on publish and replay without resetting liveSeq', async () => {
    const ts = Date.now();
    kdb.raw.prepare("UPDATE actors SET status = 'running' WHERE id = 'root'").run();
    const token = () => publishLiveEvent(store, { actorId: 'root', kind: 'token', ts });
    const keepalive = (actorId: string) => publishLiveEvent(store, { actorId, kind: 'status', text: 'running', ts });
    token();
    const prepare = store.db.prepare.bind(store.db);
    let failures = 0;
    store.db.prepare = (sql) => {
      if (sql === RUNNING_ACTORS_SQL) {
        failures++;
        throw new Error('SQLITE_BUSY');
      }
      return prepare(sql);
    };
    try {
      assert.equal(keepalive('root'), 0);
      const stream = await fetch(`${baseUrl}/api/sync/stream`);
      assert.equal(stream.status, 200);
      await stream.body!.cancel();
      assert.equal(failures, 2);
    } finally {
      store.db.prepare = prepare;
    }
    const getAgent = store.getAgent;
    let fallbackReads = 0;
    store.getAgent = () => { fallbackReads++; throw new Error('database closed'); };
    try {
      assert.equal(keepalive('unknown'), 0);
      assert.equal(fallbackReads, 1);
    } finally {
      store.getAgent = getAgent;
    }
    token();
    const frames = await readSseUntil(`${baseUrl}/api/sync/stream`, {
      stopWhen: (list) => list.length === 2,
    });
    assert.deepEqual(frames.map((f) => f.data.liveSeq), [1, 2]);
  });

  it('updates cached running membership on actor sync even without an active turn', async () => {
    const ts = Date.now();
    const keepalive = (actorId: string) => publishLiveEvent(store, { actorId, kind: 'status', text: 'running', ts });
    kdb.raw.prepare("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('worker', 'worker', 'worker', 'running', ?)").run(ts);
    keepalive('root'); // Snapshot includes worker only. Neither actor has a live buffer.
    const getAgent = store.getAgent.bind(store);
    const reads: string[] = [];
    store.getAgent = (id) => { reads.push(id); return getAgent(id); };
    kdb.raw.prepare("UPDATE actors SET status = CASE id WHEN 'root' THEN 'running' ELSE 'idle' END").run();
    kdb.appendSyncAction('actor', 'root', 'upsert', {}, ts);
    const seq = kdb.appendSyncAction('actor', 'worker', 'upsert', {}, ts);
    await readSseUntil(`${baseUrl}/api/sync/stream`, { stopWhen: (list) => list.at(-1)?.id === seq });
    keepalive('root');
    keepalive('worker');
    assert.deepEqual(reads, ['worker']);
    assert.equal(getSyncResponseCacheStats(store).activeLiveTurns, 1);
  });

  it('reuses history across commits and refreshes mutable actor projections', async () => {
    const ts = Date.now();
    const reads: number[] = [];
    const getSync = store.getSync.bind(store);
    store.getSync = (since = 0, limit) => { reads.push(since); return getSync(since, limit); };
    const replay = (id: number) => readSseUntil(`${baseUrl}/api/sync/stream`, {
      stopWhen: (list) => list.at(-1)?.id === id,
    });
    kdb.appendSyncAction('overview_block', 'ov', 'upsert', {}, ts);
    await replay(1);
    let hydrationReads = 0;
    const resolveSeen = store.resolveConsoleSeenCol.bind(store);
    store.resolveConsoleSeenCol = () => { hydrationReads++; return resolveSeen(); };
    const dv = store.getDataVersion();
    kdb.raw.prepare("UPDATE actors SET updated_at = updated_at + 1 WHERE id = 'root'").run();
    assert.notEqual(store.getDataVersion(), dv);
    await replay(1);
    assert.equal(hydrationReads, 0, 'cached immutable frames must skip prefetchSyncBatch');
    kdb.appendSyncAction('actor', 'root', 'upsert', {}, ts);
    const before = await replay(2);
    kdb.raw.prepare("UPDATE actors SET status = 'running' WHERE id = 'root'").run();
    const after = await replay(2);
    assert.equal((before.at(-1)!.data.payload as { status: string }).status, 'idle');
    assert.equal((after.at(-1)!.data.payload as { status: string }).status, 'running');
    assert.deepEqual(reads, [0, 1]);
    assert.equal(getSyncResponseCacheStats(store).syncFrameEntries, 2);
  });

  it('sheds live deltas under pressure without resetting or losing sync and control frames', async () => {
    const ts = Date.now();
    kdb.appendSyncAction('overview_block', 'first', 'upsert', {}, ts);
    const getSync = store.getSync.bind(store);
    store.getSync = (since = 0, limit) => {
      const page = getSync(since, limit);
      if (since === 0) {
        publishLiveEvent(store, { actorId: 'root', kind: 'tool_start', ts });
        for (let i = 0; i < MAX_PENDING_CATCHUP_FRAMES + 1000; i++) {
          publishLiveEvent(store, { actorId: `worker-${i % 100}`, kind: 'token', text: 'delta', ts });
        }
        publishLiveEvent(store, { actorId: 'root', kind: 'tool_end', ts });
        publishLiveEvent(store, { actorId: 'root', kind: 'status', text: 'idle', ts });
        kdb.appendSyncAction('overview_block', 'second', 'upsert', {}, ts);
      }
      return page;
    };
    const frames = await readSseUntil(`${baseUrl}/api/sync/stream`, {
      stopWhen: (list) => list.at(-1)?.data.text === 'idle',
    });
    assert.ok(!frames.some((f) => f.event === 'reset'));
    assert.deepEqual(frames.filter((f) => f.event === 'sync').map((f) => f.id), [1, 2]);
    assert.deepEqual(frames.filter((f) => f.event === 'live' && f.data.actorId === 'root').map((f) => f.data.kind),
      ['tool_start', 'tool_end', 'status']);
  });

  it('A4 Fix 3: immediately ends HTTP response and unregisters subscriber after event: reset on stale cursor/epoch (zero replay or spin loop)', async () => {
    const now = Date.now();
    for (let i = 1; i <= 20; i += 1) {
      kdb.appendSyncAction(
        'actor',
        `reset-actor-${i}`,
        'upsert',
        { id: `reset-actor-${i}`, kind: 'worker', name: `w-${i}`, status: 'idle', updatedAt: now + i },
        now + i,
      );
    }

    const readFullStreamToServerEof = async (url: string): Promise<string> => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 3_000);
      try {
        const res = await fetch(url, { signal: ac.signal });
        assert.equal(res.status, 200);
        // Must reach EOF via server res.end() WITHOUT client abort!
        return await res.text();
      } finally {
        clearTimeout(timer);
      }
    };

    // 1. Stale epoch mismatch -> server writes exactly 1 event: reset and closes stream immediately (0 event: sync replays)
    const epochBody = await readFullStreamToServerEof(`${baseUrl}/api/sync/stream?since=0&epoch=stale-epoch-xyz`);
    const epochResets = epochBody.match(/event: reset\n/g) ?? [];
    const epochSyncs = epochBody.match(/event: sync\n/g) ?? [];
    assert.equal(epochResets.length, 1, `expected exactly 1 event: reset, got:\n${epochBody}`);
    assert.equal(epochSyncs.length, 0, `must not replay sync_actions after event: reset, got:\n${epochBody}`);
    assert.equal(getSyncResponseCacheStats(store).syncSubscribers, 0);

    // 2. Stale cursor behind pruned min_retained_sync_seq -> server writes exactly 1 event: reset and closes stream immediately
    kdb.raw.prepare(`DELETE FROM sync_actions WHERE seq <= 10`).run();
    kdb.raw
      .prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('min_retained_sync_seq', '11', ?)`)
      .run(now);
    const staleCursorBody = await readFullStreamToServerEof(`${baseUrl}/api/sync/stream?since=3`);
    const staleResets = staleCursorBody.match(/event: reset\n/g) ?? [];
    const staleSyncs = staleCursorBody.match(/event: sync\n/g) ?? [];
    assert.equal(staleResets.length, 1, `expected exactly 1 event: reset on stale cursor, got:\n${staleCursorBody}`);
    assert.equal(staleSyncs.length, 0, `must not replay sync_actions on stale cursor reset, got:\n${staleCursorBody}`);
    assert.equal(getSyncResponseCacheStats(store).syncSubscribers, 0);
  });

  it('replays bounded active-turn live events on SSE connect/reconnect and clears immediately on terminal status', async () => {
    const now = Date.now();
    // Mark actors as authoritatively running in SQLite (active turns)
    kdb.inTransaction(() => {
      kdb.raw.prepare(`UPDATE actors SET status = 'running', updated_at = ? WHERE id = 'root'`).run(now);
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('worker-bounded', 'worker', 'Worker Bounded', 'root', NULL, 'running', 'mock', '/ws', -1, 0, ?)`,
        )
        .run(now);
    });
    // Publish active-turn events while 0 SSE subscribers are connected (e.g. mobile lock screen)
    publishLiveEvent(store, { actorId: 'root', turnId: 'turn-replay-1', kind: 'status', text: 'running', ts: now });
    publishLiveEvent(store, { actorId: 'root', turnId: 'turn-replay-1', kind: 'thinking', text: 'Inspecting workspace', ts: now + 10 });
    publishLiveEvent(store, {
      actorId: 'root',
      turnId: 'turn-replay-1',
      kind: 'tool_start',
      toolName: 'run_command',
      text: 'git status',
      meta: { callId: 'c1', summary: 'Git status check' },
      ts: now + 20,
    });

    // Newly connected SSE client immediately receives all 3 active-turn live frames with monotonic liveSeq
    const replayed = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
      stopWhen: (list) => list.filter((f) => f.event === 'live').length >= 3,
      timeoutMs: 4_000,
    });
    const liveFrames = replayed.filter((f) => f.event === 'live');
    assert.deepEqual(
      liveFrames.map((f) => [f.data.kind, f.data.text, f.data.liveSeq]),
      [
        ['status', 'running', 1],
        ['thinking', 'Inspecting workspace', 2],
        ['tool_start', 'git status', 3],
      ],
    );

    // Emitting terminal status clears the active-turn buffer immediately
    publishLiveEvent(store, { actorId: 'root', turnId: 'turn-replay-1', kind: 'status', text: 'completed', ts: now + 50 });

    // A long delta run uses one replay slot without discarding the prefix.
    for (let i = 1; i <= 110; i += 1) {
      publishLiveEvent(store, { actorId: 'worker-bounded', turnId: 'turn-b1', kind: 'thinking', text: `step-${i}`, ts: now + 100 + i });
    }
    const boundedFrames = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
      stopWhen: (list) => list.some((f) => f.event === 'live' && f.data.liveSeq === 110),
      timeoutMs: 4_000,
    });
    const replayedWorker = boundedFrames.filter((f) => f.event === 'live' && f.data.actorId === 'worker-bounded');
    const replayedRoot = boundedFrames.filter((f) => f.event === 'live' && f.data.actorId === 'root');
    assert.equal(replayedRoot.length, 0, 'completed root turn must not be replayed');
    assert.equal(replayedWorker.length, 1);
    assert.equal(replayedWorker[0]?.data.text, Array.from({ length: 110 }, (_, i) => `step-${i + 1}`).join(''));
    assert.equal(replayedWorker[0]?.data.liveSeq, 110);

    // Verify toCompatActor exposes statusLine from status_line (and null when omitted)
    const mappedWithLine = toCompatActor({
      id: 'root', kind: 'root', name: 'Leaf', parent_id: null, project_id: null, issue_id: null,
      status: 'running', status_line: 'Compiling Console', model: 'agy', work_dir: '/ws',
      budget_cents: -1, spent_cents: 0, updated_at: now,
    });
    assert.equal(mappedWithLine.statusLine, 'Compiling Console');
    const mappedWithoutLine = toCompatActor({
      id: 'root', kind: 'root', name: 'Leaf', parent_id: null, project_id: null, issue_id: null,
      status: 'idle', model: 'agy', work_dir: '/ws', budget_cents: -1, spent_cents: 0, updated_at: now,
    });
    assert.equal(mappedWithoutLine.statusLine, null);
  });

  it('replays completed and running commands after sustained deltas without changing liveSeq', async () => {
    kdb.raw.prepare("UPDATE actors SET status = 'running' WHERE id = 'root'").run();
    const issueIds = [1, 2].map(n => 'I' + n);
    const turn = { actorId: 'root', turnId: 'long', meta: { issueIds } };
    const now = Date.now();
    let seq = 0;
    const tick = () => now + 16 * ++seq;
    for (let i = 1; i <= 5; i++) {
      const tool = { ...turn, toolName: 'bash', meta: { issueIds, callId: String(i), summary: 'Run tests' } };
      publishLiveEvent(store, { ...tool, kind: 'tool_start', text: `npm test ${i}`, ts: tick() });
      if (i < 5) publishLiveEvent(store, { ...tool, kind: 'tool_end', text: 'ok', ts: tick() });
    }
    for (const kind of ['thinking', 'token', 'tool_stdout'] as const) {
      for (let i = 1; i <= 260; i++) {
        publishLiveEvent(store, { ...turn, kind, text: `[${i}]`, ts: tick() });
      }
      const frames = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
        stopWhen: (list) => list.at(-1)?.data.liveSeq === seq,
      });
      const replay = frames.filter((f) => f.event === 'live').map((f) => f.data);
      assert.ok(replay.length <= 96);
      assert.deepEqual(replay.slice(0, 9).map((ev) => ev.liveSeq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
      assert.equal(replay[8]?.text, 'npm test 5');
      assert.deepEqual(replay[8]?.meta, { issueIds, callId: '5', summary: 'Run tests' });
      assert.deepEqual(replay.at(-1)?.meta?.issueIds, issueIds);
      assert.equal(replay.at(-1)?.kind, kind);
      assert.equal(replay.at(-1)?.text, Array.from({ length: 260 }, (_, i) => `[${i + 1}]`).join(''));
      assert.ok(replay.every((ev, i) => !i || Number(ev.liveSeq) > Number(replay[i - 1]?.liveSeq)));
    }
  });

  it('Round-2 fixes: monotonic liveSeq parity across live & replay, keepalive coalescing in 96-frame ring, and ghost turn eviction on runner crash', async () => {
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw.prepare(`UPDATE actors SET status = 'running', updated_at = ? WHERE id = 'root'`).run(now);
    });

    // (a) Live subscriber and reconnecting subscriber see identical monotonic (actorId, turnId, liveSeq)
    const liveStreamPromise = readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
      stopWhen: (list) => list.filter((f) => f.event === 'live').length >= 4,
      timeoutMs: 4_000,
    });
    for (let i = 0; i < 40 && getSyncResponseCacheStats(store).syncSubscribers === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    publishLiveEvent(store, { actorId: 'root', turnId: 'turn-r2-1', kind: 'thinking', text: 'Planning fix', ts: now + 1 });
    publishLiveEvent(store, {
      actorId: 'root', turnId: 'turn-r2-1', kind: 'tool_start', toolName: 'run_command',
      text: 'npm test', meta: { callId: 'call-1' }, ts: now + 2,
    });
    publishLiveEvent(store, {
      actorId: 'root', turnId: 'turn-r2-1', kind: 'tool_end', toolName: 'run_command',
      text: 'ok', meta: { callId: 'call-1' }, ts: now + 3,
    });
    publishLiveEvent(store, { actorId: 'root', turnId: 'turn-r2-1', kind: 'token', text: 'Hello ', ts: now + 4 });

    const liveDelivered = (await liveStreamPromise).filter((f) => f.event === 'live');
    assert.deepEqual(
      liveDelivered.map((f) => [f.data.turnId, f.data.liveSeq, f.data.kind, f.data.text]),
      [
        ['turn-r2-1', 1, 'thinking', 'Planning fix'],
        ['turn-r2-1', 2, 'tool_start', 'npm test'],
        ['turn-r2-1', 3, 'tool_end', 'ok'],
        ['turn-r2-1', 4, 'token', 'Hello '],
      ],
    );

    // (b) 150 consecutive status:'running' keepalives coalesce in place and do NOT evict earlier thinking/tool/token frames
    for (let i = 0; i < 150; i += 1) {
      publishLiveEvent(store, {
        actorId: 'root',
        turnId: 'turn-r2-1',
        kind: 'status',
        text: 'running',
        ...(i % 2 === 0 ? { meta: { callId: 'call-1', progress: `tick-${i}` } } : {}),
        ts: now + 100 + i,
      });
    }

    const replayedAfterKeepalives = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
      stopWhen: (list) => list.filter((f) => f.event === 'live').length >= 5,
      timeoutMs: 4_000,
    });
    const replayedLive = replayedAfterKeepalives.filter((f) => f.event === 'live');
    assert.equal(replayedLive.length, 5, '150 consecutive keepalives must coalesce into 1 trailing slot');
    assert.deepEqual(
      replayedLive.slice(0, 4).map((f) => [f.data.turnId, f.data.liveSeq, f.data.kind, f.data.text]),
      [
        ['turn-r2-1', 1, 'thinking', 'Planning fix'],
        ['turn-r2-1', 2, 'tool_start', 'npm test'],
        ['turn-r2-1', 3, 'tool_end', 'ok'],
        ['turn-r2-1', 4, 'token', 'Hello '],
      ],
    );
    assert.equal(replayedLive[4]?.data.kind, 'status');
    assert.equal(replayedLive[4]?.data.text, 'running');
    assert.equal(replayedLive[4]?.data.liveSeq, 154);

    // New turnId on same actor resets liveSeq back to 1
    publishLiveEvent(store, { actorId: 'root', turnId: 'turn-r2-2', kind: 'thinking', text: 'Second turn', ts: now + 500 });
    const turn2Replay = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
      stopWhen: (list) => list.some((f) => f.event === 'live' && f.data.turnId === 'turn-r2-2'),
      timeoutMs: 4_000,
    });
    const turn2Live = turn2Replay.filter((f) => f.event === 'live');
    assert.equal(turn2Live.length, 1);
    assert.equal(turn2Live[0]?.data.liveSeq, 1);

    // (c) Simulated runner crash: SQLite actor status transitions to 'idle' with NO terminal live event
    //     -> openSseStream evicts ghost turn directly and replays 0 ghost frames for 'root'
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('worker-alive', 'worker', 'Worker Alive', 'root', NULL, 'running', 'mock', '/ws', -1, 0, ?)`,
        )
        .run(now + 590);
      kdb.raw.prepare(`UPDATE actors SET status = 'idle', updated_at = ? WHERE id = 'root'`).run(now + 600);
    });
    // Publish after 'root' so 'worker-alive' is ordered after 'root' in activeLiveTurns
    publishLiveEvent(store, { actorId: 'worker-alive', turnId: 'turn-alive-1', kind: 'thinking', text: 'still running', ts: now + 601 });
    const afterCrashFrames = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
      stopWhen: (list) => list.some((f) => f.event === 'live' && f.data.actorId === 'worker-alive'),
      timeoutMs: 4_000,
    });
    assert.equal(
      afterCrashFrames.filter((f) => f.event === 'live' && f.data.actorId === 'root').length,
      0,
      'ghost active turn for idle/crashed actor must be evicted by openSseStream and never replayed',
    );
    assert.equal(
      afterCrashFrames.filter((f) => f.event === 'live' && f.data.actorId === 'worker-alive').length,
      1,
    );

    // Late fire-and-forget status:'running' keepalive for idle 'root' must NOT resurrect a ghost turn
    publishLiveEvent(store, { actorId: 'root', turnId: 'turn-r2-2', kind: 'status', text: 'running', ts: now + 605 });
    const afterLateKeepalive = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
      stopWhen: (list) => list.some((f) => f.event === 'live' && f.data.actorId === 'worker-alive'),
      timeoutMs: 4_000,
    });
    assert.equal(
      afterLateKeepalive.filter((f) => f.event === 'live' && f.data.actorId === 'root').length,
      0,
      'late keepalive after turn exit must not resurrect ghost active turn',
    );
  });

  it('emits named event: ping keepalive frames (preserving: ping comment) on /api/sync/stream', async () => {
    const pingGw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(tmpDir, 'settings-ping.json'),
      socketPath: path.join(tmpDir, 'kernel-ping.sock'),
      ssePollMs: 20,
      sseHeartbeatMs: 50,
      outbound: { log: () => {} },
    });
    const addr = await pingGw.start();
    try {
      // 1. Verify raw SSE frame includes both `: ping` comment and named `event: ping` + JSON `data`
      const rawController = new AbortController();
      const rawTimer = setTimeout(() => rawController.abort(), 3_000);
      let rawText = '';
      try {
        const res = await fetch(`${addr.url}/api/sync/stream?since=0`, { signal: rawController.signal });
        assert.equal(res.status, 200);
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        while (!rawText.includes('event: ping')) {
          const { value, done } = await reader.read();
          if (done) break;
          rawText += decoder.decode(value, { stream: true });
        }
        rawController.abort();
      } finally {
        clearTimeout(rawTimer);
      }
      assert.match(rawText, /: ping \d+\nevent: ping\ndata: \{"ts":\d+\}\n\n/);

      // 2. Parsed frames on /api/sync/stream receive `event: ping` with numeric `ts`
      const syncFrames = await readSseUntil(`${addr.url}/api/sync/stream?since=0`, {
        stopWhen: (list) => list.some((f) => f.event === 'ping'),
        timeoutMs: 3_000,
      });
      const syncPing = syncFrames.find((f) => f.event === 'ping');
      assert.ok(syncPing, 'expected named ping event on /api/sync/stream');
      assert.equal(typeof syncPing.data.ts, 'number');
    } finally {
      await pingGw.close();
    }
  });

  it('preserves >96 active-turn frames on reconnect and reports meta.truncatedStepsCount only when >512 unpaired steps overflow', async () => {
    const now = Date.now();
    kdb.raw.prepare(`UPDATE actors SET status = 'running', updated_at = ? WHERE id = 'root'`).run(now);
    assert.equal(MAX_ACTIVE_LIVE_EVENTS_PER_ACTOR, 512);

    // 1. 120 tool steps (240 frames) + streaming token output: exceeds old 96-frame cap, zero drops
    let tick = 0;
    for (let i = 1; i <= 120; i += 1) {
      const callId = `step-${i}`;
      publishLiveEvent(store, {
        actorId: 'root',
        turnId: 'turn-long-120',
        kind: 'tool_start',
        toolName: 'run_command',
        text: `cmd ${i}`,
        meta: { callId },
        ts: now + ++tick,
      });
      publishLiveEvent(store, {
        actorId: 'root',
        turnId: 'turn-long-120',
        kind: 'tool_end',
        toolName: 'run_command',
        text: `ok ${i}`,
        meta: { callId },
        ts: now + ++tick,
      });
    }
    publishLiveEvent(store, {
      actorId: 'root',
      turnId: 'turn-long-120',
      kind: 'token',
      text: 'final streaming draft',
      ts: now + ++tick,
    });

    const frames120 = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
      stopWhen: (list) => list.some((f) => f.event === 'live' && f.data.text === 'final streaming draft'),
      timeoutMs: 6_000,
    });
    const replay120 = frames120.filter((f) => f.event === 'live' && f.data.turnId === 'turn-long-120');
    assert.equal(replay120.length, 241);
    assert.equal(replay120[0]?.data.text, 'cmd 1');
    assert.equal(replay120.at(-1)?.data.text, 'final streaming draft');
    assert.equal((replay120[0]?.data.meta as Record<string, unknown> | undefined)?.truncatedStepsCount, undefined);

    // 2. Overflow >512 unpaired tool_start frames + trailing token: preserves latest token & marks truncatedStepsCount
    const totalUnpaired = MAX_ACTIVE_LIVE_EVENTS_PER_ACTOR + 30;
    for (let i = 1; i <= totalUnpaired; i += 1) {
      publishLiveEvent(store, {
        actorId: 'root',
        turnId: 'turn-overflow-512',
        kind: 'tool_start',
        toolName: 'read_file',
        text: `file-${i}`,
        meta: { callId: `u-${i}` },
        ts: now + 10_000 + i,
      });
    }
    publishLiveEvent(store, {
      actorId: 'root',
      turnId: 'turn-overflow-512',
      kind: 'token',
      text: 'preserved-tail-token',
      ts: now + 20_000,
    });

    const framesOverflow = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
      stopWhen: (list) => list.some((f) => f.event === 'live' && f.data.text === 'preserved-tail-token'),
      timeoutMs: 6_000,
    });
    const replayOverflow = framesOverflow.filter((f) => f.event === 'live' && f.data.turnId === 'turn-overflow-512');
    assert.equal(replayOverflow.length, MAX_ACTIVE_LIVE_EVENTS_PER_ACTOR);
    assert.equal(replayOverflow.at(-1)?.data.kind, 'token');
    assert.equal(replayOverflow.at(-1)?.data.text, 'preserved-tail-token');
    const firstMeta = replayOverflow[0]?.data.meta as Record<string, unknown> | undefined;
    assert.ok(typeof firstMeta?.truncatedStepsCount === 'number' && firstMeta.truncatedStepsCount >= 31);
  });
});
