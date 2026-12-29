import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import {
  computeSha256,
  generateNodeEd25519Keypair,
  signLeafSigRequest,
  type GatewayNodeWssBridge,
} from '../../node/src/index.ts';
import { ImStateStore } from '../src/adapters/im-state-store.ts';
import type { ImAdapter, ImDeliveryReceipt, ImOutboundMessage } from '../src/adapters/interface.ts';
import { GatewayRoStore, GatewayServer, OutboundDispatcher } from '../src/index.ts';
import { createStubKernelBridge } from './helpers/bridge.ts';
import { loginOwner } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function deferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedRootActor(dbPath: string, name = 'root'): void {
  const kdb = openKernelDb(dbPath);
  try {
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', ?, NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
        )
        .run(name, Date.now());
    });
  } finally {
    kdb.close();
  }
}

function openSeededUserInboxStore(
  prefix: string,
  rows: Array<{ seq: number; text: string }>,
  cleanups: Array<() => void>,
): { kdb: KernelDb; store: GatewayRoStore } {
  const dir = makeTmpDir(prefix);
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  const kdb = openKernelDb(dbPath);
  const now = Date.now();
  kdb.inTransaction(() => {
    const ins = kdb.raw.prepare(
      `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
       VALUES (?, 'user', 'root', 'message', ?, ?, 'now', ?, ?)`,
    );
    for (const row of rows) {
      ins.run(
        row.seq,
        `msg-${row.seq}`,
        JSON.stringify({ text: row.text, conversationId: 'chat-1' }),
        now - 1000,
        now - 1000,
      );
    }
  });
  const store = new GatewayRoStore({ dbPath, tracesDir });
  cleanups.push(() => {
    try { store.close(); } catch { /* ignore */ }
    try { kdb.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { kdb, store };
}

function makeMockAdapter(opts: {
  send: (msg: ImOutboundMessage) => Promise<ImDeliveryReceipt>;
  stop?: () => Promise<void>;
}): ImAdapter {
  return {
    channel: 'mock-im',
    displayName: 'Mock IM',
    start: async () => {},
    stop: opts.stop ?? (async () => {}),
    health: () => ({ channel: 'mock-im', status: 'ready' }),
    send: opts.send,
  };
}

describe('GatewayServer graceful HTTP/WS/SSE shutdown drain', () => {
  it('drains an in-flight POST /api/say to HTTP 200 during close() while closing active SSE streams promptly', async () => {
    const postStarted = deferred<void>();
    const postGate = deferred<void>();
    const stack = await startGatewayStack({
      prefix: 'leaf-gw-drain-ok-',
      seed: (db) => {
        db.inTransaction(() => {
          db.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES ('root', 'root', 'root', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
            )
            .run(Date.now());
        });
      },
      gatewayOptions: {
        requireAuth: false,
        ssePollMs: 50,
        sseHeartbeatMs: 5_000,
        shutdownDrainTimeoutMs: 3_000,
      },
    });
    const gw = stack.gateway;
    const origPostInbox = gw.bridge.postInbox.bind(gw.bridge);
    gw.bridge.postInbox = async (message) => {
      postStarted.resolve();
      await postGate.promise;
      return origPostInbox(message);
    };

    try {
      const url = stack.baseUrl;

      const sseRes = await fetch(`${url}/api/sync/stream?since=0`);
      assert.equal(sseRes.status, 200);
      const sseReader = sseRes.body!.getReader();
      assert.equal((await sseReader.read()).done, false);

      const sayPromise = fetch(`${url}/api/say`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello during deploy' }),
      });

      await postStarted.promise;

      const closeStartedAt = Date.now();
      const closePromise = gw.close();

      const sseEnded = await Promise.race([
        (async () => {
          while (true) {
            if ((await sseReader.read()).done) return true;
          }
        })(),
        new Promise<boolean>((r) => setTimeout(() => r(false), 1_000)),
      ]);
      assert.equal(sseEnded, true, 'active SSE stream must close promptly on shutdown');

      await new Promise((r) => setTimeout(r, 60));
      postGate.resolve();

      const sayRes = await sayPromise;
      assert.equal(sayRes.status, 200, 'in-flight POST /api/say must complete with HTTP 200');
      const sayJson = (await sayRes.json()) as { ok?: boolean; inboxSeq?: number };
      assert.equal(sayJson.ok, true);
      assert.ok(typeof sayJson.inboxSeq === 'number' && sayJson.inboxSeq > 0);
      const persisted = stack.db.raw.prepare('SELECT seq FROM inbox WHERE seq = ?').get(sayJson.inboxSeq) as { seq: number } | undefined;
      assert.equal(persisted?.seq, sayJson.inboxSeq, 'drained POST /api/say must persist in real Kernel SQLite');

      await closePromise;
      const closeElapsedMs = Date.now() - closeStartedAt;
      assert.ok(
        closeElapsedMs < 1_500,
        `close() must return promptly once in-flight request finishes (took ${closeElapsedMs}ms, drain timeout is 3000ms)`,
      );
    } finally {
      await stack.cleanup();
    }
  });

  it('force-closes hung connections once shutdownDrainTimeoutMs elapses so process exit is never blocked', async () => {
    const postStarted = deferred<void>();
    const hungGate = deferred<void>();
    const stack = await startGatewayStack({
      prefix: 'leaf-gw-drain-timeout-',
      seed: (db) => {
        db.inTransaction(() => {
          db.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES ('root', 'root', 'root', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
            )
            .run(Date.now());
        });
      },
      gatewayOptions: {
        requireAuth: false,
        shutdownDrainTimeoutMs: 120,
      },
    });
    const gw = stack.gateway;
    const origPostInbox = gw.bridge.postInbox.bind(gw.bridge);
    gw.bridge.postInbox = async (message) => {
      postStarted.resolve();
      await hungGate.promise;
      return origPostInbox(message);
    };

    try {
      const url = stack.baseUrl;
      const hungFetch = fetch(`${url}/api/say`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hung request' }),
      }).catch((err: unknown) => err);

      await postStarted.promise;

      const closeStartedAt = Date.now();
      await gw.close();
      const closeElapsedMs = Date.now() - closeStartedAt;
      assert.ok(
        closeElapsedMs >= 100 && closeElapsedMs < 1_500,
        `close() must wait ~120ms drain window then force-close hung socket (took ${closeElapsedMs}ms)`,
      );
      assert.ok((await hungFetch) instanceof Error, 'hung request should be terminated after drain timeout');
    } finally {
      hungGate.resolve();
      await stack.cleanup();
    }
  });

  it('keeps nodeBridge ownedUdsClient open until HTTP drain finishes so in-flight LeafSig /api/node/cas requests succeed while WS closes promptly', async () => {
    const stack = await startGatewayStack({
      prefix: 'leaf-gw-drain-uds-',
      gatewayOptions: {
        authPassphrase: 'drain-uds-passphrase',
        requireAuth: true,
        shutdownDrainTimeoutMs: 3_000,
      },
    });

    try {
      const { baseUrl: url, port, gateway: gw } = stack;
      const host = '127.0.0.1';
      const sessionToken = await loginOwner(url, 'drain-uds-passphrase');

      const kp = generateNodeEd25519Keypair();
      const pairStart = (await (
        await fetch(`${url}/api/nodes/pair/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
          body: JSON.stringify({ deviceLabel: 'Drain-CAS-Node' }),
        })
      ).json()) as { code: string };
      const pairExch = (await (
        await fetch(`${url}/api/nodes/pair/exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: pairStart.code, publicKeyPem: kp.publicKeyPem, os: 'linux', arch: 'x64' }),
        })
      ).json()) as { nodeId: string };
      const nodeId = pairExch.nodeId;

      const blob = Buffer.from('drain-window-cas-payload-ok', 'utf8');
      const sha = computeSha256(blob);
      const casPath = `/api/node/cas/${sha}`;
      const putAuth = signLeafSigRequest({
        method: 'PUT',
        path: casPath,
        nodeId,
        privateKeyPem: kp.privateKeyPem,
        bodySha256Hex: sha,
      }).authorization;
      const putRes = await fetch(`${url}${casPath}`, {
        method: 'PUT',
        headers: { Authorization: putAuth },
        body: blob,
      });
      assert.ok(putRes.status === 200 || putRes.status === 201, `expected PUT 200/201, got ${putRes.status}`);

      const sock = net.connect(port, host);
      await new Promise<void>((resolve, reject) => {
        sock.once('connect', resolve);
        sock.once('error', reject);
      });
      sock.write(`GET ${casPath} HTTP/1.1\r\nHost: ${host}:${port}\r\n`);
      await new Promise((r) => setTimeout(r, 30));

      const responsePromise = new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        sock.on('data', (c) => chunks.push(Buffer.from(c)));
        sock.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        sock.once('error', reject);
      });

      const closeStartedAt = Date.now();
      const closePromise = gw.close();
      await new Promise((r) => setTimeout(r, 50));

      const getAuth = signLeafSigRequest({
        method: 'GET',
        path: casPath,
        nodeId,
        privateKeyPem: kp.privateKeyPem,
      }).authorization;
      sock.write(`Authorization: ${getAuth}\r\nConnection: close\r\n\r\n`);

      const rawResponse = await responsePromise;
      assert.match(rawResponse, /^HTTP\/1\.1 200 /, `in-flight LeafSig CAS GET must succeed during drain; got:\n${rawResponse}`);
      assert.ok(rawResponse.endsWith('drain-window-cas-payload-ok'), 'in-flight LeafSig CAS GET must return full blob body');

      await closePromise;
      const elapsedMs = Date.now() - closeStartedAt;
      assert.ok(elapsedMs < 1_500, `close() must finish promptly after CAS drain (took ${elapsedMs}ms)`);
    } finally {
      await stack.cleanup();
    }
  });

  it('destroys tracked upgraded sockets on drain timeout so non-owned or stalled upgrades never hang close()', async () => {
    const heldSockets: Duplex[] = [];
    const nonOwnedBridge = {
      attachToHttpServer(server: import('node:http').Server) {
        const listener = (req: import('node:http').IncomingMessage, socket: Duplex) => {
          heldSockets.push(socket);
          if (req.url === '/ws/stalled-auth') {
            socket.pause();
            return;
          }
          socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        };
        server.on('upgrade', listener);
        return () => server.off('upgrade', listener);
      },
      connectedNodeIds: () => [],
      listNodes: () => [],
      getNode: () => null,
      getTurnLease: () => null,
      close: async () => {},
    } as unknown as GatewayNodeWssBridge;

    const stack = await startGatewayStack({
      prefix: 'leaf-gw-drain-ws-',
      seed: (db) => {
        db.inTransaction(() => {
          db.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES ('root', 'root', 'root', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
            )
            .run(Date.now());
        });
      },
      gatewayOptions: {
        nodeBridge: nonOwnedBridge,
        requireAuth: false,
        shutdownDrainTimeoutMs: 120,
      },
    });
    const gw = stack.gateway;

    const clientSockets: net.Socket[] = [];
    try {
      const host = '127.0.0.1';
      const port = stack.port;

      const upgradedClient = net.connect(port, host);
      clientSockets.push(upgradedClient);
      await new Promise<void>((resolve, reject) => {
        upgradedClient.once('connect', () => {
          upgradedClient.write(
            `GET /ws/node HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        upgradedClient.once('data', (buf) => {
          assert.match(buf.toString('utf8'), /^HTTP\/1\.1 101 /);
          resolve();
        });
        upgradedClient.once('error', reject);
      });

      const stalledClient = net.connect(port, host);
      clientSockets.push(stalledClient);
      await new Promise<void>((resolve, reject) => {
        stalledClient.once('connect', () => {
          stalledClient.write(
            `GET /ws/stalled-auth HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
          resolve();
        });
        stalledClient.once('error', reject);
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(heldSockets.length, 2);

      const closeStartedAt = Date.now();
      await gw.close();
      const elapsedMs = Date.now() - closeStartedAt;

      assert.ok(
        elapsedMs >= 100 && elapsedMs < 1_500,
        `close() must force-destroy tracked upgraded sockets after ~120ms drain window instead of hanging (took ${elapsedMs}ms)`,
      );
      for (const s of heldSockets) {
        assert.equal(s.destroyed, true, 'tracked upgraded server socket must be destroyed on drain timeout');
      }
    } finally {
      for (const s of clientSockets) s.destroy();
      for (const s of heldSockets) s.destroy();
      await stack.cleanup();
    }
  });
});

describe('OutboundDispatcher.stop() and GatewayServer.close() shutdown drain & error isolation', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function trackUnhandledRejections(): unknown[] {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => { process.off('unhandledRejection', onUnhandled); });
    return unhandled;
  }

  it('OutboundDispatcher.stop() awaits in-flight sendFn, records confirmation & drains row, stops without fetching more rows, and never touches closed DB', async () => {
    const unhandled = trackUnhandledRejections();
    const stateStore = new ImStateStore(':memory:');
    cleanups.push(() => { if (!stateStore.isClosed()) stateStore.close(); });

    const { kdb, store } = openSeededUserInboxStore(
      'leaf-outbound-drain-inflight-',
      [
        { seq: 101, text: 'first' },
        { seq: 102, text: 'second' },
      ],
      cleanups,
    );
    const logs: Array<Record<string, unknown>> = [];
    const drainedSeqs: number[] = [];
    const sentSeqs: string[] = [];

    const firstSendStarted = deferred<void>();
    const releaseFirstSend = deferred<ImDeliveryReceipt>();

    const bridge = createStubKernelBridge({
      drainInbox: async (seqs: number[]) => {
        drainedSeqs.push(...seqs);
        kdb.inTransaction(() => {
          for (const seq of seqs) {
            kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(Date.now(), seq);
          }
        });
        return { drained: seqs.length, syncSeq: drainedSeqs.length };
      },
    });

    const adapter = makeMockAdapter({
      send: async (msg) => {
        sentSeqs.push(msg.idempotencyKey ?? msg.text);
        if (sentSeqs.length === 1) {
          firstSendStarted.resolve();
          return await releaseFirstSend.promise;
        }
        return { ok: true, channel: 'mock-im', externalMessageId: 'ext-2', deliveredAt: Date.now() };
      },
    });

    const dispatcher = new OutboundDispatcher({
      store,
      bridge,
      outboundAdapters: [adapter],
      channel: 'mock-im',
      stateStore,
      pollMs: 25,
      log: (entry) => logs.push(entry),
    });

    dispatcher.start();
    await firstSendStarted.promise;

    let stopResolved = false;
    const stopPromise = dispatcher.stop({ drainTimeoutMs: 2000 }).then(() => {
      stopResolved = true;
    });

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(stopResolved, false, 'stop() must wait for in-flight pollOnce/sendFn before returning');

    releaseFirstSend.resolve({
      ok: true,
      channel: 'mock-im',
      externalMessageId: 'ext-101',
      deliveredAt: Date.now(),
    });
    await stopPromise;
    assert.equal(stopResolved, true);

    const expectedKey = store.getDbEpoch() ? `outbound:user:${store.getDbEpoch()}:101` : 'outbound:user:101';
    assert.deepEqual(sentSeqs, [expectedKey], 'Must NOT send subsequent row 102 after stop() requested');
    assert.deepEqual(drainedSeqs, [101], 'In-flight row 101 must be drained before stop() completes');
    assert.equal(stateStore.hasOutboundConfirmed('mock-im', 101, store.getDbEpoch()), true, 'In-flight row 101 confirmation must be persisted in ImStateStore');

    store.close();
    stateStore.close();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      logs.filter((e) => e.event === 'gateway.outbound.poll_error').length,
      0,
      'Must never access closed store after stop()',
    );
    assert.deepEqual(unhandled, [], 'Must emit zero UnhandledPromiseRejection');
  });

  it('OutboundDispatcher catches pollOnce errors across start/timer/wake and honors bounded stop timeout without unhandled rejections', async () => {
    const unhandled = trackUnhandledRejections();

    const logs: Array<Record<string, unknown>> = [];
    const { store: closedStore } = openSeededUserInboxStore('leaf-outbound-closed-store-', [], cleanups);
    closedStore.close();

    const errDispatcher = new OutboundDispatcher({
      store: closedStore,
      bridge: createStubKernelBridge({ drainInbox: async () => ({ drained: 0, syncSeq: 0 }) }),
      outboundAdapters: [makeMockAdapter({ send: async () => ({ ok: true, channel: 'mock-im', deliveredAt: Date.now() }) })],
      channel: 'mock-im',
      pollMs: 25,
      log: (entry) => logs.push(entry),
    });

    errDispatcher.start();
    errDispatcher.wake();
    await new Promise((r) => setTimeout(r, 60));
    await errDispatcher.stop({ drainTimeoutMs: 500 });

    assert.ok(logs.some((e) => e.event === 'gateway.outbound.poll_error'), 'Expected gateway.outbound.poll_error log entry');
    assert.deepEqual(unhandled, [], 'start/timer/wake poll errors must be caught with zero UnhandledPromiseRejection');

    const hungSendStarted = deferred<void>();
    const releaseHungSend = deferred<ImDeliveryReceipt>();
    const stateStore = new ImStateStore(':memory:');
    cleanups.push(() => { if (!stateStore.isClosed()) stateStore.close(); });
    let closedAfterTimeout = false;

    const { store: hangStore } = openSeededUserInboxStore(
      'leaf-outbound-hang-store-',
      [{ seq: 201, text: 'hung' }],
      cleanups,
    );

    const hangBridge = createStubKernelBridge({
      drainInbox: async (seqs: number[]) => {
        if (closedAfterTimeout) throw new Error('bridge already closed');
        return { drained: seqs.length, syncSeq: 1 };
      },
    });

    const hangDispatcher = new OutboundDispatcher({
      store: hangStore,
      bridge: hangBridge,
      outboundAdapters: [
        makeMockAdapter({
          send: async () => {
            hungSendStarted.resolve();
            return await releaseHungSend.promise;
          },
        }),
      ],
      channel: 'mock-im',
      stateStore,
      pollMs: 25,
      log: () => {},
    });

    hangDispatcher.start();
    await hungSendStarted.promise;

    const t0 = Date.now();
    await hangDispatcher.stop({ drainTimeoutMs: 80 });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 500, `stop() must honor bounded timeout without deadlock, took ${elapsedMs}ms`);

    closedAfterTimeout = true;
    hangStore.close();
    stateStore.close();
    releaseHungSend.resolve({ ok: true, channel: 'mock-im', externalMessageId: 'late-201', deliveredAt: Date.now() });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(unhandled, [], 'Late-resolving sendFn after timeout & DB close must emit zero UnhandledPromiseRejection');
  });

  it('GatewayServer.close() awaits outbound.stop() to confirm & drain in-flight send BEFORE stopping adapters and closing imStateStore/bridge/store', async () => {
    const unhandled = trackUnhandledRejections();
    const events: string[] = [];
    const sendStarted = deferred<void>();
    const releaseSend = deferred<ImDeliveryReceipt>();

    const mockAdapter = makeMockAdapter({
      stop: async () => { events.push('adapter.stop'); },
      send: async () => {
        events.push('send.start');
        sendStarted.resolve();
        const receipt = await releaseSend.promise;
        events.push('send.resolved');
        return receipt;
      },
    });

    const stack = await startGatewayStack({
      prefix: 'leaf-gw-close-order-',
      seed: (kdb) => {
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
            )
            .run(Date.now());
        });
      },
      gatewayOptions: {
        outbound: { channel: 'mock-im', defaultChatId: 'chat-close-1', pollMs: 20, log: () => {} },
      },
    });
    cleanups.push(() => stack.cleanup());

    const gw = stack.gateway;
    gw.adapters.register(mockAdapter);

    const origImClose = gw.imStateStore.close.bind(gw.imStateStore);
    gw.imStateStore.close = () => {
      events.push('imStateStore.close');
      origImClose();
    };
    const origStoreClose = gw.store.close.bind(gw.store);
    gw.store.close = () => {
      events.push('store.close');
      origStoreClose();
    };
    const origDrain = gw.bridge.drainInbox!.bind(gw.bridge);
    gw.bridge.drainInbox = async (seqs: number[], ownerActorId?: string) => {
      const res = await origDrain(seqs, ownerActorId);
      events.push(`bridge.drain:${seqs.join(',')}`);
      return res;
    };

    const posted = await gw.bridge.postInbox({
      targetActorId: 'user',
      senderId: 'root',
      kind: 'message',
      payload: { text: 'important reply during shutdown', conversationId: 'chat-close-1' },
    });
    gw.outbound.wake();
    await sendStarted.promise;

    const closePromise = gw.close({ drainTimeoutMs: 3000 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(events.includes('adapter.stop'), false, 'adapter.stop must wait for outbound.stop()');
    assert.equal(events.includes('imStateStore.close'), false, 'imStateStore.close must wait for outbound.stop()');
    assert.equal(events.includes('store.close'), false, 'store.close must wait for outbound.stop()');

    releaseSend.resolve({
      ok: true,
      channel: 'mock-im',
      externalMessageId: 'ext-gw-close-1',
      deliveredAt: Date.now(),
    });
    await closePromise;

    const drainIdx = events.indexOf(`bridge.drain:${posted.inboxSeq}`);
    const adapterStopIdx = events.indexOf('adapter.stop');
    const imCloseIdx = events.indexOf('imStateStore.close');
    const storeCloseIdx = events.indexOf('store.close');
    assert.ok(drainIdx !== -1, `Expected bridge.drain for seq ${posted.inboxSeq}, events=${JSON.stringify(events)}`);
    assert.ok(adapterStopIdx > drainIdx, `adapter.stop must run after outbound drain, events=${JSON.stringify(events)}`);
    assert.ok(imCloseIdx > adapterStopIdx, `imStateStore.close must run after adapter.stop, events=${JSON.stringify(events)}`);
    assert.ok(storeCloseIdx > imCloseIdx, `store.close must run after imStateStore.close, events=${JSON.stringify(events)}`);

    const remaining = stack.db.raw
      .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
      .get(posted.inboxSeq) as { drained_at: number | null } | undefined;
    assert.ok(remaining && remaining.drained_at !== null, 'In-flight outbound row must be marked drained in kernel DB');
    assert.deepEqual(unhandled, [], 'GatewayServer.close() must emit zero UnhandledPromiseRejection');
  });
});

describe('WebSocket upgrade handling', () => {
  let tmpDir: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gateway: GatewayServer;
  let gwPort: number;

  const PASSPHRASE = 'wave8-vnc-secret-passphrase';

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wave8-c2-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');

    kernelDb = openKernelDb(dbPath);
    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();

    gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      authPassphrase: PASSPHRASE,
      requireAuth: true,
      ssePollMs: 50,
      sseHeartbeatMs: 5000,
    });
    const addr = await gateway.start();
    gwPort = addr.port;
  });

  afterEach(async () => {
    await gateway.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns 404 for unknown WebSocket upgrade requests and survives abrupt client TCP RST without crashing Gateway', async () => {
    // 1. Verify clean HTTP/1.1 404 Not Found response on unknown upgrade path
    const head = await new Promise<string>((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: gwPort });
      let buf = '';
      sock.once('connect', () => {
        sock.write(
          `GET /api/unknown-ws HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${gwPort}\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
            `Sec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\r\n\r\n')) {
          sock.destroy();
          resolve(buf);
        }
      });
      sock.once('error', reject);
      setTimeout(() => {
        sock.destroy();
        reject(new Error('Timed out waiting for 404 upgrade response'));
      }, 3000).unref();
    });
    assert.match(head, /^HTTP\/1\.1 404 Not Found\r\n/);

    // 2. Verify abrupt TCP RST during upgrade rejection does not crash Gateway
    const triggerRstUpgrade = (reqPath: string) =>
      new Promise<void>((resolve, reject) => {
        const sock = net.connect({ host: '127.0.0.1', port: gwPort });
        sock.on('error', () => {
          // expected when resetting socket
        });
        sock.once('connect', () => {
          const req =
            `GET ${reqPath} HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${gwPort}\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
            `Sec-WebSocket-Version: 13\r\n\r\n`;
          sock.write(req, () => {
            sock.resetAndDestroy();
            resolve();
          });
        });
        setTimeout(() => reject(new Error(`Timed out connecting for RST test on ${reqPath}`)), 3000).unref();
      });

    await Promise.all([
      triggerRstUpgrade('/api/handover/vnc'),
      triggerRstUpgrade('/api/unknown-ws'),
      triggerRstUpgrade('/api/unknown-ws'),
    ]);

    await new Promise((r) => setTimeout(r, 50));

    const healthRes = await fetch(`http://127.0.0.1:${gwPort}/healthz`);
    assert.equal(healthRes.status, 200);
  });
});
