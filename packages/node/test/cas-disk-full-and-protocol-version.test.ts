import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CasHttpBlobSyncAdapter,
  ControlPlaneWssServer,
  LeafNodeClient,
  LocalCasBlobStore,
  PROTOCOL_VERSION,
  computeSha256,
  decodeFrame,
  encodeFrame,
  upgradeHttpToWebSocket,
  type LeaseTransitionEvent,
  type TransportConnection,
} from '../src/index.ts';
import { isLocalDiskFullError, isRetryableCasHttpPullError } from '../src/cas-http-client.ts';
import { createDeferred } from './helpers/async.ts';
import { makeScope } from './helpers/wss.ts';

function createMockTransportPair() {
  let serverMsg: ((payload: string) => void) | null = null;
  let serverClose: ((code: number, reason: string) => void) | null = null;
  let clientMsg: ((payload: string) => void) | null = null;
  let clientClose: ((code: number, reason: string) => void) | null = null;
  let open = true;
  let closeCode = 0;
  let closeReason = '';
  const sentByServer: string[] = [];
  const sentByClient: string[] = [];

  const closeBoth = (code = 1000, reason = '') => {
    if (!open) return;
    open = false;
    closeCode = code;
    closeReason = reason;
    queueMicrotask(() => {
      serverClose?.(code, reason);
      clientClose?.(code, reason);
    });
  };

  const serverConn: TransportConnection = {
    send: (p) => {
      if (!open) return;
      sentByServer.push(p);
      queueMicrotask(() => clientMsg?.(p));
    },
    close: (code = 1000, reason = '') => closeBoth(code, reason),
    isOpen: () => open,
    onMessage: (h) => {
      serverMsg = h;
    },
    onClose: (h) => {
      serverClose = h;
    },
    onError: () => {},
  };

  const clientConn: TransportConnection = {
    send: (p) => {
      if (!open) return;
      sentByClient.push(p);
      queueMicrotask(() => serverMsg?.(p));
    },
    close: (code = 1000, reason = '') => closeBoth(code, reason),
    isOpen: () => open,
    onMessage: (h) => {
      clientMsg = h;
    },
    onClose: (h) => {
      clientClose = h;
    },
    onError: () => {},
  };

  return {
    serverConn,
    clientConn,
    sentByServer,
    sentByClient,
    getCloseInfo: () => ({ open, code: closeCode, reason: closeReason }),
  };
}

function makeErrno(code: string, message = `${code}: disk failure`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

describe('CAS ENOSPC/EDQUOT fast-fail, UNSUPPORTED_VERSION immediate close, and reopened completing lease', () => {
  it('excludes ENOSPC and EDQUOT (direct, errnoCode, and nested cause) from CAS pull retry while preserving transient retries', async (t) => {
    assert.equal(isLocalDiskFullError(makeErrno('ENOSPC')), true);
    assert.equal(isLocalDiskFullError(makeErrno('EDQUOT')), true);
    assert.equal(isLocalDiskFullError({ errnoCode: 'ENOSPC' }), true);
    assert.equal(isLocalDiskFullError(new Error('stream failed', { cause: makeErrno('ENOSPC') })), true);
    assert.equal(isLocalDiskFullError(makeErrno('ECONNRESET')), false);

    assert.equal(isRetryableCasHttpPullError(makeErrno('ENOSPC')), false);
    assert.equal(isRetryableCasHttpPullError(makeErrno('EDQUOT')), false);
    assert.equal(isRetryableCasHttpPullError(new Error('wrapped', { cause: makeErrno('EDQUOT') })), false);
    assert.equal(isRetryableCasHttpPullError(makeErrno('ECONNRESET')), true);

    const payload = Buffer.from('i5204-cas-payload');
    const sha = computeSha256(payload);

    // 1. CasHttpBlobSyncAdapter.pull fails fast in 1 attempt on ENOSPC / EDQUOT despite maxRetries: 5
    for (const code of ['ENOSPC', 'EDQUOT'] as const) {
      let pullAttempts = 0;
      const adapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://cas.invalid',
        maxRetries: 5,
        retryBaseDelayMs: 5,
        retryMaxDelayMs: 20,
        fetchImpl: async () => {
          pullAttempts += 1;
          throw new TypeError('fetch body stream error', { cause: makeErrno(code) });
        },
      });
      await assert.rejects(adapter.pull(sha), (err: unknown) => isLocalDiskFullError(err));
      assert.equal(pullAttempts, 1, `${code} in pull() must fail fast without retrying 6 times`);
    }

    // 2. CasHttpBlobSyncAdapter.pullToFile & LocalCasBlobStore.hydrate fail fast in 1 attempt on disk write ENOSPC / EDQUOT
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5204-cas-enospc-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const realOpen = fsp.open.bind(fsp);
    for (const code of ['ENOSPC', 'EDQUOT'] as const) {
      let fileAttempts = 0;
      const openMock = t.mock.method(fsp, 'open', async (...args: Parameters<typeof realOpen>) => {
        const target = String(args[0]);
        if (target.startsWith(tmpDir)) {
          const fh = await realOpen(...args);
          t.mock.method(fh, 'write', async () => {
            throw makeErrno(code, `${code}: no space left on device, write '${target}'`);
          });
          return fh;
        }
        return realOpen(...args);
      });

      try {
        const store = new LocalCasBlobStore({
          rootDir: path.join(tmpDir, `store-${code}`),
          remoteSync: new CasHttpBlobSyncAdapter({
            baseUrl: 'https://cas.invalid',
            maxRetries: 5,
            retryBaseDelayMs: 5,
            retryMaxDelayMs: 20,
            fetchImpl: async () => {
              fileAttempts += 1;
              return new Response(payload, { status: 200 });
            },
          }),
        });
        await assert.rejects(store.hydrate(sha), (err: unknown) => isLocalDiskFullError(err));
        assert.equal(fileAttempts, 1, `${code} in pullToFile/hydrate must execute exactly 1 HTTP GET (zero retries)`);
      } finally {
        openMock.mock.restore();
      }
    }

    // 3. Control check: transient 503 still retries and recovers
    let transientAttempts = 0;
    const okAdapter = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      maxRetries: 3,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 5,
      fetchImpl: async () => {
        transientAttempts += 1;
        if (transientAttempts < 3) return new Response('unavailable', { status: 503 });
        return new Response(payload, { status: 200 });
      },
    });
    const recovered = await okAdapter.pull(sha);
    assert.equal(transientAttempts, 3);
    assert.deepEqual(recovered?.data, payload);
  });

  it('closes immediately with 1008 unsupported_protocol_version on UNSUPPORTED_VERSION without waiting for hello_timeout or calling onHelloAborted', async () => {
    let beforeAckCalled = 0;
    let helloAbortedCalled = 0;
    const server = new ControlPlaneWssServer({
      authTokens: ['tok-i5204'],
      helloTimeoutMs: 5_000,
      onBeforeHelloAck: async () => {
        beforeAckCalled += 1;
      },
      onHelloAborted: async () => {
        helloAbortedCalled += 1;
      },
    });

    try {
      const pair = createMockTransportPair();
      const closed = createDeferred<{ code: number; reason: string }>();
      pair.clientConn.onClose((code, reason) => closed.resolve({ code, reason }));

      const startedAt = Date.now();
      server.attachConnection(pair.serverConn, { allowedNodeId: 'node-v-old', authScheme: 'bearer' });
      pair.clientConn.send(
        JSON.stringify({
          type: 'node.hello',
          protocolVersion: PROTOCOL_VERSION + 99,
          nodeId: 'node-v-old',
          os: 'darwin',
          arch: 'arm64',
          runtimes: [],
          activeLeases: [],
          ts: Date.now(),
        }),
      );

      const closeEvent = await closed.promise;
      const elapsedMs = Date.now() - startedAt;
      assert.ok(elapsedMs < 1_000, `expected immediate close instead of 5s hello_timeout, took ${elapsedMs}ms`);
      assert.equal(closeEvent.code, 1008);
      assert.equal(closeEvent.reason, 'unsupported_protocol_version');
      assert.equal(pair.sentByServer.length, 1);
      const errFrame = decodeFrame(pair.sentByServer[0]!);
      assert.equal(errFrame.type, 'protocol.error');
      assert.equal(errFrame.code, 'UNSUPPORTED_VERSION');
      assert.equal(beforeAckCalled, 0);
      assert.equal(helloAbortedCalled, 0);
    } finally {
      await server.close();
    }
  });

  it('surfaces UNSUPPORTED_VERSION immediately in LeafNodeClient (both server protocol.error+close and mismatched hello_ack) with slow backoff', async () => {
    const server = new ControlPlaneWssServer({
      authTokens: ['tok-ver'],
      helloTimeoutMs: 5_000,
    });

    // Real RFC6455 WS relay that mutates outbound node.hello protocolVersion -> PROTOCOL_VERSION + 42
    // so ControlPlaneWssServer exercises real decodeFrame -> UNSUPPORTED_VERSION -> 1008 unsupported_protocol_version
    const relayA = http.createServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    relayA.on('upgrade', (req, socket, head) => {
      const wsConn = upgradeHttpToWebSocket(req, socket, head);
      if (!wsConn) return;
      const pair = createMockTransportPair();
      server.attachConnection(pair.serverConn, { allowedNodeId: 'node-ver-a', authScheme: 'bearer' });
      wsConn.onMessage((raw) => {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.type === 'node.hello') parsed.protocolVersion = PROTOCOL_VERSION + 42;
        if (pair.clientConn.isOpen()) pair.clientConn.send(JSON.stringify(parsed));
      });
      pair.clientConn.onMessage((raw) => {
        if (wsConn.isOpen()) wsConn.send(raw);
      });
      pair.clientConn.onClose((code, reason) => {
        if (wsConn.isOpen()) wsConn.close(code, reason);
      });
      wsConn.onClose((code, reason) => {
        if (pair.clientConn.isOpen()) pair.clientConn.close(code, reason);
      });
    });
    await new Promise<void>((resolve) => relayA.listen(0, '127.0.0.1', resolve));
    const portA = (relayA.address() as { port: number }).port;

    const disconnectsA: Array<{ reason: string; retryDelayMs?: number }> = [];
    let clientA: LeafNodeClient | undefined;
    try {
      const disconnected = createDeferred<{ reason: string; retryDelayMs?: number }>();
      clientA = new LeafNodeClient({
        url: `ws://127.0.0.1:${portA}/ws/node`,
        nodeId: 'node-ver-a',
        authToken: 'tok-ver',
        helloAckTimeoutMs: 5_000,
        reconnectBaseMs: 100,
        reconnectMaxMs: 30_000,
        runtimes: [],
        onDisconnected: (reason, retryDelayMs) => {
          disconnectsA.push({ reason, retryDelayMs });
          disconnected.resolve({ reason, retryDelayMs });
        },
        onTurn: async () => ({ outcome: 'ok' }),
      });

      const startedAt = Date.now();
      await assert.rejects(
        clientA.connect(),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: unknown }).code === 'UNSUPPORTED_VERSION' &&
          (err as { reason?: unknown }).reason === 'unsupported_protocol_version',
      );
      const elapsedMs = Date.now() - startedAt;
      assert.ok(elapsedMs < 1_000, `connect() must fail fast instead of 5s hello_ack_timeout (took ${elapsedMs}ms)`);
      const disc = await disconnected.promise;
      assert.equal(disc.reason, 'unsupported_protocol_version');
      assert.equal(disconnectsA.length, 1, 'onDisconnected must fire exactly once per failed handshake');
      // Slow backoff: 5 extra steps => floor of 100 * 2^5 * 0.5 = 1600ms (much larger than normal step 0 max 100ms)
      assert.ok(
        (disc.retryDelayMs ?? 0) >= 1_500,
        `expected slow backoff (>=1500ms) for unsupported_protocol_version, got ${disc.retryDelayMs}ms`,
      );
    } finally {
      await clientA?.close();
      await new Promise<void>((resolve) => relayA.close(() => resolve()));
      await server.close();
    }

    // Case B: Newer server sends control.hello_ack over real RFC6455 WS with unsupported protocolVersion
    const closedByClient = createDeferred<{ code: number; reason: string }>();
    const serverB = http.createServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    serverB.on('upgrade', (req, socket, head) => {
      const wsConn = upgradeHttpToWebSocket(req, socket, head);
      if (!wsConn) return;
      wsConn.onClose((code, reason) => closedByClient.resolve({ code, reason }));
      wsConn.onMessage((raw) => {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.type === 'node.hello') {
          wsConn.send(
            JSON.stringify({
              type: 'control.hello_ack',
              protocolVersion: PROTOCOL_VERSION + 1,
              nodeId: 'node-ver-b',
              sessionId: 'sess-future',
              heartbeatIntervalMs: 15_000,
              graceDisconnectMs: 30_000,
              reconciledLeases: [],
              ts: Date.now(),
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
    const portB = (serverB.address() as { port: number }).port;

    const disconnectsB: Array<{ reason: string; retryDelayMs?: number }> = [];
    let clientB: LeafNodeClient | undefined;
    try {
      clientB = new LeafNodeClient({
        url: `ws://127.0.0.1:${portB}/ws/node`,
        nodeId: 'node-ver-b',
        helloAckTimeoutMs: 5_000,
        reconnectBaseMs: 100,
        reconnectMaxMs: 30_000,
        runtimes: [],
        onDisconnected: (reason, retryDelayMs) => {
          disconnectsB.push({ reason, retryDelayMs });
        },
        onTurn: async () => ({ outcome: 'ok' }),
      });

      const startedAt = Date.now();
      await assert.rejects(
        clientB.connect(),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: unknown }).code === 'UNSUPPORTED_VERSION' &&
          (err as { reason?: unknown }).reason === 'unsupported_protocol_version',
      );
      assert.ok(Date.now() - startedAt < 1_000);
      const clientClose = await closedByClient.promise;
      assert.equal(clientClose.code, 1008);
      assert.equal(clientClose.reason, 'unsupported_protocol_version');
      assert.equal(disconnectsB.length, 1);
      assert.equal(disconnectsB[0]?.reason, 'unsupported_protocol_version');
      assert.ok((disconnectsB[0]?.retryDelayMs ?? 0) >= 1_500);
    } finally {
      await clientB?.close();
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
    }
  });

  it('reopens an already_cancelled lease when onBeforeHelloAck returns continue for a completing checkpoint and accepts turn.complete', async () => {
    const reopenedTransitions: LeaseTransitionEvent[] = [];
    const server = new ControlPlaneWssServer({
      authTokens: ['tok-reopen'],
      onBeforeHelloAck: async (_node, hello) =>
        hello.activeLeases
          .filter((l) => l.state === 'completing')
          .map((l) => ({ turnId: l.turnId, leaseEpoch: l.leaseEpoch, action: 'continue' as const })),
    });
    server.onReopenedLeaseTransition((ev) => reopenedTransitions.push(ev));

    try {
      // 1. Initial connection + dispatch + sleep-time cancellation on server
      const pair1 = createMockTransportPair();
      const ack1 = createDeferred<void>();
      pair1.clientConn.onMessage((raw) => {
        if (decodeFrame(raw).type === 'control.hello_ack') ack1.resolve();
      });
      server.attachConnection(pair1.serverConn, { allowedNodeId: 'node-reopen', authScheme: 'bearer' });
      pair1.clientConn.send(
        encodeFrame({
          type: 'node.hello',
          protocolVersion: PROTOCOL_VERSION,
          nodeId: 'node-reopen',
          os: 'linux',
          arch: 'x64',
          transportMode: 'remote-cas',
          runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          activeLeases: [],
          ts: Date.now(),
        }),
      );
      await ack1.promise;

      const dispatched = server.dispatchTurn({
        nodeId: 'node-reopen',
        turnId: 'turn-sleep-1',
        actorId: 'worker-1',
        agentType: 'default',
        actionScope: makeScope('complete sleep turn'),
        inputManifestSha256: computeSha256('manifest-1'),
      });
      assert.equal(dispatched.ok, true);
      assert.equal(dispatched.lease?.leaseEpoch, 1);

      pair1.clientConn.close(1001, 'network_lost');
      const cancelled = server.cancelTurn('turn-sleep-1', 'worktree_lease_expired');
      assert.equal(cancelled.cancelled, true);
      assert.equal(server.getTurnLease('turn-sleep-1')?.state, 'cancelled');

      // 2. Node wakes/reconnects reporting state: 'completing' for epoch 1
      const pair2 = createMockTransportPair();
      const helloAck2 = createDeferred<ReturnType<typeof decodeFrame>>();
      const completeAck2 = createDeferred<ReturnType<typeof decodeFrame>>();
      pair2.clientConn.onMessage((raw) => {
        const f = decodeFrame(raw);
        if (f.type === 'control.hello_ack') helloAck2.resolve(f);
        if (f.type === 'turn.complete_ack') completeAck2.resolve(f);
      });
      server.attachConnection(pair2.serverConn, { allowedNodeId: 'node-reopen', authScheme: 'bearer' });
      pair2.clientConn.send(
        encodeFrame({
          type: 'node.hello',
          protocolVersion: PROTOCOL_VERSION,
          nodeId: 'node-reopen',
          os: 'linux',
          arch: 'x64',
          transportMode: 'remote-cas',
          runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          activeLeases: [{ turnId: 'turn-sleep-1', leaseEpoch: 1, state: 'completing' }],
          ts: Date.now(),
        }),
      );

      const ackFrame = await helloAck2.promise;
      assert.equal(ackFrame.type, 'control.hello_ack');
      assert.deepEqual(ackFrame.reconciledLeases, [
        { turnId: 'turn-sleep-1', leaseEpoch: 1, action: 'continue' },
      ]);
      assert.equal(server.getTurnLease('turn-sleep-1')?.state, 'connected');
      assert.equal(server.listReopenedActiveLeases('node-reopen').length, 1);

      const outputSha256 = computeSha256('completed-result');
      pair2.clientConn.send(
        encodeFrame({
          type: 'turn.complete',
          turnId: 'turn-sleep-1',
          leaseEpoch: 1,
          outcome: 'ok',
          outputSha256,
          ts: Date.now(),
        }),
      );
      const cAck = await completeAck2.promise;
      assert.equal(cAck.type, 'turn.complete_ack');
      assert.equal(cAck.turnId, 'turn-sleep-1');
      assert.equal(cAck.leaseEpoch, 1);
      assert.equal(server.getTurnLease('turn-sleep-1')?.state, 'completed');
      assert.equal(server.getTurnLease('turn-sleep-1')?.outputSha256, outputSha256);
      assert.equal(server.listReopenedActiveLeases('node-reopen').length, 0);
      assert.ok(
        reopenedTransitions.some(
          (ev) => ev.turnId === 'turn-sleep-1' && ev.to === 'completed' && ev.outputSha256 === outputSha256,
        ),
      );
    } finally {
      await server.close();
    }
  });
});
