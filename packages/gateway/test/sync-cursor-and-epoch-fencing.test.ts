import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { KernelClient, type KernelDb, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { GatewayServer } from '../src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import type { RouteContext } from '../src/routes/context.ts';
import { handleSyncAndSse, publishLiveEvent } from '../src/routes/sync-and-sse.ts';
import { buildCompatBootstrap, buildCompatSyncResponse } from '../src/routes/sync-vnext-compat.ts';
import { ActorWorkBasisBatch, clearActorWorkBasisCache, fenceActorWorkBasisEpoch, registerWorkBasisChangeListener } from '../src/routes/sync-vnext-mappers.ts';
import { waitFor } from './helpers/async.ts';
import { fetchJson, readSseEvents } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe("High-concurrency sync write churn and 250ms projection cache", () => {
  const projections = [
    ['/api/bootstrap', 'batchLoadOwnerIssueState'],
    ['/api/sync', 'getSync'],
  ] as const;

  async function startWorkers(t: TestContext) {
    const stack = await startGatewayStack({
      seed(db) {
        const insert = db.raw.prepare(
          "INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES (?, 'worker', ?, 'root', 'idle', ?)",
        );
        for (let i = 0; i < 40; i++) insert.run(`w-${i}`, `Worker ${i}`, Date.now());
      },
    });
    const kernel = new KernelClient(stack.socketPath);
    t.after(async () => {
      await kernel.close();
      await stack.cleanup();
    });
    await kernel.connect();
    const { store } = stack.gateway;
    // Keep the 500ms churn detector and 250ms response window deterministic
    // even when parallel suites stall the host. RPC, SQLite and HTTP are real.
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const advance = (ms: number) => { now += ms; };
    let i = 0;
    async function patch() {
      const dv = store.getDataVersion();
      await kernel.request({ op: 'actor.patch', actorId: `w-${i++}`, patch: { status: 'running' } });
      assert.notEqual(store.getDataVersion(), dv);
    }
    async function read(path: string) {
      const { status, body } = await fetchJson(stack.baseUrl + path);
      assert.equal(status, 200);
      return body;
    }
    async function warmChurn() {
      for (let n = 0; n < 25; n++) {
        if (n > 0 && n <= 10) await patch();
        advance(4);
        await read('/api/feed?limit=1');
      }
    }
    return { stack, kernel, store, patch, read, warmChurn, advance };
  }

  it('40 workers, 10 alternating commits and GETs per route reuse the 250ms response', async t => {
    const { store, patch, read, warmChurn, advance } = await startWorkers(t);
    await warmChurn();
    const routes = [['/api/feed?scope=main&limit=50', 'getFeed'], ...projections] as const;
    const misses: number[] = [];
    for (const [path, method] of routes) {
      const spy = t.mock.method(store, method);
      await read(path);
      assert.equal(spy.mock.callCount(), 1);
      spy.mock.resetCalls();
      const start = performance.now();
      for (let i = 0; i < 10; i++) {
        await patch();
        advance(5);
        await read(path);
      }
      misses.push(spy.mock.callCount());
      t.diagnostic(`${path}: ${spy.mock.callCount()}/10 recomputed in ${(performance.now() - start).toFixed(1)}ms`);
      spy.mock.restore();
    }
    assert.deepEqual(misses, [0, 0, 0]);
  });

  it('both projections refresh at 250ms, coalesce for 1-2 tab readers during write bursts, and stay instant on low-rate writes', async t => {
    const { stack, store, patch, read, warmChurn, advance } = await startWorkers(t);
    await warmChurn();
    const readSeqs = () => Promise.all(projections.map(async ([path]) => (await read(path)).seq));
    const latest = () => projections.map(() => stack.db.getLatestSyncSeq());
    const warm = await readSeqs();
    await patch();
    advance(249);
    assert.deepEqual(await readSeqs(), warm);
    assert.notEqual(warm[0], stack.db.getLatestSyncSeq());
    advance(1);
    assert.deepEqual(await readSeqs(), latest());

    // After a quiet window (>500ms), low-rate writes (<5 commits in 500ms) still refresh immediately.
    advance(501);
    for (let n = 0; n < 4; n++) {
      await patch();
      assert.deepEqual(await readSeqs(), latest());
    }

    // Once write churn crosses the 5-commit threshold in 500ms, even 1-2 browser tabs (just 2 GETs,
    // far below the old 25-read storm threshold) hit the 250ms coalesce window instead of 0% hits.
    advance(501);
    const [projPath, projMethod] = projections[0]!;
    const spy = t.mock.method(store, projMethod);
    await read(projPath);
    spy.mock.resetCalls();
    for (let n = 0; n < 5; n++) {
      await patch();
      await read(projPath);
    }
    const callsBeforeBurstRead = spy.mock.callCount();
    // Next 4 rapid commits + 1-2 tab reads within 50ms must serve from warm 250ms coalesce cache.
    for (let n = 0; n < 4; n++) {
      await patch();
      advance(10);
      await read(projPath);
    }
    assert.equal(spy.mock.callCount(), callsBeforeBurstRead, '1-2 tab reads during write burst must reuse 250ms coalesced cache');
    spy.mock.restore();
  });

  it('a work-basis signature change breaks through the warm cache during churn', async t => {
    const { stack, kernel, store, patch, read, warmChurn } = await startWorkers(t);
    const dir = stack.workDir;
    fs.mkdirSync(dir);
    execFileSync('git', ['init', '-q', dir]);
    t.after(clearActorWorkBasisCache);
    await kernel.request({ op: 'actor.patch', actorId: 'w-0', patch: { workDir: dir } });
    await warmChurn();
    const refreshDir = async () => {
      const batch = new ActorWorkBasisBatch();
      batch.add(dir, {}, {}, { status: 'running', updatedAt: Date.now() });
      await batch.resolve();
    };
    await refreshDir();
    const dirty = async () => {
      const actors = (await read('/api/bootstrap')).actors as Array<{ id: string; meta?: { dirty?: boolean } }>;
      return actors.find(a => a.id === 'w-0')?.meta?.dirty;
    };
    const spy = t.mock.method(store, 'batchLoadOwnerIssueState');
    assert.equal(await dirty(), false);
    await patch();
    assert.equal(await dirty(), false);
    assert.equal(spy.mock.callCount(), 1);

    // Eviction changes wbSig before any probe listener fires. The next
    // non-blocking read must rebuild, then the completed probe invalidates it.
    fs.writeFileSync(path.join(dir, 'untracked.txt'), 'dirty');
    clearActorWorkBasisCache();
    await patch();
    await dirty();
    assert.equal(spy.mock.callCount(), 2);
    await refreshDir();
    assert.equal(await dirty(), true);
    assert.equal(spy.mock.callCount(), 3);
  });

  for (const [path, method] of projections) {
    for (const churn of [false, true]) {
      const policy = churn ? 'shares under high churn' : 'isolates under low churn';
      it(`${path} across commits in flight — ${policy}`, { timeout: 10_000 }, async t => {
        const { stack, store, patch, read, warmChurn } = await startWorkers(t);
        if (churn) await warmChurn();
        const spy = t.mock.method(store, method);
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        t.signal.addEventListener('abort', () => release.resolve(), { once: true });
        const resolve = ActorWorkBasisBatch.prototype.resolve;
        t.mock.method(ActorWorkBasisBatch.prototype, 'resolve', async function (this: ActorWorkBasisBatch) {
          await resolve.call(this);
          started.resolve();
          await release.promise;
        });
        const first = read(path);
        await started.promise;
        await patch();
        // Release only after the second request has observed the new version
        // and completed its synchronous in-flight lookup.
        const getDv = store.getDataVersion.bind(store);
        t.mock.method(store, 'getDataVersion', () => {
          setImmediate(release.resolve);
          return getDv();
        }, { times: 1 });
        const [before, after] = await Promise.all([first, read(path)]);
        assert.equal(spy.mock.callCount(), churn ? 1 : 2);
        assert.equal(after.seq, churn ? before.seq : stack.db.getLatestSyncSeq());
        assert.notEqual(before.seq, stack.db.getLatestSyncSeq());
      });
    }
  }
});

describe('pre-migration db_epoch refresh', () => {
  it('reconciles a bootstrap fallback after Kernel migrates the same WAL database', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5358-pre-migration-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });

    let gateway: GatewayServer | undefined;
    let kernelDb: KernelDb | undefined;
    let kernelServer: KernelServer | undefined;
    let inboxSeq = 0;
    try {
      // Build a complete legacy-shaped database first, then remove only the
      // metadata row that the later Kernel startup migration will recreate.
      const legacyDb = openKernelDb(dbPath);
      try {
        const now = Date.now();
        legacyDb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at)
                    VALUES ('root', 'root', 'Root', 'idle', ?, ?)`)
          .run(workDir, now);
        const insert = legacyDb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
           VALUES ('user', 'root', 'post', ?, 'normal', ?, ?)`,
        );
        inboxSeq = Number(insert.run(JSON.stringify({ text: 'legacy message' }), now, now).lastInsertRowid);
        legacyDb.appendSyncAction('inbox', `inbox:${inboxSeq}`, 'upsert', { seq: inboxSeq }, now);
        legacyDb.raw.prepare(`DELETE FROM kernel_meta WHERE key = 'db_epoch'`).run();
      } finally {
        legacyDb.close();
      }

      gateway = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        uploadsDir: path.join(dir, 'uploads'),
        attachmentsDir: path.join(dir, 'attachments'),
        requireAuth: false,
        autoDiscoverPlugins: false,
        ssePollMs: 15,
        sseHeartbeatMs: 60_000,
        buildId: 'leaf-vnext@i5358',
      });
      const { url } = await gateway.start();

      const beforeMigration = await fetch(`${url}/api/bootstrap`);
      assert.equal(beforeMigration.status, 200);
      const beforeBody = (await beforeMigration.json()) as { dbEpoch?: string };
      const fallbackEpoch = beforeBody.dbEpoch;
      assert.ok(fallbackEpoch, 'legacy bootstrap must expose a temporary dbEpoch');

      // Kernel startup runs against the already-open Gateway WAL reader and
      // persists the real epoch without restarting Gateway.
      kernelDb = openKernelDb(dbPath);
      kernelServer = new KernelServer(kernelDb, {
        socketPath,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
      });
      await kernelServer.start();
      const realEpoch = String(
        (kernelDb.raw.prepare(`SELECT val FROM kernel_meta WHERE key = 'db_epoch'`).get() as { val: string }).val,
      );
      assert.ok(realEpoch);
      assert.notEqual(realEpoch, fallbackEpoch);

      const afterMigration = await fetch(`${url}/api/bootstrap`);
      assert.equal(afterMigration.status, 200);
      const afterBody = (await afterMigration.json()) as { dbEpoch?: string };
      assert.equal(afterBody.dbEpoch, realEpoch, 'bootstrap must stop serving the pre-migration fallback');

      const staleSync = await fetch(`${url}/api/sync?since=0&dbEpoch=${encodeURIComponent(fallbackEpoch)}`);
      assert.equal(staleSync.status, 410);
      const staleSyncBody = (await staleSync.json()) as { code?: string; reason?: string; dbEpoch?: string };
      assert.equal(staleSyncBody.code, 'reset_required');
      assert.equal(staleSyncBody.reason, 'db_epoch_mismatch');
      assert.equal(staleSyncBody.dbEpoch, realEpoch);

      const staleStream = await fetch(
        `${url}/api/sync/stream?since=0&dbEpoch=${encodeURIComponent(fallbackEpoch)}`,
      );
      assert.equal(staleStream.status, 410);
      await staleStream.arrayBuffer();

      const deleteResponse = await fetch(
        `${url}/api/inbox/${inboxSeq}?confirm=true&dbEpoch=${encodeURIComponent(realEpoch)}`,
        { method: 'DELETE' },
      );
      assert.equal(deleteResponse.status, 200, await deleteResponse.text());
      assert.equal(
        (
          kernelDb.raw.prepare(`SELECT 1 AS present FROM inbox WHERE seq = ?`).get(inboxSeq) as
            | { present?: number }
            | undefined
        )?.present,
        undefined,
      );

      const sync = await fetch(`${url}/api/sync?since=0&dbEpoch=${encodeURIComponent(realEpoch)}`);
      assert.equal(sync.status, 200);
      const syncBody = (await sync.json()) as { dbEpoch?: string };
      assert.equal(syncBody.dbEpoch, realEpoch);

      const streamEvents = await readSseEvents(
        `${url}/api/sync/stream?since=0&dbEpoch=${encodeURIComponent(realEpoch)}`,
        { count: 1, timeoutMs: 3000 },
      );
      assert.equal(streamEvents[0]?.event, 'db_epoch');
      assert.equal(streamEvents[0]?.data.dbEpoch, realEpoch);

      // A stream that was already open on the real epoch must also stop before
      // replaying actions from a rotated workspace and tell the client which
      // epoch to use on reconnect.
      const rotatedEpoch = `${realEpoch}-rotated`;
      const rotatedStreamEvents = await readSseEvents(
        `${url}/api/sync/stream?since=0&dbEpoch=${encodeURIComponent(realEpoch)}`,
        {
          count: 1,
          timeoutMs: 1000,
          onConnected: () => {
            kernelDb!.raw
              .prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('db_epoch', ?, ?)`)
              .run(rotatedEpoch, Date.now());
          },
          predicate: event => event.event === 'reset',
        },
      );
      assert.equal(rotatedStreamEvents[0]?.data.reason, 'db_epoch_mismatch');
      assert.equal(rotatedStreamEvents[0]?.data.dbEpoch, rotatedEpoch);
    } finally {
      if (gateway) await gateway.close({ drainTimeoutMs: 0 });
      if (kernelServer) await kernelServer.close();
      kernelDb?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Sync cursor sharing and SSE epoch ring fencing", () => {
  class TestSseResponse extends EventEmitter {
    readonly chunks: string[] = [];
    writableEnded = false;
    destroyed = false;
    writableLength = 0;

    writeHead(): this { return this; }
    flushHeaders(): void {}
    write(chunk: Buffer | string): boolean {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk);
      return true;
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

  function makeContext(store: GatewayRoStore, dbPath: string): RouteContext {
    const dir = path.dirname(dbPath);
    const config = loadGatewayConfig({
      stateDbPath: dbPath,
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      host: '127.0.0.1',
      port: 0,
      ssePollMs: 20,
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
      env: {},
    };
  }

  function makeRequest(): IncomingMessage {
    const req = new EventEmitter() as IncomingMessage;
    req.headers = {};
    return req;
  }

  describe('sync cursor sharing and database-epoch fences', () => {
    it('shares actor hydration across 40 staggered 500-action windows while preserving cursors', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5418-sync-share-'));
      const dbPath = path.join(dir, 'state.db');
      const kernelDb = openKernelDb(dbPath);
      const now = Date.now();
      const actorId = 'actor-share';
      kernelDb.raw.prepare(
        `INSERT INTO actors(id, kind, name, status, updated_at) VALUES (?, 'worker', ?, 'idle', ?)`,
      ).run(actorId, actorId, now);
      kernelDb.inTransaction(() => {
        for (let seq = 1; seq <= 540; seq += 1) {
          kernelDb.appendSyncAction('actor', actorId, 'upsert', { id: actorId, seq }, now + seq);
        }
      });
      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      let actorLookupCount = 0;
      const prepare = store.db.prepare.bind(store.db);
      store.db.prepare = ((sql: string) => {
        if (/FROM actors WHERE id IN/i.test(sql)) actorLookupCount += 1;
        return prepare(sql);
      }) as typeof store.db.prepare;

      try {
        const first = buildCompatSyncResponse(store, 0, 500) as { seq: number; actions: Array<{ seq: number }> };
        assert.equal(first.actions.length, 500);
        assert.equal(first.actions[0]?.seq, 1);
        assert.equal(first.actions.at(-1)?.seq, 500);
        const warm = buildCompatSyncResponse(store, 0, 500);
        assert.deepEqual(warm.actions, first.actions);
        assert.ok(first.actions.every(a => !Object.hasOwn(a, 'entity_type') && !Object.hasOwn(a, 'entity_id')));
        for (let since = 1; since < 40; since += 1) {
          const page = buildCompatSyncResponse(store, since, 500) as { seq: number; actions: Array<{ seq: number }> };
          assert.equal(page.actions.length, 500);
          assert.equal(page.actions[0]?.seq, since + 1);
          assert.equal(page.actions.at(-1)?.seq, since + 500);
        }
        // One actor row lookup hydrates the shared tail. The 40 overlapping
        // windows must not repeat the same SQLite actor lookup per request.
        assert.equal(actorLookupCount, 1);
      } finally {
        store.close();
        kernelDb.close();
      }
    });

    it('bootstrap skips timer enumeration and inbox timer ref queries', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5433-bootstrap-'));
      const dbPath = path.join(dir, 'state.db');
      const kernelDb = openKernelDb(dbPath);
      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      let timerCalls = 0;
      const listTimers = store.listTimers.bind(store);
      store.listTimers = () => {
        timerCalls += 1;
        return listTimers();
      };
      let refLookupCount = 0;
      const prepare = store.db.prepare.bind(store.db);
      store.db.prepare = ((sql: string) => {
        if (/SELECT (?:seq, )?ref_id FROM inbox WHERE seq/i.test(sql)) refLookupCount += 1;
        return prepare(sql);
      }) as typeof store.db.prepare;

      try {
        buildCompatBootstrap(store);
        buildCompatBootstrap(store, { includeClosed: true });
        assert.equal(timerCalls, 0);
        assert.equal(refLookupCount, 0);
      } finally {
        store.close();
        kernelDb.close();
      }
    });

    it('drops old SSE ring/frame entries when dbEpoch changes with the same seq', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5428-sync-epoch-'));
      const dbPath = path.join(dir, 'state.db');
      const kernelDb = openKernelDb(dbPath);
      const now = Date.now();
      kernelDb.appendSyncAction('inbox', '1', 'upsert', {}, now);
      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      const ctx = makeContext(store, dbPath);
      const oldReq = makeRequest();
      const oldRes = new TestSseResponse();

      try {
        await handleSyncAndSse({
          ctx,
          req: oldReq,
          res: oldRes as unknown as ServerResponse,
          method: 'GET',
          url: new URL('http://127.0.0.1/api/sync/stream?since=0'),
          pathname: '/api/sync/stream',
        });
        assert.match(oldRes.chunks.join(''), /internal:inbox:1/);
        oldReq.emit('close');

        const nextEpoch = `epoch-${Math.random().toString(16).slice(2)}`;
        kernelDb.inTransaction(() => {
          kernelDb.raw.prepare('DELETE FROM sync_actions').run();
          kernelDb.raw.prepare("DELETE FROM sqlite_sequence WHERE name = 'sync_actions'").run();
          kernelDb.raw.prepare(
            `INSERT INTO kernel_meta(key, val, updated_at) VALUES ('db_epoch', ?, ?)
             ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
          ).run(nextEpoch, Date.now());
          kernelDb.appendSyncAction(
            'issue',
            'I9',
            'upsert',
            { id: 'I9', title: 'fresh issue', status: 'todo' },
            Date.now(),
          );
        });

        const freshReq = makeRequest();
        const freshRes = new TestSseResponse();
        await handleSyncAndSse({
          ctx,
          req: freshReq,
          res: freshRes as unknown as ServerResponse,
          method: 'GET',
          url: new URL('http://127.0.0.1/api/sync/stream?since=0'),
          pathname: '/api/sync/stream',
        });
        const fresh = freshRes.chunks.join('');
        assert.doesNotMatch(fresh, /internal:inbox:1/);
        assert.match(fresh, /"entityId":"I9"/);
        freshReq.emit('close');
      } finally {
        for (const close of [...ctx.activeSseCloseFns]) close();
        store.close();
        kernelDb.close();
      }
    });
  });
});

describe("Sync page retry, object isolation, and drain epoch fencing", () => {
  class FakeResponse extends EventEmitter {
    readonly chunks: string[] = [];
    writableEnded = false;
    destroyed = false;
    headersSent = false;
    writableLength = 0;
    private writes = 0;
    private readonly shouldBackpressure: (chunk: string, writeNum: number) => boolean;
    constructor(shouldBackpressure: (chunk: string, writeNum: number) => boolean = () => false) {
      super();
      this.shouldBackpressure = shouldBackpressure;
    }
    writeHead(): this { this.headersSent = true; return this; }
    flushHeaders(): void { this.headersSent = true; }
    write(chunk: Buffer | string): boolean {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      this.chunks.push(text);
      this.writes += 1;
      return !this.shouldBackpressure(text, this.writes);
    }
    end(): this { this.writableEnded = true; return this; }
    destroy(): this { this.destroyed = true; return this; }
  }

  function makeContext(store: GatewayRoStore, dbPath: string): RouteContext {
    const dir = path.dirname(dbPath);
    const config = loadGatewayConfig({
      stateDbPath: dbPath,
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      host: '127.0.0.1',
      port: 0,
      ssePollMs: 20,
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
      env: {},
    };
  }

  function makeRequest(): IncomingMessage {
    const req = new EventEmitter() as IncomingMessage;
    req.headers = {};
    req.method = 'GET';
    return req;
  }

  function setDbEpochAndClearSync(kernelDb: ReturnType<typeof openKernelDb>, dbEpoch: string): void {
    kernelDb.inTransaction(() => {
      kernelDb.raw.prepare('DELETE FROM inbox').run();
      kernelDb.raw.prepare('DELETE FROM sync_actions').run();
      kernelDb.raw.prepare("DELETE FROM sqlite_sequence WHERE name = 'sync_actions'").run();
      kernelDb.raw.prepare(
        `INSERT INTO kernel_meta(key, val, updated_at) VALUES ('db_epoch', ?, ?)
         ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
      ).run(dbEpoch, Date.now());
    });
  }

  function closeStore(store: GatewayRoStore, kernelDb: ReturnType<typeof openKernelDb>, dir: string): void {
    store.close();
    kernelDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  describe('sync epoch fencing, object isolation, and expiry', () => {
    it('retries an /api/sync page when the store resets after getSync returns', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5467-page-'));
      const dbPath = path.join(dir, 'state.db');
      const kernelDb = openKernelDb(dbPath);
      const oldNow = Date.now();
      kernelDb.raw.prepare(
        `INSERT INTO inbox(seq, target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
         VALUES (1, 'user', 'harness', 'alarm', ?, 'normal', ?, ?)`,
      ).run(JSON.stringify({ text: 'OLD' }), oldNow, oldNow);
      kernelDb.appendSyncAction('inbox', '1', 'upsert', { senderId: 'harness', kind: 'alarm' }, oldNow);
      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      const originalGetSync = store.getSync.bind(store);
      let reset = false;
      store.getSync = ((since: number, limit: number) => {
        const page = originalGetSync(since, limit);
        if (!reset) {
          reset = true;
          setDbEpochAndClearSync(kernelDb, 'epoch-new-page');
          kernelDb.raw.prepare(
            `INSERT INTO inbox(seq, target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
             VALUES (1, 'user', 'root', 'issue_say', ?, 'normal', ?, ?)`,
          ).run(JSON.stringify({ text: 'NEW-visible' }), Date.now(), Date.now());
          kernelDb.appendSyncAction('inbox', '1', 'upsert', { senderId: 'root', kind: 'issue_say' }, Date.now());
        }
        return page;
      }) as typeof store.getSync;
      try {
        const response = buildCompatSyncResponse(store, 0, 1) as {
          dbEpoch: string;
          actions: Array<{ op: string; entityId: string; payload?: { text?: string } | null }>;
        };
        assert.equal(response.dbEpoch, 'epoch-new-page');
        assert.deepEqual(response.actions.map(action => [action.op, action.entityId, action.payload?.text]), [
          ['upsert', 'inbox:1', 'NEW-visible'],
        ]);
      } finally {
        closeStore(store, kernelDb, dir);
      }
    });

    it('drops a partial sync frame on drain after a workspace reset', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5468-partial-'));
      const dbPath = path.join(dir, 'state.db');
      const kernelDb = openKernelDb(dbPath);
      const oldText = `${'a'.repeat(1_200_000)}OLD_TAIL`;
      kernelDb.appendSyncAction('message', 'm1', 'upsert', { senderId: 'root', kind: 'say', text: oldText }, Date.now());
      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      const ctx = makeContext(store, dbPath);
      const req = makeRequest();
      const res = new FakeResponse((chunk) => chunk.includes('event: sync') && chunk.length > 500_000);
      try {
        await handleSyncAndSse({
          ctx,
          req,
          res: res as unknown as ServerResponse,
          method: 'GET',
          url: new URL('http://127.0.0.1/api/sync/stream?since=0&batch=1'),
          pathname: '/api/sync/stream',
        });
        assert.ok(res.chunks.some(chunk => chunk.includes('event: sync')));
        setDbEpochAndClearSync(kernelDb, 'epoch-partial-new');
        res.emit('drain');
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(res.destroyed, true);
        assert.doesNotMatch(res.chunks.join(''), /OLD_TAIL/);
      } finally {
        req.emit('close');
        for (const close of [...ctx.activeSseCloseFns]) close();
        closeStore(store, kernelDb, dir);
      }
    });

    it('drops queued live frames on drain after a workspace reset', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5468-live-'));
      const dbPath = path.join(dir, 'state.db');
      const kernelDb = openKernelDb(dbPath);
      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      const ctx = makeContext(store, dbPath);
      const req = makeRequest();
      let firstWrite = true;
      const res = new FakeResponse((_chunk, writeNum) => firstWrite && writeNum === 1);
      try {
        await handleSyncAndSse({
          ctx,
          req,
          res: res as unknown as ServerResponse,
          method: 'GET',
          url: new URL('http://127.0.0.1/api/sync/stream?since=0'),
          pathname: '/api/sync/stream',
        });
        firstWrite = false;
        publishLiveEvent(store, { actorId: 'worker-live', turnId: 'turn-1', kind: 'token', text: 'OLD-LIVE', ts: Date.now() });
        setDbEpochAndClearSync(kernelDb, 'epoch-live-new');
        res.emit('drain');
        await new Promise<void>(resolve => setImmediate(resolve));
        const body = res.chunks.join('');
        assert.equal(res.writableEnded, true);
        assert.doesNotMatch(body, /OLD-LIVE/);
        assert.match(body, /event: reset/);
      } finally {
        req.emit('close');
        for (const close of [...ctx.activeSseCloseFns]) close();
        closeStore(store, kernelDb, dir);
      }
    });

    it('never lets a reset during a yielded projection poison the new epoch cache', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5478-batch-'));
      const dbPath = path.join(dir, 'state.db');
      const kernelDb = openKernelDb(dbPath);
      const oldText = `OLD${' '.repeat(22_000)}`;
      kernelDb.inTransaction(() => {
        for (let seq = 1; seq <= 500; seq += 1) {
          kernelDb.appendSyncAction('message', `m${seq}`, 'upsert', {
            senderId: 'root', kind: 'say', text: `${oldText}${seq}`,
          }, Date.now() + seq);
        }
      });
      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      const ctx = makeContext(store, dbPath);
      const oldReq = makeRequest();
      const oldRes = new FakeResponse();
      let freshReq: IncomingMessage | undefined;
      let freshRes: FakeResponse | undefined;
      let freshDone: Promise<void> | undefined;
      try {
        freshDone = new Promise<void>(resolve => {
          setImmediate(async () => {
            setDbEpochAndClearSync(kernelDb, 'epoch-batch-new');
            kernelDb.inTransaction(() => {
              for (let seq = 1; seq <= 500; seq += 1) {
                kernelDb.appendSyncAction('message', `m${seq}`, 'upsert', {
                  senderId: 'root', kind: 'say', text: `NEW${seq}`,
                }, Date.now() + seq);
              }
            });
            freshReq = makeRequest();
            freshRes = new FakeResponse();
            await handleSyncAndSse({
              ctx,
              req: freshReq,
              res: freshRes as unknown as ServerResponse,
              method: 'GET',
              url: new URL('http://127.0.0.1/api/sync/stream?since=500&batch=1'),
              pathname: '/api/sync/stream',
            });
            resolve();
          });
        });
        await handleSyncAndSse({
          ctx,
          req: oldReq,
          res: oldRes as unknown as ServerResponse,
          method: 'GET',
          url: new URL('http://127.0.0.1/api/sync/stream?since=0&batch=1'),
          pathname: '/api/sync/stream',
        });
        await freshDone;
        assert.ok(oldRes.chunks.some(chunk => chunk.includes('event: reset')));
        const fresh = buildCompatSyncResponse(store, 499, 1) as {
          dbEpoch: string;
          actions: Array<{ payload?: { text?: string } }>;
        };
        assert.equal(fresh.dbEpoch, 'epoch-batch-new');
        assert.equal(fresh.actions[0]?.payload?.text, 'NEW500');
      } finally {
        oldReq.emit('close');
        freshReq?.emit('close');
        for (const close of [...ctx.activeSseCloseFns]) close();
        closeStore(store, kernelDb, dir);
      }
    });

    it('clones nested cached sync projections per caller', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5471-clone-'));
      const dbPath = path.join(dir, 'state.db');
      const kernelDb = openKernelDb(dbPath);
      const now = Date.now();
      kernelDb.raw.prepare(
        `INSERT INTO actors(id, kind, name, status, status_line, updated_at)
         VALUES ('worker-clone', 'worker', 'worker-clone', 'held', 'manual hold', ?)`,
      ).run(now);
      kernelDb.appendSyncAction('issue', 'I-clone', 'upsert', {
        id: 'I-clone', title: 'Original issue', nested: { x: 1 },
      }, now);
      kernelDb.appendSyncAction('actor', 'worker-clone', 'upsert', {
        id: 'worker-clone', clientMutationId: 'client-original', nested: { x: 2 },
      }, now + 1);
      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      try {
        const first = buildCompatSyncResponse(store, 0, 2) as { actions: Array<{ entityType: string; payload: any }> };
        const issue = first.actions.find(action => action.entityType === 'issue')!;
        const actor = first.actions.find(action => action.entityType === 'actor')!;
        issue.payload.title = 'mutated';
        issue.payload.nested.x = 99;
        actor.payload.clientMutationId = 'mutated-client';
        actor.payload.nested.x = 88;
        actor.payload.runtimeState.kind = 'mutated-runtime';

        const second = buildCompatSyncResponse(store, 0, 2) as { actions: Array<{ entityType: string; payload: any }> };
        const issueAgain = second.actions.find(action => action.entityType === 'issue')!;
        const actorAgain = second.actions.find(action => action.entityType === 'actor')!;
        assert.equal(issueAgain.payload.title, 'Original issue');
        assert.equal(issueAgain.payload.nested.x, 1);
        assert.equal(actorAgain.payload.clientMutationId, 'client-original');
        assert.equal(actorAgain.payload.nested.x, 2);
        assert.equal(actorAgain.payload.runtimeState.kind, 'held');
      } finally {
        closeStore(store, kernelDb, dir);
      }
    });

    it('ignores a late Git probe from the fenced epoch', async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5469-git-'));
      const probeDir = path.join(dir, 'workspace');
      fs.mkdirSync(probeDir);
      const realSpawn = childProcess.spawn;
      const held: Array<{ release: (stdout: string) => void }> = [];
      t.mock.method(childProcess, 'spawn', (file: string, args: string[], opts: childProcess.SpawnOptions) => {
        if (!Array.isArray(args) || !args.includes('status')) return realSpawn(file, args, opts);
        const stdout = new EventEmitter();
        const stderr = new EventEmitter();
        const child = Object.assign(new EventEmitter(), {
          stdout,
          stderr,
          kill: () => true,
        });
        held.push({
          release(output: string) {
            stdout.emit('data', Buffer.from(output));
            child.emit('close', 0);
          },
        });
        return child as unknown as childProcess.ChildProcess;
      });
      syncBuiltinESMExports();
      const updates: Array<{ dir: string; value: Record<string, unknown> | null }> = [];
      const unregister = registerWorkBasisChangeListener(update => {
        updates.push({ dir: update.dir, value: update.value });
      });
      clearActorWorkBasisCache();
      try {
        const oldTarget: Record<string, unknown> = {};
        const oldBatch = new ActorWorkBasisBatch();
        oldBatch.add(probeDir, oldTarget, {}, { id: 'worker-epoch', status: 'idle', updatedAt: 1 });
        const oldResolve = oldBatch.resolve();
        await waitFor(() => held.length >= 1, 1_000, 5);

        fenceActorWorkBasisEpoch();
        const newTarget: Record<string, unknown> = {};
        const newBatch = new ActorWorkBasisBatch();
        newBatch.add(probeDir, newTarget, {}, { id: 'worker-epoch', status: 'idle', updatedAt: 2 });
        const newResolve = newBatch.resolve();
        await waitFor(() => held.length >= 2, 1_000, 5);

        held[0]!.release('# branch.head old-branch\n# branch.oid 1111111111111111111111111111111111111111\n? old.txt\n');
        await oldResolve;
        held[1]!.release('# branch.head new-branch\n# branch.oid 2222222222222222222222222222222222222222\n');
        await newResolve;

        assert.equal((newTarget.meta as { branch?: string } | undefined)?.branch, 'new-branch');
        assert.equal(updates.filter(update => update.dir === probeDir).length, 1);
        assert.equal((updates[0]?.value as { branch?: string } | null)?.branch, 'new-branch');
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        unregister();
        clearActorWorkBasisCache();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('expires delayed inbox and cooldown projections without a data-version write', () => {
      const originalNow = Date.now;
      let clock = 1_700_000_000_000;
      Date.now = () => clock;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5472-expiry-'));
      const dbPath = path.join(dir, 'state.db');
      const kernelDb = openKernelDb(dbPath);
      try {
        kernelDb.raw.prepare(
          `INSERT INTO actors(id, kind, name, status, status_line, updated_at)
           VALUES ('worker-expiry', 'worker', 'worker-expiry', 'idle', '[cooldown until=1700000001000] test', ?)`,
        ).run(clock);
        kernelDb.appendSyncAction('actor', 'worker-expiry', 'upsert', { id: 'worker-expiry' }, clock);
        const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
        try {
          const before = buildCompatSyncResponse(store, 0, 1) as { actions: Array<{ payload: any }> };
          assert.equal(before.actions[0]?.payload?.runtimeState?.kind, 'cooldown');
          clock = 1_700_000_002_000;
          const after = buildCompatSyncResponse(store, 0, 1) as { actions: Array<{ payload: any }> };
          assert.equal(after.actions[0]?.payload?.runtimeState, null);
        } finally {
          store.close();
        }
      } finally {
        Date.now = originalNow;
        kernelDb.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }

      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5472-deliver-'));
      const dbPath2 = path.join(dir2, 'state.db');
      const kernelDb2 = openKernelDb(dbPath2);
      const store2 = new GatewayRoStore({ dbPath: dbPath2, tracesDir: path.join(dir2, 'traces') });
      clock = 1_700_000_000_000;
      Date.now = () => clock;
      try {
        kernelDb2.raw.prepare(
          `INSERT INTO inbox(seq, target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
           VALUES (1, 'user', 'root', 'issue_say', ?, 'normal', 1700000001000, 1700000000000)`,
        ).run(JSON.stringify({ text: 'delayed-visible' }));
        kernelDb2.appendSyncAction('inbox', '1', 'upsert', { senderId: 'root', kind: 'issue_say' }, 1700000000000);
        const before = buildCompatSyncResponse(store2, 0, 1) as { actions: Array<{ op: string; entityId: string }> };
        assert.deepEqual(before.actions.map(action => [action.op, action.entityId]), [['delete', 'internal:inbox:1']]);
        clock = 1_700_000_002_000;
        const after = buildCompatSyncResponse(store2, 0, 1) as { actions: Array<{ op: string; entityId: string; payload?: { text?: string } }> };
        assert.deepEqual(after.actions.map(action => [action.op, action.entityId, action.payload?.text]), [
          ['upsert', 'inbox:1', 'delayed-visible'],
        ]);
      } finally {
        Date.now = originalNow;
        closeStore(store2, kernelDb2, dir2);
      }
    });
  });
});

describe("Bootstrap, shared projection, and SSE open epoch fences", () => {
  class FakeResponse extends EventEmitter {
    readonly chunks: string[] = [];
    readonly headers: Record<string, string | number> = {};
    statusCode = 200;
    writableEnded = false;
    destroyed = false;
    headersSent = false;
    writableLength = 0;

    setHeader(name: string, value: string | number): void { this.headers[name.toLowerCase()] = value; }
    writeHead(statusCode: number, headers: Record<string, string | number> = {}): this {
      this.statusCode = statusCode;
      this.headersSent = true;
      Object.assign(this.headers, headers);
      return this;
    }
    flushHeaders(): void { this.headersSent = true; }
    write(chunk: Buffer | string): boolean {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk);
      return true;
    }
    end(chunk?: Buffer | string): this {
      if (chunk) this.write(chunk);
      this.writableEnded = true;
      return this;
    }
    destroy(): this {
      this.destroyed = true;
      this.writableEnded = true;
      return this;
    }
  }

  interface Fixture {
    dir: string;
    dbPath: string;
    kernelDb: ReturnType<typeof openKernelDb>;
    store: GatewayRoStore;
    ctx: RouteContext;
  }

  function makeRequest(): IncomingMessage {
    const req = new EventEmitter() as IncomingMessage;
    req.headers = {};
    req.method = 'GET';
    return req;
  }

  function makeContext(store: GatewayRoStore, dbPath: string): RouteContext {
    const dir = path.dirname(dbPath);
    const config = loadGatewayConfig({
      stateDbPath: dbPath,
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      host: '127.0.0.1',
      port: 0,
      ssePollMs: 20,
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
      env: {},
    };
  }

  function createFixture(prefix: string, dbEpoch: string): Fixture {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const dbPath = path.join(dir, 'state.db');
    const kernelDb = openKernelDb(dbPath);
    kernelDb.raw
      .prepare("INSERT OR REPLACE INTO kernel_meta(key, val, updated_at) VALUES ('db_epoch', ?, ?)")
      .run(dbEpoch, Date.now());
    const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
    return { dir, dbPath, kernelDb, store, ctx: makeContext(store, dbPath) };
  }

  function closeFixture(fixture: Fixture): void {
    for (const close of [...fixture.ctx.activeSseCloseFns]) close();
    fixture.store.close();
    fixture.kernelDb.close();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }

  function seedRootAndWorker(fixture: Fixture, workerName = 'OLD'): void {
    const now = Date.now();
    fixture.kernelDb.raw.prepare(
      `INSERT INTO actors(id, kind, name, status, updated_at)
       VALUES ('root', 'root', 'root', 'idle', ?), ('worker', 'worker', ?, 'idle', ?)`,
    ).run(now, workerName, now);
  }

  function seedMessage(fixture: Fixture, text: string, seq = 1): void {
    fixture.kernelDb.appendSyncAction(
      'message',
      'm1',
      'upsert',
      { kind: 'say', senderId: 'root', text },
      Date.now(),
    );
    assert.equal(fixture.store.getLatestSyncSeq(), seq);
  }

  function resetSyncRows(fixture: Fixture, dbEpoch: string): void {
    fixture.kernelDb.inTransaction(() => {
      fixture.kernelDb.raw.prepare('DELETE FROM inbox').run();
      fixture.kernelDb.raw.prepare('DELETE FROM messages_meta').run();
      fixture.kernelDb.raw.prepare('DELETE FROM sync_actions').run();
      fixture.kernelDb.raw.prepare("DELETE FROM sqlite_sequence WHERE name = 'sync_actions'").run();
      fixture.kernelDb.raw.prepare(
        `INSERT INTO kernel_meta(key, val, updated_at) VALUES ('db_epoch', ?, ?)
         ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
      ).run(dbEpoch, Date.now());
    });
  }

  async function route(
    fixture: Fixture,
    pathname: string,
    query: string,
    response: FakeResponse,
  ): Promise<IncomingMessage> {
    const req = makeRequest();
    const url = new URL(`http://127.0.0.1${pathname}${query}`);
    await handleSyncAndSse({
      ctx: fixture.ctx,
      req,
      res: response as unknown as ServerResponse,
      method: 'GET',
      url,
      pathname,
    });
    return req;
  }

  function responseBody(response: FakeResponse): string {
    return response.chunks.join('');
  }

  describe('sync epoch and expiry fences', () => {
    it('returns reset_required when bootstrap crosses a workspace reset', async () => {
      const fixture = createFixture('leaf-i5540-bootstrap-', 'epoch-old');
      try {
        seedRootAndWorker(fixture);
        const original = fixture.store.batchLoadOwnerIssueState.bind(fixture.store);
        let reset = false;
        fixture.store.batchLoadOwnerIssueState = ((issueIds) => {
          const states = original(issueIds);
          if (!reset) {
            reset = true;
            resetSyncRows(fixture, 'epoch-new');
            fixture.kernelDb.raw.prepare("UPDATE actors SET name = 'NEW' WHERE id = 'worker'").run();
            fixture.kernelDb.appendSyncAction('actor', 'worker', 'upsert', { id: 'worker' }, Date.now());
          }
          return states;
        }) as typeof fixture.store.batchLoadOwnerIssueState;

        const response = new FakeResponse();
        await route(fixture, '/api/bootstrap', '', response);
        assert.equal(response.statusCode, 410);
        const body = JSON.parse(responseBody(response)) as { code?: string; dbEpoch?: string };
        assert.equal(body.code, 'reset_required');
        assert.equal(body.dbEpoch, 'epoch-new');
        assert.doesNotMatch(responseBody(response), /OLD/);
      } finally {
        closeFixture(fixture);
      }
    });

    it('fences the shared projection lookup and leaves the new epoch cache clean', async () => {
      const fixture = createFixture('leaf-i5532-shared-', 'epoch-old');
      try {
        seedRootAndWorker(fixture);
        seedMessage(fixture, 'OLD');
        const original = fixture.store.getDataVersion.bind(fixture.store);
        let reset = false;
        fixture.store.getDataVersion = (() => {
          if (!reset) {
            reset = true;
            resetSyncRows(fixture, 'epoch-new');
            seedMessage(fixture, 'NEW');
          }
          return original();
        }) as typeof fixture.store.getDataVersion;

        const stale = new FakeResponse();
        await route(fixture, '/api/sync', '?since=0&limit=1&dbEpoch=epoch-old', stale);
        assert.equal(stale.statusCode, 410);
        assert.doesNotMatch(responseBody(stale), /OLD|NEW/);

        const fresh = new FakeResponse();
        await route(fixture, '/api/sync', '?since=0&limit=1&dbEpoch=epoch-new', fresh);
        assert.equal(fresh.statusCode, 200);
        const body = JSON.parse(responseBody(fresh)) as { actions?: Array<{ payload?: { text?: string } }> };
        assert.equal(body.actions?.[0]?.payload?.text, 'NEW');
      } finally {
        closeFixture(fixture);
      }
    });

    it('rejects an old-dbEpoch HTTP page after getSync and an old SSE stream at open', async () => {
      const fixture = createFixture('leaf-i5541-http-', 'epoch-old');
      try {
        seedRootAndWorker(fixture);
        seedMessage(fixture, 'OLD');
        const original = fixture.store.getSync.bind(fixture.store);
        let reset = false;
        fixture.store.getSync = ((since, limit) => {
          const page = original(since, limit);
          if (!reset) {
            reset = true;
            resetSyncRows(fixture, 'epoch-new');
            seedMessage(fixture, 'NEW');
          }
          return page;
        }) as typeof fixture.store.getSync;

        const stale = new FakeResponse();
        await route(fixture, '/api/sync', '?since=0&limit=1&dbEpoch=epoch-old', stale);
        assert.equal(stale.statusCode, 410);
        assert.doesNotMatch(responseBody(stale), /OLD|NEW/);

        const fresh = new FakeResponse();
        await route(fixture, '/api/sync', '?since=0&limit=1&dbEpoch=epoch-new', fresh);
        assert.equal(fresh.statusCode, 200);
        assert.match(responseBody(fresh), /"text":"NEW"/);
      } finally {
        closeFixture(fixture);
      }

      const streamFixture = createFixture('leaf-i5541-sse-', 'epoch-old');
      try {
        seedRootAndWorker(streamFixture);
        seedMessage(streamFixture, 'OLD');
        const original = streamFixture.store.getDbEpoch.bind(streamFixture.store);
        let calls = 0;
        streamFixture.store.getDbEpoch = (() => {
          calls += 1;
          const value = original();
          if (calls === 2) {
            resetSyncRows(streamFixture, 'epoch-new');
            seedMessage(streamFixture, 'NEW');
            return original();
          }
          return value;
        }) as typeof streamFixture.store.getDbEpoch;

        const stale = new FakeResponse();
        const staleReq = await route(streamFixture, '/api/sync/stream', '?since=0&dbEpoch=epoch-old', stale);
        assert.equal(stale.statusCode, 410);
        assert.doesNotMatch(responseBody(stale), /OLD|NEW/);

        const fresh = new FakeResponse();
        const freshReq = await route(streamFixture, '/api/sync/stream', '?since=0&dbEpoch=epoch-new', fresh);
        assert.equal(fresh.statusCode, 200);
        assert.match(responseBody(fresh), /"text":"NEW"/);
        staleReq.emit('close');
        freshReq.emit('close');
      } finally {
        closeFixture(streamFixture);
      }
    });

    it('expires scheduled messages and cooldown actors in cached SSE frames without a SQLite write', async () => {
      const originalNow = Date.now;
      let now = 1_700_000_000_000;
      Date.now = () => now;
      const fixture = createFixture('leaf-i5538-expiry-', 'epoch-expiry');
      try {
        fixture.kernelDb.raw.prepare(
          `INSERT INTO actors(id, kind, name, status, status_line, updated_at)
           VALUES ('root', 'root', 'root', 'idle', NULL, ?),
                  ('worker-expiry', 'worker', 'worker-expiry', 'idle', ?, ?)`,
        ).run(now, '[cooldown until=1700000000500] test', now);
        fixture.kernelDb.raw.prepare(
          `INSERT INTO inbox(seq, target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
           VALUES (1, 'user', 'root', 'issue_say', ?, 'normal', ?, ?)`,
        ).run(JSON.stringify({ text: 'hello' }), now + 500, now);
        fixture.kernelDb.appendSyncAction('inbox', '1', 'upsert', { senderId: 'root', kind: 'issue_say' }, now);
        fixture.kernelDb.appendSyncAction('actor', 'worker-expiry', 'upsert', { id: 'worker-expiry' }, now + 1);
        const dataVersion = fixture.store.getDataVersion();

        const before = new FakeResponse();
        const beforeReq = await route(fixture, '/api/sync/stream', '?since=0', before);
        const beforeBody = responseBody(before);
        assert.match(beforeBody, /"entityId":"internal:inbox:1"/);
        assert.match(beforeBody, /"kind":"cooldown"/);
        beforeReq.emit('close');

        now += 2_000;
        const http = new FakeResponse();
        await route(fixture, '/api/sync', '?since=0&limit=2', http);
        assert.equal(http.statusCode, 200);
        assert.match(responseBody(http), /"entityId":"inbox:1"/);
        assert.doesNotMatch(responseBody(http), /"kind":"cooldown"/);

        const after = new FakeResponse();
        const afterReq = await route(fixture, '/api/sync/stream', '?since=0', after);
        const afterBody = responseBody(after);
        assert.match(afterBody, /"entityId":"inbox:1"/);
        assert.match(afterBody, /"text":"hello"/);
        assert.doesNotMatch(afterBody, /internal:inbox:1/);
        assert.match(afterBody, /"runtimeState":null/);
        assert.equal(fixture.store.getDataVersion(), dataVersion);
        afterReq.emit('close');
      } finally {
        Date.now = originalNow;
        closeFixture(fixture);
      }
    });
  });
});
