import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  type NodePairCreateResponse,
  type NodePairExchangeResponse,
} from '../../kernel/src/index.ts';
import {
  CasHttpError,
  ControlPlaneWssServer,
  GatewayNodeWssBridge,
  LeafNodeClient,
  LeaseStateMachine,
  NodeWssClient,
  PROTOCOL_VERSION,
  ProtocolValidationError,
  createCombinedNodeAuthenticator,
  validateFrame,
  REMOTE_NODE_IDENTITY_FILENAME,
  REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
  decodeFrame,
  encodeFrame,
  generateNodeEd25519Keypair,
  runNodeCli,
  type ControlHelloAckFrame,
  type LeaseTransitionEvent,
  type NodeCliConnectParams,
  type TransportConnection,
  type TurnCompleteAckFrame,
  type NodeProtocolFrame,
  type TurnCompleteFrame,
} from '../src/index.ts';
import { resolveIpcEndpoint } from '../../platform/src/index.ts';
import { mapKernelReconcileDirectives } from '../src/kernel-uds-rpc.ts';
import { openNode24WebSocket, Rfc6455ServerConnection, upgradeHttpToWebSocket } from '../src/rfc6455.ts';
import { createDeferred, sleep, waitFor, withTimeout } from './helpers/async.ts';
import { makeTmpDir } from './helpers/tmp.ts';
import { createFakeConn, createTcpProxy, makeScope } from './helpers/wss.ts';

const NODE_INDEX_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/index.ts')).href;

function hermeticEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.LEAF_STATE_DB;
  delete env.LEAF_TRACES_DIR;
  delete env.LEAF_DATA_DIR;
  delete env.LEAF_EXECD_SOCK;
  return { ...env, LEAF_MODE: 'local' };
}

async function startKernelBridgeHarness(opts: {
  prefix: string;
  withHttp?: boolean;
  kernelRequest?: (kClient: KernelClient) => <T = unknown>(req: Record<string, unknown> & { op: string }) => Promise<T>;
}) {
  const dir = makeTmpDir(opts.prefix);
  const db = openKernelDb(path.join(dir, 'state.db'));
  const sockPath = resolveIpcEndpoint({ dataDir: dir, role: 'kernel' }).address;
  const kernel = new KernelServer(db, {
    socketPath: sockPath,
    tracesDir: path.join(dir, 'traces'),
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
    idleSweepIntervalMs: 0,
    env: hermeticEnv(),
  });
  const kClient = new KernelClient(sockPath);
  const httpServer = opts.withHttp ? http.createServer((_req, res) => { res.statusCode = 404; res.end(); }) : null;
  const bridge = new GatewayNodeWssBridge({
    ...(opts.kernelRequest ? { kernelRequest: opts.kernelRequest(kClient) } : { kernelSocketPath: sockPath }),
    heartbeatIntervalMs: 60_000,
    onError: () => {},
  });
  const detach = httpServer ? bridge.attachToHttpServer(httpServer) : null;

  await kernel.start();
  await kClient.connect();
  let wsUrl = '';
  if (httpServer) {
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    wsUrl = `ws://127.0.0.1:${(httpServer.address() as net.AddressInfo).port}/ws/node`;
  }

  const pairNode = async (nodeId: string, deviceLabel: string) => {
    const kp = generateNodeEd25519Keypair();
    const pair = await kClient.request<NodePairCreateResponse>({ op: 'node_pair.create', deviceLabel });
    const exch = await kClient.request<NodePairExchangeResponse>({
      op: 'node_pair.exchange',
      code: pair.code,
      publicKeyPem: kp.publicKeyPem,
      nodeId,
      os: 'darwin',
      arch: 'arm64',
    });
    assert.equal(exch.ok, true);
    return kp;
  };

  const close = async () => {
    detach?.();
    await bridge.close().catch(() => {});
    if (httpServer) await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await kClient.close();
    await kernel.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { dir, db, sockPath, kernel, kClient, bridge, wsUrl, pairNode, close };
}

function writePairedIdentityFile(
  filePath: string,
  opts: { nodeId: string; baseUrl: string; wsUrl: string; credentialId?: string },
) {
  const kp = generateNodeEd25519Keypair();
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({
      schemaVersion: REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
      nodeId: opts.nodeId,
      credentialId: opts.credentialId ?? 'cred-paired-test',
      keyAlg: 'ed25519',
      publicKeyPem: kp.publicKeyPem,
      privateKeyPem: kp.privateKeyPem,
      baseUrl: opts.baseUrl,
      wsUrl: opts.wsUrl,
      pairedAt: Date.now(),
      deviceLabel: 'Paired-Test-Mac',
    }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return kp;
}

describe('WSS handshake races, stability, reconnect keepalive & paired CLI connect', () => {
  it('backs off superseded clients without displacing the new owner or interrupting its turn', async () => {
    const nodeId = 'node-shared';
    let reconciliations = 0;
    const server = new ControlPlaneWssServer({
      onBeforeHelloAck: async () => { reconciliations++; },
    });
    const { url } = await server.listen();
    const retries: Array<{ reason: string; delay?: number; at: number }> = [];
    const first = new LeafNodeClient({
      nodeId, url, reconnectBaseMs: 5,
      onDisconnected: (reason, delay) => retries.push({ reason, delay, at: performance.now() }),
      onTurn: async () => ({ outcome: 'ok' }),
    });
    const finish = createDeferred<void>();
    const replacement = new LeafNodeClient({
      nodeId, url,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => { await finish.promise; return { outcome: 'ok' }; },
    });
    try {
      await first.connect();
      await replacement.connect();
      const owner = server.getActiveOwnerConnId(nodeId);
      const turnId = 'turn-shared';
      assert.ok(server.dispatchTurn({ nodeId, turnId, agentType: 'default', actionScope: makeScope('shared') }).ok);
      await waitFor(() => retries.length >= 3 && replacement.getActiveTurnCount() === 1);
      for (const [i, retry] of retries.slice(0, 3).entries()) {
        assert.equal(retry.reason, 'superseded_by_reconnect');
        const base = 80 * 2 ** i;
        assert.ok(retry.delay && retry.delay >= base * 0.75 && retry.delay <= base * 1.25);
        if (i < 2) assert.ok(retries[i + 1].at - retry.at >= retry.delay - 5, 'retried before the scheduled delay');
      }
      assert.equal(reconciliations, 2);
      assert.equal(server.getActiveOwnerConnId(nodeId), owner);
      assert.equal(server.getTurnLease(turnId)?.state, 'connected');
      finish.resolve();
      await waitFor(() => server.getTurnLease(turnId)?.state === 'completed');
      await replacement.close();
      await waitFor(() => first.isConnected());
      assert.equal(reconciliations, 3);
    } finally {
      finish.resolve();
      await first.close();
      await replacement.close();
      await server.close();
    }
  });

  it('keeps backoff across short successful handshakes and resets after ten seconds online', async () => {
    const server = new ControlPlaneWssServer({});
    const { url } = await server.listen();
    const nodeId = 'node-flapping';
    let now = 0;
    const attempts: number[] = [];
    const client = new LeafNodeClient({
      nodeId, url, now: () => now, reconnectBaseMs: 20,
      beforeConnect: async attempt => { attempts.push(attempt); },
      onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      await client.connect();
      for (const dwell of [0, 9_999, 10_000]) {
        now += dwell;
        const previousAttempts = attempts.length;
        const owner = server.getActiveOwnerConnId(nodeId)!;
        assert.ok(server.disconnectNodeConn(nodeId, owner, 'network_flap', 1012));
        await waitFor(() => attempts.length > previousAttempts && client.isConnected());
      }
      assert.deepEqual(attempts, [0, 1, 2, 1]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('older in-flight node.hello does not overwrite or close a newer concurrent connection for the same nodeId', async () => {
    const firstEntered = createDeferred<void>();
    const releaseFirst = createDeferred<void>();
    const abortedOwners: Array<{ nodeId: string; ownerConnId: string; closeReason?: string }> = [];
    let helloHookCalls = 0;

    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 30_000,
      onBeforeHelloAck: async () => {
        if (++helloHookCalls === 1) {
          firstEntered.resolve();
          await releaseFirst.promise;
        }
      },
      onHelloAborted: (info) => abortedOwners.push(info),
    });
    const connA = createFakeConn();
    const connB = createFakeConn();

    try {
      server.attachConnection(connA.conn);
      server.attachConnection(connB.conn);

      connA.receive(encodeFrame({
        type: 'node.hello',
        protocolVersion: 1,
        nodeId: 'node-race',
        os: 'darwin',
        arch: 'arm64',
        runtimes: [{ agentType: 'agy', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        activeLeases: [],
        status: 'online',
        ts: Date.now(),
      }));
      await firstEntered.promise;

      connB.receive(encodeFrame({
        type: 'node.hello',
        protocolVersion: 1,
        nodeId: 'node-race',
        os: 'linux',
        arch: 'x64',
        runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        activeLeases: [],
        status: 'online',
        ts: Date.now(),
      }));
      await sleep(20);

      const bAck = connB.sent.map(decodeFrame).find((f) => f.type === 'control.hello_ack') as ControlHelloAckFrame | undefined;
      assert.ok(bAck, 'expected connB to receive control.hello_ack');
      assert.equal(connB.isOpen(), true);
      const ownerB = server.getActiveOwnerConnId('node-race');
      assert.ok(ownerB);

      releaseFirst.resolve();
      await sleep(20);

      assert.equal(connA.isOpen(), false, 'stale connA should be closed');
      assert.equal(connA.closedEvents[0]?.code, 1012);
      assert.equal(connA.closedEvents[0]?.reason, 'superseded_by_reconnect');
      assert.equal(connA.sent.map(decodeFrame).some((f) => f.type === 'control.hello_ack'), false);
      assert.equal(abortedOwners.length, 1);

      assert.equal(connB.isOpen(), true, 'newer connB must NOT be killed by stale connA');
      assert.equal(connB.closedEvents.length, 0);
      assert.equal(server.getActiveOwnerConnId('node-race'), ownerB);
      assert.equal(server.getLiveNode('node-race')?.os, 'linux');

      connB.receive(encodeFrame({
        type: 'node.heartbeat',
        nodeId: 'node-race',
        runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 3, health: 'healthy' }],
        activeLeases: [],
        status: 'online',
        ts: Date.now(),
      }));
      await sleep(20);
      assert.ok(connB.sent.map(decodeFrame).find((f) => f.type === 'control.heartbeat_ack'));
    } finally {
      await server.close();
    }
  });

  it('reports a TLS failure without leaking URL secrets or probing the server again', async () => {
    let connections = 0;
    const server = net.createServer(socket => {
      connections++;
      socket.once('data', () => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    const url = `wss://user:private-password@127.0.0.1:${port}/ws/node?private-query#private-hash`;
    const failed = createDeferred<string>();
    const client = new LeafNodeClient({
      nodeId: 'tls-node', url, reconnectBaseMs: 10_000,
      onConnectError: reason => failed.resolve(reason),
      onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      let code: string | undefined;
      await assert.rejects(openNode24WebSocket(url), (err: NodeJS.ErrnoException) => {
        code = err.code;
        assert.match(code ?? '', /^(EPROTO|ERR_SSL_|ERR_TLS_)/);
        assert.match(err.message, /TLS handshake/);
        assert.doesNotMatch(err.message, /private-|user:|Bad Request/);
        return true;
      });
      assert.equal(connections, 1);
      const pending = client.connect(Infinity).catch(() => {});
      assert.equal(await withTimeout(failed.promise, 2_000), code);
      assert.equal(connections, 2, 'the client should open just one more TCP connection');
      await client.close();
      await pending;
    } finally {
      await client.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('TCP blackhole handshakeTimeoutMs rejects & destroys socket, backs off, and reconnects when recovered', async () => {
    const serverSockets = new Set<net.Socket>();
    let blackholeMode = true;
    let attemptTimestamps: number[] = [];
    let closedBlackholeSockets = 0;

    const realServer = new ControlPlaneWssServer({ heartbeatIntervalMs: 5_000 });
    const realAddr = await realServer.listen();
    const blackholeProxy = net.createServer((clientSock) => {
      attemptTimestamps.push(Date.now());
      serverSockets.add(clientSock);
      clientSock.on('error', () => {});
      if (blackholeMode) {
        clientSock.on('close', () => {
          serverSockets.delete(clientSock);
          closedBlackholeSockets += 1;
        });
        return;
      }
      const upstream = net.connect(realAddr.port, '127.0.0.1');
      serverSockets.add(upstream);
      clientSock.on('close', () => { serverSockets.delete(clientSock); upstream.destroy(); });
      upstream.on('close', () => { serverSockets.delete(upstream); clientSock.destroy(); });
      upstream.on('error', () => clientSock.destroy());
      clientSock.pipe(upstream);
      upstream.pipe(clientSock);
    });
    await new Promise<void>((res) => blackholeProxy.listen(0, '127.0.0.1', () => res()));
    const url = `ws://127.0.0.1:${(blackholeProxy.address() as net.AddressInfo).port}/ws/node`;

    const t0 = Date.now();
    await assert.rejects(() => openNode24WebSocket(url, { handshakeTimeoutMs: 80 }), /WebSocket handshake timed out after 80ms/);
    assert.ok(Date.now() - t0 < 2_000, 'handshake timeout must fire promptly');
    await sleep(40);
    assert.ok(closedBlackholeSockets >= 1, 'timed-out handshake must close underlying TCP socket');

    attemptTimestamps = [];
    const connectedDeferred = createDeferred<ControlHelloAckFrame>();
    const client = new LeafNodeClient({
      nodeId: 'node-blackhole-test',
      url,
      handshakeTimeoutMs: 60,
      reconnectBaseMs: 25,
      reconnectMaxMs: 120,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onConnected: (ack) => connectedDeferred.resolve(ack),
      onTurn: async () => ({ outcome: 'ok' }),
    });

    try {
      const firstConnect = client.connect(4_000);
      await waitFor(() => attemptTimestamps.length >= 3, 2_000, 15);
      blackholeMode = false;
      const ack = await withTimeout(connectedDeferred.promise, 3_000, 'post-blackhole connect');
      await firstConnect;
      assert.equal(ack.nodeId, 'node-blackhole-test');
      assert.equal(client.isConnected(), true);
    } finally {
      await client.close();
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((res) => blackholeProxy.close(() => res()));
      await realServer.close();
    }
  });

  it('startHeartbeat() catches interval throw and triggers clean disconnect/reconnect', async () => {
    const server = new ControlPlaneWssServer({ heartbeatIntervalMs: 35 });
    const addr = await server.listen();
    let throwOnNextHeartbeat = false;
    let connectCount = 0;
    const disconnected = createDeferred<string>();
    const reconnected = createDeferred<ControlHelloAckFrame>();

    const client = new LeafNodeClient({
      nodeId: 'node-hb-throw',
      url: addr.url,
      reconnectBaseMs: 20,
      reconnectMaxMs: 50,
      getRuntimes: () => {
        if (throwOnNextHeartbeat) {
          throwOnNextHeartbeat = false;
          throw new Error('simulated heartbeat runtime read failure');
        }
        return [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }];
      },
      onConnected: (ack) => { if (++connectCount === 2) reconnected.resolve(ack); },
      onDisconnected: (reason) => disconnected.resolve(reason),
      onTurn: async () => ({ outcome: 'ok' }),
    });

    try {
      await client.connect();
      throwOnNextHeartbeat = true;
      assert.equal(await withTimeout(disconnected.promise, 2_000, 'heartbeat disconnect'), 'heartbeat_send_error');
      const ack2 = await withTimeout(reconnected.promise, 2_000, 'post-heartbeat reconnect');
      assert.equal(ack2.nodeId, 'node-hb-throw');
      assert.equal(client.isConnected(), true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('evicts terminal/rejected completions (unknown_turn, stale_epoch) from pendingCompletions instead of resending forever', async () => {
    const seenCompletes: Array<{ turnId: string; leaseEpoch: number }> = [];
    let connCount = 0;
    const rawServer = http.createServer();
    const activeSockets = new Set<net.Socket>();
    const secondHelloReceived = createDeferred<string[]>();

    rawServer.on('upgrade', (req, socket, head) => {
      activeSockets.add(socket as net.Socket);
      const ws = upgradeHttpToWebSocket(req, socket, head);
      if (!ws) return;
      const currentConn = ++connCount;

      ws.onMessage((raw) => {
        const frame = decodeFrame(raw);
        if (frame.type === 'node.hello') {
          if (currentConn === 2) secondHelloReceived.resolve(frame.activeLeases.map((l) => l.turnId));
          const reconciledLeases = frame.activeLeases.map((tok) =>
            tok.turnId === 'turn-unknown-recon'
              ? { turnId: tok.turnId, leaseEpoch: tok.leaseEpoch, action: 'cancel_stale' as const, reason: 'unknown_turn' }
              : { turnId: tok.turnId, leaseEpoch: tok.leaseEpoch, action: 'continue' as const },
          );
          ws.send(encodeFrame({
            type: 'control.hello_ack',
            protocolVersion: PROTOCOL_VERSION,
            nodeId: frame.nodeId,
            sessionId: `sess-${currentConn}`,
            heartbeatIntervalMs: 5_000,
            graceDisconnectMs: 30_000,
            reconciledLeases,
            ts: Date.now(),
          }));
          if (currentConn === 1) {
            for (const turnId of ['turn-reject-ack', 'turn-cancel-stale', 'turn-unknown-recon']) {
              ws.send(encodeFrame({
                type: 'turn.assign',
                turnId,
                leaseEpoch: 1,
                agentType: 'default',
                actionScope: makeScope(`test ${turnId}`),
                ts: Date.now(),
              }));
            }
          }
        } else if (frame.type === 'turn.complete') {
          seenCompletes.push({ turnId: frame.turnId, leaseEpoch: frame.leaseEpoch });
          if (frame.turnId === 'turn-reject-ack') {
            ws.send(JSON.stringify({ type: 'turn.complete_ack', turnId: frame.turnId, leaseEpoch: 2, accepted: false, reason: 'stale_epoch', ts: Date.now() }));
          } else if (frame.turnId === 'turn-cancel-stale') {
            ws.send(encodeFrame({ type: 'turn.cancel', turnId: frame.turnId, leaseEpoch: 1, reason: 'unknown_turn', ts: Date.now() }));
          } else if (frame.turnId === 'turn-unknown-recon') {
            ws.close(1001, 'drop_before_ack');
          }
        }
      });
    });

    await new Promise<void>((res) => rawServer.listen(0, '127.0.0.1', () => res()));
    const secondConnected = createDeferred<ControlHelloAckFrame>();
    let clientConnects = 0;

    const client = new LeafNodeClient({
      nodeId: 'node-evict-test',
      url: `ws://127.0.0.1:${(rawServer.address() as net.AddressInfo).port}/ws/node`,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      runtimes: [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
      onConnected: (ack) => { if (++clientConnects === 2) secondConnected.resolve(ack); },
      onTurn: async (turn) => {
        if (turn.turnId === 'turn-unknown-recon') await sleep(40);
        return { outcome: 'ok' };
      },
    });

    try {
      await client.connect();
      const advertisedOnReconnect = await withTimeout(secondHelloReceived.promise, 3_000, 'reconnect hello');
      await secondConnected.promise;
      assert.deepEqual(advertisedOnReconnect, ['turn-unknown-recon']);
      assert.equal(client.getPendingCompletionCount(), 0);
      assert.equal(client.getActiveLeaseTokens().length, 0);
      assert.equal(seenCompletes.filter((c) => c.turnId === 'turn-unknown-recon').length, 1);
    } finally {
      await client.close();
      for (const s of activeSockets) s.destroy();
      await new Promise<void>((res) => rawServer.close(() => res()));
    }
  });

  it('propagates turn.complete outputSha256 idempotently across LeaseStateMachine & WSS reconnect replay', async () => {
    let now = 10_000;
    const transitions: LeaseTransitionEvent[] = [];
    const lsm = new LeaseStateMachine({ disableRealTimers: true, now: () => now });
    lsm.onTransition((ev) => transitions.push(ev));

    const outputSha = 'a'.repeat(64);
    assert.equal(lsm.assignTurn('turn-1', 'node-1', now).ok, true);
    now += 500;
    const completed = lsm.completeTurn('turn-1', 'node-1', 1, 'ok', now, { outputSha256: outputSha });
    assert.equal(completed.accepted, true);
    assert.equal(completed.lease.outputSha256, outputSha);
    assert.equal(lsm.getLease('turn-1')?.outputSha256, outputSha);
    assert.equal(transitions.find((e) => e.turnId === 'turn-1' && e.to === 'completed')?.outputSha256, outputSha);

    const countBefore = transitions.length;
    const replay = lsm.completeTurn('turn-1', 'node-1', 1, 'ok', now + 100, { outputSha256: 'b'.repeat(64) });
    assert.equal(replay.accepted, false);
    assert.equal(replay.reason, 'already_terminal');
    assert.equal(replay.lease?.outputSha256, outputSha);
    assert.equal(lsm.getLease('turn-1')?.outputSha256, outputSha);
    assert.equal(transitions.length, countBefore);

    lsm.assignTurn('turn-2', 'node-1', now);
    const badShaRes = lsm.completeTurn('turn-2', 'node-1', 1, 'error', now + 10, { outputSha256: 'NOT-A-VALID-SHA', error: 'boom' });
    assert.equal(badShaRes.accepted, true);
    assert.equal(badShaRes.lease.outputSha256, undefined);
    assert.equal(badShaRes.lease.error, 'boom');

    const wireSha = 'c'.repeat(64);
    const completedFrames: TurnCompleteFrame[] = [];
    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 5_000,
      graceDisconnectMs: 30_000,
      nodeTokens: { 'node-replay': 'tok-replay' },
      onTurnComplete: (frame) => completedFrames.push(frame),
    });
    const addr = await server.listen();
    const proxy = await createTcpProxy(addr.port);
    const turnStarted = createDeferred<void>();
    const releaseTurn = createDeferred<void>();
    const disconnected = createDeferred<void>();
    server.leaseMachine.onTransition((ev) => {
      if (ev.turnId === 'turn-replay-1' && ev.to === 'grace_disconnected') disconnected.resolve();
    });

    const receivedAcks: TurnCompleteAckFrame[] = [];
    const client = new LeafNodeClient({
      nodeId: 'node-replay',
      url: proxy.url,
      authToken: 'tok-replay',
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => {
        turnStarted.resolve();
        await releaseTurn.promise;
        return { outcome: 'ok', outputSha256: wireSha };
      },
    });
    client.onNotify((f) => { if (f.type === 'turn.complete_ack') receivedAcks.push(f); });

    try {
      await client.connect(5_000);
      assert.equal(server.dispatchTurn({ turnId: 'turn-replay-1', nodeId: 'node-replay', agentType: 'default', actionScope: 'actor_turn: kind=worker actor=w-replay' }).ok, true);
      await turnStarted.promise;

      proxy.dropAll();
      await disconnected.promise;
      releaseTurn.resolve();

      await waitFor(() => receivedAcks.some((a) => a.turnId === 'turn-replay-1'), 5_000, 15);
      const firstAck = receivedAcks.find((a) => a.turnId === 'turn-replay-1')!;
      assert.equal(firstAck.accepted, undefined);
      assert.equal(completedFrames.length, 1);
      assert.equal(completedFrames[0]!.outputSha256, wireSha);
      assert.equal(server.getTurnLease('turn-replay-1')?.outputSha256, wireSha);

      const acksBeforeReplay = receivedAcks.length;
      (client as unknown as { conn: TransportConnection }).conn.send(encodeFrame({
        type: 'turn.complete',
        turnId: 'turn-replay-1',
        leaseEpoch: 1,
        outcome: 'ok',
        outputSha256: wireSha,
        ts: Date.now(),
      }));
      await waitFor(() => receivedAcks.length > acksBeforeReplay, 3_000, 15);
      const replayAck = receivedAcks.at(-1)!;
      assert.equal(replayAck.turnId, 'turn-replay-1');
      assert.equal(replayAck.accepted, undefined);
      assert.equal(replayAck.reason, undefined);
      assert.equal(completedFrames.length, 1);
      assert.equal(server.getTurnLease('turn-replay-1')?.outputSha256, wireSha);
    } finally {
      await client.close();
      await proxy.close();
      await server.close();
    }
  });

  it('keeps standalone Node process alive across disconnect to auto-reconnect, honors disableReconnect(), and loads paired CLI defaults', async (t) => {
    const nodeId = 'standalone-client';
    const token = 'tok-standalone';
    const startWss = async (port: number) => {
      const wss = new ControlPlaneWssServer({ nodeTokens: { [nodeId]: token } });
      const httpServer = http.createServer();
      httpServer.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head));
      await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, '127.0.0.1', () => resolve());
      });
      return { wss, httpServer, port: (httpServer.address() as net.AddressInfo).port };
    };

    const tmp = makeTmpDir('leaf-reconnect-subproc-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const scriptPath = path.join(tmp, 'client-runner.mjs');
    fs.writeFileSync(
      scriptPath,
      `import { LeafNodeClient } from ${JSON.stringify(NODE_INDEX_URL)};
let resolveDone;
const done = new Promise((r) => { resolveDone = r; });
let connectCount = 0;
const client = new LeafNodeClient({
  nodeId: process.env.TEST_NODE_ID, url: process.env.TEST_WS_URL, authToken: process.env.TEST_TOKEN,
  reconnectBaseMs: 50, reconnectMaxMs: 100, onTurn: async () => ({ outcome: 'ok' }),
  onConnected: () => {
    connectCount += 1;
    process.stdout.write(JSON.stringify({ event: 'connected', count: connectCount }) + '\\n');
    if (connectCount >= 2) void client.close('test_done').then(() => resolveDone());
  },
  onDisconnected: (reason) => process.stdout.write(JSON.stringify({ event: 'disconnected', reason }) + '\\n'),
});
await client.connect(5_000);
await done;
process.exit(0);\n`,
      'utf8',
    );

    let srv1: Awaited<ReturnType<typeof startWss>> | null = null;
    let srv2: Awaited<ReturnType<typeof startWss>> | null = null;
    let child: ReturnType<typeof spawn> | null = null;
    try {
      srv1 = await startWss(0);
      const port = srv1.port;
      child = spawn(process.execPath, ['--conditions=@leaf/source', scriptPath], {
        env: { PATH: process.env.PATH ?? '', TEST_NODE_ID: nodeId, TEST_WS_URL: `ws://127.0.0.1:${port}/ws/node`, TEST_TOKEN: token },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
      child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child!.once('exit', (code, signal) => resolve({ code, signal }));
      });

      await waitFor(() => stdout.includes('"event":"connected","count":1'), 5_000);
      await srv1.wss.close();
      await new Promise<void>((r) => srv1!.httpServer.close(() => r()));
      srv1 = null;

      await waitFor(() => stdout.includes('"event":"disconnected"'), 5_000);
      await sleep(300);
      assert.equal(child.exitCode, null, `Client exited prematurely (code=${child.exitCode}, stderr=${stderr})`);
      assert.equal(stderr.includes('unsettled top-level await'), false);

      srv2 = await startWss(port);
      const result = await withTimeout(exitPromise, 6_000, 'reconnect & exit');
      assert.equal(result.code, 0, `Expected exit 0, got code=${result.code}, stderr=${stderr}`);
      assert.ok(stdout.includes('"event":"connected","count":2'));
      assert.equal(stderr.includes('unsettled top-level await'), false);
    } finally {
      if (child && child.exitCode === null) child.kill('SIGKILL');
      for (const srv of [srv1, srv2]) {
        if (srv) {
          await srv.wss.close().catch(() => {});
          await new Promise<void>((r) => srv.httpServer.close(() => r()));
        }
      }
    }

    // disableReconnect() prevents reconnect attempts after credential_revoked
    let upgradeCount = 0;
    const disableWss = new ControlPlaneWssServer({ nodeTokens: { 'disable-node': 'tok-disable' } });
    const disableHttp = http.createServer();
    disableHttp.on('upgrade', (req, socket, head) => { upgradeCount += 1; disableWss.handleUpgrade(req, socket, head); });
    await new Promise<void>((r) => disableHttp.listen(0, '127.0.0.1', r));
    const reasons: string[] = [];
    const disableClient = new LeafNodeClient({
      nodeId: 'disable-node',
      url: `ws://127.0.0.1:${(disableHttp.address() as net.AddressInfo).port}/ws/node`,
      authToken: 'tok-disable',
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      onTurn: async () => ({ outcome: 'ok' }),
      onDisconnected: (reason) => {
        reasons.push(reason);
        if (reason === 'credential_revoked') disableClient.disableReconnect();
      },
    });
    try {
      await disableClient.connect(5_000);
      assert.equal(upgradeCount, 1);
      assert.equal(disableWss.disconnectNode('disable-node', 'credential_revoked'), true);
      await waitFor(() => reasons.includes('credential_revoked'), 3_000);
      await sleep(150);
      assert.equal(upgradeCount, 1);
      assert.equal(disableClient.isConnected(), false);
    } finally {
      await disableClient.close();
      await disableWss.close();
      await new Promise<void>((r) => disableHttp.close(() => r()));
    }

    // leaf node connect with omitted --url/--mode loads paired identity & defaults to remote-cas
    const pairedDir = path.join(tmp, 'paired');
    const emptyDir = path.join(tmp, 'empty');
    const customDir = path.join(tmp, 'custom');
    fs.mkdirSync(emptyDir, { recursive: true });
    const wsUrl = 'ws://192.168.10.20:3140/ws/node';
    const { privateKeyPem } = writePairedIdentityFile(path.join(pairedDir, REMOTE_NODE_IDENTITY_FILENAME), {
      nodeId: 'paired-mac-studio',
      baseUrl: 'http://192.168.10.20:3140',
      wsUrl,
    });
    const customIdentityPath = path.join(customDir, 'custom-identity.json');
    const { privateKeyPem: customPem } = writePairedIdentityFile(customIdentityPath, {
      nodeId: 'paired-custom-node',
      baseUrl: 'https://cp.example.invalid/leaf',
      wsUrl: 'wss://cp.example.invalid/leaf/ws/node',
    });

    const runConnect = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
      let captured: NodeCliConnectParams | null = null;
      let stderr = '';
      const code = await runNodeCli(['connect', ...args], {
        env,
        stdout: () => {},
        stderr: (c) => { stderr += c; },
        connectRuntime: async (params) => { captured = params; return 0; },
      });
      return { code, captured: captured as NodeCliConnectParams | null, stderr };
    };

    const envPaired = await runConnect([], { LEAF_DATA_DIR: pairedDir });
    assert.equal(envPaired.code, 0, envPaired.stderr);
    assert.equal(envPaired.captured?.mode, 'remote-cas');
    assert.equal(envPaired.captured?.transportMode, 'remote-cas');
    assert.equal(envPaired.captured?.placement, 'desktop');
    assert.equal(envPaired.captured?.url, wsUrl);
    assert.equal(envPaired.captured?.nodeId, 'paired-mac-studio');
    assert.equal(envPaired.captured?.privateKeyPem, privateKeyPem);

    const flagPaired = await runConnect(['--data-dir', pairedDir]);
    assert.equal(flagPaired.code, 0, flagPaired.stderr);
    assert.equal(flagPaired.captured?.mode, 'remote-cas');
    assert.equal(flagPaired.captured?.url, wsUrl);
    assert.equal(flagPaired.captured?.nodeId, 'paired-mac-studio');

    const customIdRes = await runConnect(['--identity-file', customIdentityPath]);
    assert.equal(customIdRes.code, 0, customIdRes.stderr);
    assert.equal(customIdRes.captured?.mode, 'remote-cas');
    assert.equal(customIdRes.captured?.placement, 'desktop');
    assert.equal(customIdRes.captured?.url, 'wss://cp.example.invalid/leaf/ws/node');
    assert.equal(customIdRes.captured?.nodeId, 'paired-custom-node');
    assert.equal(customIdRes.captured?.privateKeyPem, customPem);

    const overrideFlag = await runConnect(['--mode', 'local', '--url', 'ws://127.0.0.1:3140/ws/node'], { LEAF_DATA_DIR: pairedDir });
    assert.equal(overrideFlag.code, 0, overrideFlag.stderr);
    assert.equal(overrideFlag.captured?.mode, 'local');
    assert.equal(overrideFlag.captured?.transportMode, 'local-fs');
    assert.equal(overrideFlag.captured?.placement, 'server');
    assert.equal(overrideFlag.captured?.privateKeyPem, undefined);

    const overrideEnv = await runConnect(['--url', 'ws://127.0.0.1:3140/ws/node'], { LEAF_DATA_DIR: pairedDir, LEAF_NODE_MODE: 'local' });
    assert.equal(overrideEnv.code, 0, overrideEnv.stderr);
    assert.equal(overrideEnv.captured?.mode, 'local');
    assert.equal(overrideEnv.captured?.placement, 'server');

    const unpairedRes = await runConnect([], { LEAF_DATA_DIR: emptyDir });
    assert.equal(unpairedRes.code, 2);
    assert.match(unpairedRes.stderr, /requires --url/);
  });
});

describe('Kernel reconnect lease-epoch fencing & heartbeat split-brain prevention', () => {
  it('forwards activeLeases with leaseEpoch to Kernel reconcile_node and rejects stale epoch=1 after Gateway restart', async () => {
    const tmpDir = makeTmpDir('leaf-fencing-');
    const db = openKernelDb(path.join(tmpDir, 'state.db'));
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir: path.join(tmpDir, 'traces'),
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      disableTimers: true,
    });
    await kernel.start();
    const kernelClient = new KernelClient(socketPath);
    await kernelClient.connect();

    const reconcilePayloads: Array<Record<string, unknown>> = [];
    const spyingRpc = async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
      if (req.op === 'worktree_lease.reconcile_node') reconcilePayloads.push(structuredClone(req));
      return kernelClient.request<T>(req as never);
    };

    const secret = 'tok-split-1';
    const bridge1 = new GatewayNodeWssBridge({ nodeTokens: { 'node-split-1': secret }, kernelRequest: spyingRpc, heartbeatIntervalMs: 30_000 });
    let bridge2: GatewayNodeWssBridge | null = null;
    const addr1 = await bridge1.wssServer.listen();
    const proxy = await createTcpProxy(addr1.port);

    const turnStarted = createDeferred<void>();
    const turnAborted = createDeferred<void>();
    const disconnectObserved = createDeferred<void>();
    const reconnectAck = createDeferred<ControlHelloAckFrame>();
    const releaseTurn = createDeferred<void>();
    let connectCount = 0;

    bridge1.wssServer.leaseMachine.onTransition((ev) => {
      if (ev.turnId === 'turn-split-1' && ev.to === 'grace_disconnected') disconnectObserved.resolve();
    });

    const client = new NodeWssClient({
      nodeId: 'node-split-1',
      url: proxy.url,
      authToken: secret,
      heartbeatIntervalMs: 30_000,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      runtimes: [{ agentType: 'claude-code', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onConnected: (ack) => { if (++connectCount === 2) reconnectAck.resolve(ack); },
      onTurn: async (_turn, signal) => {
        signal.addEventListener('abort', () => turnAborted.resolve(), { once: true });
        turnStarted.resolve();
        await Promise.race([
          releaseTurn.promise,
          new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
        ]);
        return { outcome: signal.aborted ? 'cancelled' : 'ok' };
      },
    });

    try {
      await client.connect();
      const lease1 = await kernelClient.request<{ ok: true; lease: { leaseId: string; leaseEpoch: number } }>({
        op: 'worktree_lease.acquire',
        nodeId: 'node-split-1',
        actorId: 'actor-split-1',
        turnId: 'turn-split-1',
        worktreePath: '/work/wt/split-1',
        branch: 'feat/split',
      });
      assert.equal(lease1.ok, true);
      assert.equal(lease1.lease.leaseEpoch, 1);

      assert.equal(
        bridge1.dispatchTurn('node-split-1', {
          turnId: 'turn-split-1',
          agentType: 'claude-code',
          actionScope: makeScope('verify epoch fencing on reconnect'),
          leaseEpoch: 1,
          worktreeLeaseId: lease1.lease.leaseId,
          worktreePath: '/work/wt/split-1',
        }).ok,
        true,
      );
      await turnStarted.promise;

      proxy.setAllowed(false);
      proxy.dropAll();
      await disconnectObserved.promise;
      await bridge1.whenIdle('node-split-1');

      await kernelClient.request({ op: 'node.register', nodeId: 'node-split-1', os: 'linux', arch: 'x64', runtimes: [], status: 'online' });
      const lease2 = await kernelClient.request<{ ok: true; lease: { leaseId: string; leaseEpoch: number } }>({
        op: 'worktree_lease.acquire',
        nodeId: 'node-split-1',
        actorId: 'actor-split-1',
        turnId: 'turn-split-1',
        worktreePath: '/work/wt/split-1',
        branch: 'feat/split',
      });
      assert.equal(lease2.ok, true);
      assert.equal(lease2.lease.leaseEpoch, 2);

      await bridge1.close();
      await bridge1.wssServer.close();
      bridge2 = new GatewayNodeWssBridge({ nodeTokens: { 'node-split-1': secret }, kernelRequest: spyingRpc, heartbeatIntervalMs: 30_000 });
      const addr2 = await bridge2.wssServer.listen();
      assert.equal(bridge2.getTurnLease('turn-split-1'), null);

      proxy.setTargetPort(addr2.port);
      proxy.setAllowed(true);
      const ack2 = await reconnectAck.promise;

      const lastReconcile = reconcilePayloads.at(-1);
      assert.ok(lastReconcile);
      assert.deepEqual(lastReconcile.activeLeases, [{ turnId: 'turn-split-1', leaseEpoch: 1 }]);
      assert.equal('activeTurnIds' in lastReconcile, false);
      assert.deepEqual(ack2.reconciledLeases, [{ turnId: 'turn-split-1', leaseEpoch: 1, action: 'cancel_stale', reason: 'stale_epoch' }]);

      await turnAborted.promise;
      assert.equal(bridge2.getTurnLease('turn-split-1'), null);
      const kernelLeases = await kernelClient.request<{ leases: Array<{ leaseEpoch: number; turnId: string }> }>({
        op: 'worktree_lease.list',
        nodeId: 'node-split-1',
        activeOnly: true,
      });
      assert.equal(kernelLeases.leases.length, 1);
      assert.equal(kernelLeases.leases[0]?.leaseEpoch, 2);
      assert.equal(kernelLeases.leases[0]?.turnId, 'turn-split-1');
    } finally {
      releaseTurn.resolve();
      await client.close();
      await proxy.close();
      await bridge1.close().catch(() => {});
      await bridge1.wssServer.close().catch(() => {});
      await bridge2?.close().catch(() => {});
      await bridge2?.wssServer.close().catch(() => {});
      kernelClient.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('respects Kernel authoritative cancel_stale over local epoch=1 and fails closed in mapKernelReconcileDirectives', async () => {
    const mapped = mapKernelReconcileDirectives(
      {
        ok: true,
        directives: [
          { turnId: 'turn-match', action: 'continue', expectedLeaseEpoch: 2, reportedLeaseEpoch: 2 },
          { turnId: 'turn-stale-continue', action: 'continue', expectedLeaseEpoch: 2, reportedLeaseEpoch: 1 },
          { turnId: 'turn-stale-cancel', action: 'cancel_stale', reason: 'stale_epoch', expectedLeaseEpoch: 2, reportedLeaseEpoch: 1 },
        ],
      },
      new Map([['turn-match', 2], ['turn-stale-continue', 1], ['turn-stale-cancel', 1]]),
    );
    assert.deepEqual(mapped, [
      { turnId: 'turn-match', leaseEpoch: 2, action: 'continue' },
      { turnId: 'turn-stale-continue', leaseEpoch: 1, action: 'cancel_stale', reason: 'stale_epoch' },
      { turnId: 'turn-stale-cancel', leaseEpoch: 1, action: 'cancel_stale', reason: 'stale_epoch' },
    ]);

    let kernelEpoch = 1;
    const secret = 'tok-local-stale';
    const bridge = new GatewayNodeWssBridge({
      nodeTokens: { 'node-local-stale': secret },
      heartbeatIntervalMs: 30_000,
      kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.reconcile_node') {
          const leases = Array.isArray(req.activeLeases) ? (req.activeLeases as Array<{ turnId: string; leaseEpoch: number }>) : [];
          return {
            ok: true,
            directives: leases.map((l) =>
              l.leaseEpoch === kernelEpoch
                ? { turnId: l.turnId, action: 'continue', expectedLeaseEpoch: kernelEpoch, reportedLeaseEpoch: l.leaseEpoch }
                : { turnId: l.turnId, action: 'cancel_stale', reason: 'stale_epoch', expectedLeaseEpoch: kernelEpoch, reportedLeaseEpoch: l.leaseEpoch },
            ),
          } as T;
        }
        return { ok: true } as T;
      },
    });
    const addr = await bridge.wssServer.listen();
    const turnStarted = createDeferred<void>();
    const turnAborted = createDeferred<void>();
    const reconnectAck = createDeferred<ControlHelloAckFrame>();
    let connects = 0;

    const client = new NodeWssClient({
      nodeId: 'node-local-stale',
      url: addr.url,
      authToken: secret,
      heartbeatIntervalMs: 30_000,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      runtimes: [{ agentType: 'claude-code', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onConnected: (ack) => { if (++connects === 2) reconnectAck.resolve(ack); },
      onTurn: async (_turn, signal) => {
        turnStarted.resolve();
        await new Promise<void>((resolve) => {
          if (signal.aborted) { turnAborted.resolve(); resolve(); return; }
          signal.addEventListener('abort', () => { turnAborted.resolve(); resolve(); }, { once: true });
        });
        return { outcome: 'cancelled' };
      },
    });

    try {
      await client.connect();
      assert.equal(bridge.dispatchTurn('node-local-stale', {
        turnId: 'turn-live-stale',
        agentType: 'claude-code',
        actionScope: makeScope('local lease overridden by kernel stale_epoch'),
        leaseEpoch: 1,
      }).ok, true);
      await turnStarted.promise;

      kernelEpoch = 2;
      bridge.wssServer.disconnectNodeConn('node-local-stale', bridge.wssServer.getActiveOwnerConnId('node-local-stale')!, 'network_flap', 1012);
      const ack2 = await reconnectAck.promise;
      assert.deepEqual(ack2.reconciledLeases, [{ turnId: 'turn-live-stale', leaseEpoch: 1, action: 'cancel_stale', reason: 'stale_epoch' }]);
      await turnAborted.promise;
      assert.equal(bridge.getTurnLease('turn-live-stale')?.state, 'cancelled');
    } finally {
      await client.close();
      await bridge.close();
      await bridge.wssServer.close();
    }
  });

  it('evicts stale WSS sockets on reapStaleNodes and out-of-band credential revoke without heartbeat_ack', async () => {
    // Case 1: reapStaleNodes -> node_offline -> reconnect via node.hello
    const h1 = await startKernelBridgeHarness({ prefix: 'leaf-split-case1-', withHttp: true });
    const kp1 = await h1.pairNode('mac-case1', 'Case1');
    const disconnects1: string[] = [];
    let connectCount = 0;
    const c1 = new LeafNodeClient({
      nodeId: 'mac-case1',
      url: h1.wsUrl,
      privateKeyPem: kp1.privateKeyPem,
      os: 'darwin',
      arch: 'arm64',
      placement: 'desktop',
      heartbeatIntervalMs: 60_000,
      reconnectBaseMs: 50,
      reconnectMaxMs: 100,
      runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
      onConnected: () => { connectCount += 1; },
      onDisconnected: (r) => disconnects1.push(r),
    });

    try {
      await c1.connect(5_000);
      const initialNode = h1.kernel.nodeRegistry.getNode('mac-case1')!;
      assert.equal(initialNode.status, 'online');
      assert.ok(initialNode.ownerConnId);

      const reaped = h1.kernel.nodeRegistry.reapStaleNodes(Date.now() + 120_000, 30_000);
      assert.deepEqual(reaped.offlineNodeIds, ['mac-case1']);
      assert.equal(h1.kernel.nodeRegistry.getNode('mac-case1')?.status, 'offline');
      assert.equal(h1.kernel.nodeRegistry.getNode('mac-case1')?.ownerConnId, null);

      assert.equal(await c1.sendHeartbeatNow('online', 500), false);
      await waitFor(() => connectCount >= 2 && h1.kernel.nodeRegistry.getNode('mac-case1')?.status === 'online', 4_000);
      assert.ok(disconnects1.includes('node_offline'));
      const recovered = h1.kernel.nodeRegistry.getNode('mac-case1')!;
      assert.ok(recovered.ownerConnId && recovered.ownerConnId !== initialNode.ownerConnId);
      assert.equal(await c1.sendHeartbeatNow('online', 3_000), true);
    } finally {
      await c1.close();
      await h1.close();
    }

    // Case 2: out-of-band credential revoke -> node_offline -> upgrade auth blocks reconnect
    const h2 = await startKernelBridgeHarness({ prefix: 'leaf-split-case2-', withHttp: true });
    const kp2 = await h2.pairNode('mac-case2', 'Case2');
    const disconnects2: string[] = [];
    const c2 = new LeafNodeClient({
      nodeId: 'mac-case2',
      url: h2.wsUrl,
      privateKeyPem: kp2.privateKeyPem,
      os: 'darwin',
      arch: 'arm64',
      placement: 'desktop',
      heartbeatIntervalMs: 60_000,
      reconnectBaseMs: 10_000,
      runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
      onDisconnected: (r) => disconnects2.push(r),
    });

    try {
      await c2.connect(5_000);
      assert.equal(h2.kernel.nodeRegistry.getNode('mac-case2')?.status, 'online');
      await h2.kClient.request({ op: 'node_credential.revoke', nodeId: 'mac-case2', reason: 'stolen_key' });
      assert.equal(h2.kernel.nodeRegistry.getNode('mac-case2')?.status, 'offline');

      assert.equal(await c2.sendHeartbeatNow('online', 500), false);
      await waitFor(() => disconnects2.includes('node_offline') && !h2.bridge.connectedNodeIds().includes('mac-case2'), 3_000);
      assert.equal(h2.kernel.nodeRegistry.getNode('mac-case2')?.status, 'offline');

      const reconnectClient = new LeafNodeClient({
        nodeId: 'mac-case2',
        url: h2.wsUrl,
        privateKeyPem: kp2.privateKeyPem,
        reconnectBaseMs: 10_000,
        runtimes: [],
        onTurn: async () => ({ outcome: 'ok' }),
      });
      try {
        await assert.rejects(reconnectClient.connect(600));
      } finally {
        await reconnectClient.close();
      }
      assert.equal(h2.kernel.nodeRegistry.getNode('mac-case2')?.status, 'offline');
    } finally {
      await c2.close();
      await h2.close();
    }
  });

  it('evicts ONLY the offending stale_owner_conn without disturbing a newer active connection for the same nodeId', async () => {
    const staleHbWaiting = createDeferred<void>();
    const staleHbGate = createDeferred<void>();
    let interceptedFirstHb = false;

    const h = await startKernelBridgeHarness({
      prefix: 'leaf-split-case3-',
      kernelRequest: (kClient) => async (req) => {
        if (req.op === 'node.heartbeat' && !interceptedFirstHb) {
          interceptedFirstHb = true;
          staleHbWaiting.resolve();
          await staleHbGate.promise;
        }
        return kClient.request(req as never);
      },
    });

    const helloFrame = () => encodeFrame({
      type: 'node.hello',
      protocolVersion: 1,
      nodeId: 'mac-case3',
      os: 'darwin',
      arch: 'arm64',
      runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      activeLeases: [],
      ts: Date.now(),
    });

    try {
      const c1 = createFakeConn();
      h.bridge.wssServer.attachConnection(c1.conn, 'mac-case3');
      c1.receive(helloFrame());
      await waitFor(() => c1.sent.some((m) => m.includes('control.hello_ack')));
      const owner1 = h.kernel.nodeRegistry.getNode('mac-case3')?.ownerConnId;
      assert.ok(owner1);

      const hbCountBefore = c1.sent.filter((m) => m.includes('control.heartbeat_ack')).length;
      c1.receive(encodeFrame({
        type: 'node.heartbeat',
        nodeId: 'mac-case3',
        runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        activeLeases: [],
        ts: Date.now(),
      }));
      await staleHbWaiting.promise;

      await h.kClient.request({
        op: 'node.register',
        nodeId: 'mac-case3',
        os: 'darwin',
        arch: 'arm64',
        ownerConnId: 'remote-worker-conn-2',
        runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      });

      staleHbGate.resolve();
      await waitFor(() => c1.closedEvents.length > 0, 3_000);
      assert.equal(c1.closedEvents[0]?.code, 1012);
      assert.equal(c1.closedEvents[0]?.reason, 'stale_owner_conn');
      assert.equal(c1.sent.filter((m) => m.includes('control.heartbeat_ack')).length, hbCountBefore);

      const kernelNodeAfter = h.kernel.nodeRegistry.getNode('mac-case3')!;
      assert.equal(kernelNodeAfter.status, 'online');
      assert.equal(kernelNodeAfter.ownerConnId, 'remote-worker-conn-2');

      const c2 = createFakeConn();
      h.bridge.wssServer.attachConnection(c2.conn, 'mac-case3');
      c2.receive(helloFrame());
      await waitFor(() => c2.sent.some((m) => m.includes('control.hello_ack')));
      const owner2 = h.bridge.wssServer.getActiveOwnerConnId('mac-case3');
      assert.ok(owner2 && owner2 !== owner1);

      assert.equal(h.bridge.wssServer.disconnectNodeConn('mac-case3', owner1, 'stale_owner_conn', 1012), false);
      assert.equal(c2.conn.isOpen(), true);
      assert.equal(h.bridge.wssServer.getActiveOwnerConnId('mac-case3'), owner2);
    } finally {
      await h.close();
    }
  });
});

async function startWssServer(opts: ConstructorParameters<typeof ControlPlaneWssServer>[0] = {}) {
  const wss = new ControlPlaneWssServer(opts);
  const httpServer = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end('not found');
  });
  httpServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address();
  assert(addr && typeof addr === 'object');
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;
  const close = async () => {
    wss.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };
  return { wss, httpServer, wsUrl, close };
}

describe('Node WebSocket transport liveness', () => {
  it('wake, close and disabling retries destroy stalled handshakes before their deadline', async () => {
    const sockets = new Set<net.Socket>();
    let requests = 0;
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.once('data', () => { requests++; });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `ws://127.0.0.1:${(server.address() as net.AddressInfo).port}/ws/node`;
    const client = new LeafNodeClient({ nodeId: 'wake', url, handshakeTimeoutMs: 30_000 });
    try {
      await assert.rejects(openNode24WebSocket(url, { signal: AbortSignal.abort() }), { name: 'AbortError' });
      const connecting = client.connect(Infinity).catch(() => {});
      await waitFor(() => requests === 1);
      for (let i = 2; i <= 4; i++) {
        const previous = [...sockets][0]!;
        client.notifySystemWake();
        await waitFor(() => requests === i && sockets.size === 1 && previous.destroyed, 1_500);
      }
      await client.close();
      await connecting;
      await waitFor(() => sockets.size === 0, 1_500);
      const last = client.connect(Infinity);
      await waitFor(() => requests === 5);
      const disabled = assert.rejects(last, /reconnect disabled/i);
      client.disableReconnect();
      await waitFor(() => sockets.size === 0, 1_500);
      await withTimeout(disabled, 1_500);
    } finally {
      await client.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('the server accepts real Pong replies and closes a socket that stops answering Ping', async t => {
    const srv = await startWssServer({ authenticate: () => true, heartbeatIntervalMs: 1_000, helloTimeoutMs: 20_000 });
    const close = t.mock.method(Rfc6455ServerConnection.prototype, 'close');
    try {
      const peer = await openNode24WebSocket(srv.wsUrl);
      try {
        // No application frames are sent on this connection.
        let pings = 0;
        peer.onActivity!(() => { pings++; });
        await waitFor(() => pings >= 2);
        assert.ok(peer.isOpen());
        assert.equal(close.mock.callCount(), 0);
        peer.pause!();
        await waitFor(() => close.mock.calls.some(c => c.arguments[1] === 'ping_timeout'));
      } finally { peer.destroy?.(); }
    } finally { await srv.close(); }
  });

  it('the client replaces an open but unresponsive socket before the application heartbeat expires', async () => {
    const srv = await startWssServer({ authenticate: () => true, heartbeatIntervalMs: 30_000 });
    const sockets: net.Socket[] = [];
    srv.httpServer.on('upgrade', (_req, socket) => sockets.push(socket as net.Socket));
    const reasons: string[] = [];
    const client = new LeafNodeClient({
      nodeId: 'ping', url: srv.wsUrl, heartbeatIntervalMs: 1_000,
      onDisconnected: reason => reasons.push(reason),
    });
    try {
      await client.connect(3_000);
      sockets[0]!.pause();
      await waitFor(() => reasons.includes('ws_ping_timeout') && sockets.length === 2 && client.isConnected());
    } finally {
      await client.close();
      for (const socket of sockets) socket.destroy();
      await srv.close();
    }
  });
});

describe('R57: WSS clock_skew_exceeded recovery & notifySystemWake immediate reconnect', () => {
  it('retries on 401 clock_skew_exceeded instead of permanently marking credential_revoked, and recovers once clock syncs', async () => {
    const keypair = generateNodeEd25519Keypair();
    const realNow = () => Date.now();
    // Simulate client clock skewed 10 minutes behind server at wake, then resyncing after clock_skew_exceeded is observed.
    let skewMs = -10 * 60_000;

    const auth = createCombinedNodeAuthenticator({
      resolveCredential: async (nodeId) => {
        if (nodeId !== 'node-skew-1') return null;
        return { nodeId, publicKeyPem: keypair.publicKeyPem, status: 'active' };
      },
      now: realNow,
    });

    const srv = await startWssServer({
      authenticate: (req) => auth.authenticateUpgrade(req),
    });

    const disconnects: string[] = [];
    const client = new LeafNodeClient({
      nodeId: 'node-skew-1',
      url: srv.wsUrl,
      privateKeyPem: keypair.privateKeyPem,
      now: () => realNow() + skewMs,
      reconnectBaseMs: 40,
      reconnectMaxMs: 80,
      onDisconnected: (reason) => {
        disconnects.push(reason);
        if (reason === 'clock_skew_exceeded:http_401') {
          skewMs = 0;
        }
      },
    });

    try {
      const ack = await client.connect(5_000);
      assert.equal(ack.type, 'control.hello_ack');
      assert.equal(client.isConnected(), true);
      assert.ok(
        disconnects.some((r) => r === 'clock_skew_exceeded:http_401'),
        `expected clock_skew_exceeded:http_401 disconnect reason, got: ${JSON.stringify(disconnects)}`,
      );
      assert.ok(
        !disconnects.some((r) => r.includes('credential_revoked')),
        `must not classify clock_skew_exceeded as credential_revoked, got: ${JSON.stringify(disconnects)}`,
      );
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('still classifies genuine revoked credential 401 as permanent credential_revoked without reconnecting', async () => {
    const keypair = generateNodeEd25519Keypair();
    let authCalls = 0;
    const auth = createCombinedNodeAuthenticator({
      resolveCredential: async (nodeId) => {
        if (nodeId !== 'node-revoked-1') return null;
        return { nodeId, publicKeyPem: keypair.publicKeyPem, status: 'revoked' };
      },
    });
    const srv = await startWssServer({
      authenticate: (req) => {
        authCalls += 1;
        return auth.authenticateUpgrade(req);
      },
    });

    const disconnects: string[] = [];
    const client = new LeafNodeClient({
      nodeId: 'node-revoked-1',
      url: srv.wsUrl,
      privateKeyPem: keypair.privateKeyPem,
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
      onDisconnected: (reason) => {
        disconnects.push(reason);
      },
    });

    try {
      await assert.rejects(() => client.connect(3_000), /credential_revoked \(HTTP 401\)/);
      assert.equal(authCalls, 1, 'a rejected handshake must not trigger a second Upgrade');
      const callsAfterReject = authCalls;
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(authCalls, callsAfterReject, 'revoked credential must not auto-reconnect');
      assert.ok(disconnects.includes('credential_revoked:http_401'));
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('a wall-clock jump during reconnect backoff retries immediately with a reset attempt', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    let now = Date.now();
    const attempts: number[] = [];
    const client = new LeafNodeClient({
      nodeId: 'sleeping-node', url: 'ws://127.0.0.1/ws/node', now: () => now,
      reconnectBaseMs: 60_000, reconnectMaxMs: 60_000,
      beforeConnect: async attempt => {
        attempts.push(attempt);
        throw new Error('offline');
      },
      onTurn: async () => ({ outcome: 'ok' }),
    });
    const wake = t.mock.method(client, 'notifySystemWake');
    const pending = client.connect(Infinity).catch(() => {});
    try {
      await Promise.resolve(); // First failed attempt schedules at least 45s of backoff.
      now += 5_000;
      t.mock.timers.tick(5_000);
      assert.deepEqual(attempts, [0]);
      now += 65_000;
      t.mock.timers.tick(5_000);
      assert.deepEqual(attempts, [0, 0]);
      assert.deepEqual(wake.mock.calls[0]?.arguments, ['clock_jump_sleep']);
      await Promise.resolve();
      client.disableReconnect();
      now += 120_000;
      t.mock.timers.tick(120_000);
      assert.equal(wake.mock.callCount(), 1);
      assert.deepEqual(attempts, [0, 0]);
    } finally {
      await client.close();
      await pending;
    }
  });

  it('notifySystemWake cancels long exponential backoff and reconnects immediately, and forces reconnect when already connected', async () => {
    let allowUpgrade = false;
    const srv = await startWssServer({
      authenticate: () => (allowUpgrade ? true : { ok: false, reason: 'service_unavailable', retryable: true }),
    });

    const disconnects: string[] = [];
    let connectedCount = 0;
    const client = new LeafNodeClient({
      nodeId: 'node-wake-1',
      url: srv.wsUrl,
      reconnectBaseMs: 25_000,
      reconnectMaxMs: 60_000,
      heartbeatIntervalMs: 30_000,
      onConnected: () => {
        connectedCount += 1;
      },
      onDisconnected: (reason) => {
        disconnects.push(reason);
      },
    });

    try {
      // Initial attempt fails with 503 and enters 25s reconnect backoff.
      const connectPromise = client.connect(5_000);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(client.isConnected(), false);

      // Server recovers; wake notification must bypass the 25s backoff immediately.
      allowUpgrade = true;
      const t0 = Date.now();
      client.notifySystemWake('system_wake:5000ms');
      const ack = await connectPromise;
      const elapsedMs = Date.now() - t0;
      assert.equal(ack.type, 'control.hello_ack');
      assert.equal(client.isConnected(), true);
      assert.ok(elapsedMs < 3_000, `expected immediate wake reconnect, took ${elapsedMs}ms`);
      assert.equal(connectedCount, 1);

      // While connected, another wake must force an immediate fresh reconnect (without waiting 30s heartbeat timeout).
      const reconnected = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for wake reconnect')), 3_000);
        const poll = setInterval(() => {
          if (connectedCount >= 2 && client.isConnected()) {
            clearInterval(poll);
            clearTimeout(timer);
            resolve();
          }
        }, 20);
      });
      client.notifySystemWake('system_wake:12000ms');
      await reconnected;
      assert.ok(disconnects.includes('system_wake:12000ms'));
    } finally {
      await client.close();
      await srv.close();
    }
  });
});

describe('WSS connectEpoch fencing & terminal turn.complete_ack eviction', () => {
  it('[P1-#1] connectEpoch closes stale opened socket with (1001, stale_connect) without disrupting newer connect or emitting stale onDisconnected', async t => {
    const staleCloseObserved = createDeferred<{ code: number; reason: string }>();
    const attempt1Arrived = createDeferred<void>();
    const releaseAttempt1 = createDeferred<void>();
    const serverConns: TransportConnection[] = [];
    let upgradeCount = 0;

    const rawServer = http.createServer((_req, res) => {
      res.writeHead(426);
      res.end('Upgrade Required');
    });
    rawServer.on('upgrade', (req, socket, head) => {
      upgradeCount += 1;
      const idx = upgradeCount;
      if (idx === 1) {
        attempt1Arrived.resolve();
        void releaseAttempt1.promise.then(() => {
          if (socket.destroyed) return;
          const conn = upgradeHttpToWebSocket(req, socket, head);
          if (!conn) return;
          serverConns.push(conn);
          conn.onClose((code, reason) => {
            staleCloseObserved.resolve({ code, reason });
          });
        });
        return;
      }
      const conn = upgradeHttpToWebSocket(req, socket, head);
      if (!conn) return;
      serverConns.push(conn);
      conn.onMessage((raw) => {
        const f = decodeFrame(raw);
        if (f.type === 'node.hello') {
          conn.send(encodeFrame({
            type: 'control.hello_ack',
            protocolVersion: PROTOCOL_VERSION,
            nodeId: f.nodeId,
            sessionId: `sess-${idx}`,
            heartbeatIntervalMs: 15_000,
            graceDisconnectMs: 30_000,
            reconciledLeases: [],
            ts: Date.now(),
          }));
        }
      });
    });

    await new Promise<void>((r) => rawServer.listen(0, '127.0.0.1', () => r()));
    const port = (rawServer.address() as net.AddressInfo).port;
    const disconnects: string[] = [];
    const client = new LeafNodeClient({
      nodeId: 'node-p1-1a',
      url: `ws://127.0.0.1:${port}/ws/node`,
      reconnectBaseMs: 5_000,
      onTurn: async () => ({ outcome: 'ok' }),
      onDisconnected: (reason) => disconnects.push(reason),
    });

    try {
      // Schedule close after the 101 is accepted but before establishConnection
      // resumes. Closing earlier now cancels the HTTP request itself.
      const request = http.request;
      t.mock.method(http, 'request', (...args: Parameters<typeof http.request>) => {
        const req = request(...args);
        req.once('upgrade', () => queueMicrotask(() => void client.close('restart')));
        return req;
      }, { times: 1 });
      const p1 = assert.rejects(client.connect(5_000), /LeafNodeClient closed/);
      await attempt1Arrived.promise;
      releaseAttempt1.resolve();
      await p1;

      const ack2 = await client.connect(5_000);
      assert.equal(ack2.sessionId, 'sess-2');
      assert.equal(client.isConnected(), true);

      const staleClose = await Promise.race([
        staleCloseObserved.promise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for stale_connect close')), 3_000)),
      ]);
      // WHATWG WebSocket client falls back 1001 -> 1000 in rfc6455.ts while preserving the exact reason
      assert.ok(staleClose.code === 1001 || staleClose.code === 1000, `unexpected close code: ${staleClose.code}`);
      assert.equal(staleClose.reason, 'stale_connect');
      assert.equal(client.isConnected(), true, 'Newer connection must stay alive');
      assert.deepEqual(disconnects, [], 'Stale epoch must never emit onDisconnected');
    } finally {
      await client.close();
      for (const c of serverConns) c.close(1001, 'test_done');
      await new Promise<void>((r) => rawServer.close(() => r()));
    }
  });

  it('[P1-#1] stale 401 response from earlier connectEpoch does not reject newer connectWaiters or emit onDisconnected', async () => {
    const attempt1Arrived = createDeferred<void>();
    const releaseAttempt1 = createDeferred<void>();
    const attempt2Arrived = createDeferred<void>();
    const releaseAttempt2 = createDeferred<void>();
    const serverConns: TransportConnection[] = [];
    let upgradeCount = 0;

    const rawServer = http.createServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    rawServer.on('upgrade', (req, socket, head) => {
      upgradeCount += 1;
      if (upgradeCount === 1) {
        attempt1Arrived.resolve();
        void releaseAttempt1.promise.then(() => {
          if (!socket.destroyed) {
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          }
        });
        return;
      }
      // Attempt #2 upgrade: wait until after stale response #1 has finished before completing
      attempt2Arrived.resolve();
      void releaseAttempt2.promise.then(() => {
        if (socket.destroyed) return;
        const conn = upgradeHttpToWebSocket(req, socket, head);
        if (!conn) return;
        serverConns.push(conn);
        conn.onMessage((raw) => {
          const f = decodeFrame(raw);
          if (f.type === 'node.hello') {
            conn.send(encodeFrame({
              type: 'control.hello_ack',
              protocolVersion: PROTOCOL_VERSION,
              nodeId: f.nodeId,
              sessionId: 'sess-fresh',
              heartbeatIntervalMs: 15_000,
              graceDisconnectMs: 30_000,
              reconciledLeases: [],
              ts: Date.now(),
            }));
          }
        });
      });
    });

    await new Promise<void>((r) => rawServer.listen(0, '127.0.0.1', () => r()));
    const port = (rawServer.address() as net.AddressInfo).port;
    const disconnects: string[] = [];
    const client = new LeafNodeClient({
      nodeId: 'node-p1-1b',
      url: `ws://127.0.0.1:${port}/ws/node`,
      reconnectBaseMs: 5_000,
      onTurn: async () => ({ outcome: 'ok' }),
      onDisconnected: (reason) => disconnects.push(reason),
    });

    try {
      const p1 = client.connect(5_000);
      await attempt1Arrived.promise;

      // Close attempt #1 while its 401 response is still in-flight, and start attempt #2
      await client.close('reauth');
      await assert.rejects(() => p1, /LeafNodeClient closed/);

      const p2 = client.connect(5_000);
      await attempt2Arrived.promise;

      // Release stale attempt #1's 401 response BEFORE attempt #2 connects
      releaseAttempt1.resolve();
      await new Promise((r) => setTimeout(r, 80));

      // Stale response MUST NOT have rejected p2, emitted onDisconnected, or cleared connecting
      assert.deepEqual(disconnects, [], 'Stale 401 response must not emit onDisconnected');

      // Now complete attempt #2
      releaseAttempt2.resolve();
      const ack2 = await p2;
      assert.equal(ack2.sessionId, 'sess-fresh');
      assert.equal(client.isConnected(), true);
      assert.deepEqual(disconnects, []);
    } finally {
      await client.close();
      for (const c of serverConns) c.close(1001, 'test_done');
      await new Promise<void>((r) => rawServer.close(() => r()));
    }
  });

  it('[P1-#2] TurnCompleteAckFrame validates optional accepted/reason and wss-server replies with terminal rejection acks to clear client pendingCompletions', async () => {
    const ts = Date.now();
    // 1. Protocol encode/decode round-trip and validation
    const plainAck: TurnCompleteAckFrame = { type: 'turn.complete_ack', turnId: 't-1', leaseEpoch: 1, ts };
    const rejectAck: TurnCompleteAckFrame = {
      type: 'turn.complete_ack',
      turnId: 't-1',
      leaseEpoch: 1,
      accepted: false,
      reason: 'stale_epoch',
      ts,
    };
    const acceptedAck: TurnCompleteAckFrame = {
      type: 'turn.complete_ack',
      turnId: 't-1',
      leaseEpoch: 1,
      accepted: true,
      ts,
    };
    assert.deepEqual(decodeFrame(encodeFrame(plainAck)), plainAck);
    assert.deepEqual(decodeFrame(encodeFrame(rejectAck)), rejectAck);
    assert.deepEqual(decodeFrame(encodeFrame(acceptedAck)), acceptedAck);

    assert.throws(
      () => validateFrame({ ...plainAck, accepted: 'false' }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );
    assert.throws(
      () => validateFrame({ ...plainAck, reason: '   ' }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );
    assert.throws(
      () => encodeFrame({ ...plainAck, accepted: 'no' as unknown as boolean }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );
    assert.throws(
      () => encodeFrame({ ...plainAck, reason: '' }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );

    // 2. End-to-end wss-server terminal rejection replies for unknown_turn, stale_epoch, node_mismatch, already_terminal
    const server = new ControlPlaneWssServer({
      nodeTokens: { 'node-a': 'tok-a', 'node-b': 'tok-b' },
    });
    const addr = await server.listen();

    const receivedA: TurnCompleteAckFrame[] = [];
    const receivedB: TurnCompleteAckFrame[] = [];
    const clientA = new LeafNodeClient({
      nodeId: 'node-a',
      url: addr.url,
      authToken: 'tok-a',
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
    });
    const clientB = new LeafNodeClient({
      nodeId: 'node-b',
      url: addr.url,
      authToken: 'tok-b',
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
    });
    clientA.onNotify((f: NodeProtocolFrame) => {
      if (f.type === 'turn.complete_ack') receivedA.push(f);
    });
    clientB.onNotify((f: NodeProtocolFrame) => {
      if (f.type === 'turn.complete_ack') receivedB.push(f);
    });

    const waitForAck = async (
      list: TurnCompleteAckFrame[],
      pred: (f: TurnCompleteAckFrame) => boolean,
    ): Promise<TurnCompleteAckFrame> => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const hit = list.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for turn.complete_ack; seen=${JSON.stringify(list)}`);
    };

    try {
      await clientA.connect(5_000);
      await clientB.connect(5_000);

      // (a) unknown_turn
      (clientA as unknown as { conn: TransportConnection }).conn.send(encodeFrame({
        type: 'turn.complete',
        turnId: 'turn-unknown',
        leaseEpoch: 1,
        outcome: 'ok',
        ts: Date.now(),
      }));
      const unknownAck = await waitForAck(receivedA, (f) => f.turnId === 'turn-unknown');
      assert.equal(unknownAck.accepted, false);
      assert.equal(unknownAck.reason, 'unknown_turn');

      // (b) stale_epoch: assign epoch 1, cancel, reassign epoch 2, send complete for epoch 1
      server.leaseMachine.assignTurn('turn-stale', 'node-a', Date.now());
      server.leaseMachine.cancelTurn('turn-stale', 'retry', 1, Date.now(), 'node-a');
      server.leaseMachine.assignTurn('turn-stale', 'node-a', Date.now()); // epoch 2
      (clientA as unknown as { conn: TransportConnection }).conn.send(encodeFrame({
        type: 'turn.complete',
        turnId: 'turn-stale',
        leaseEpoch: 1,
        outcome: 'ok',
        ts: Date.now(),
      }));
      const staleAck = await waitForAck(receivedA, (f) => f.turnId === 'turn-stale' && f.leaseEpoch === 1);
      assert.equal(staleAck.accepted, false);
      assert.equal(staleAck.reason, 'stale_epoch');

      // (c) node_mismatch: turn-stale belongs to node-a, node-b completes it
      (clientB as unknown as { conn: TransportConnection }).conn.send(encodeFrame({
        type: 'turn.complete',
        turnId: 'turn-stale',
        leaseEpoch: 2,
        outcome: 'ok',
        ts: Date.now(),
      }));
      const mismatchAck = await waitForAck(receivedB, (f) => f.turnId === 'turn-stale');
      assert.equal(mismatchAck.accepted, false);
      assert.equal(mismatchAck.reason, 'node_mismatch');

      // (d) already_terminal for same node+epoch returns plain idempotent ack (without re-firing onTurnComplete),
      //     and a connected LeafNodeClient whose turn became stale clears pendingCompletions on terminal rejection!
      server.leaseMachine.completeTurn('turn-stale', 'node-a', 2, 'ok', Date.now());
      (clientA as unknown as { conn: TransportConnection }).conn.send(encodeFrame({
        type: 'turn.complete',
        turnId: 'turn-stale',
        leaseEpoch: 2,
        outcome: 'ok',
        ts: Date.now(),
      }));
      const idempotentAck = await waitForAck(receivedA, (f) => f.turnId === 'turn-stale' && f.leaseEpoch === 2);
      assert.equal(idempotentAck.accepted, undefined);
      assert.equal(idempotentAck.reason, undefined);

      let finishBlockedTurn!: () => void;
      const blockedTurnStarted = createDeferred<void>();
      const serverC = new ControlPlaneWssServer({ nodeTokens: { 'node-c': 'tok-c' } });
      const addrC = await serverC.listen();
      const clientCConnected = new LeafNodeClient({
        nodeId: 'node-c',
        url: addrC.url,
        authToken: 'tok-c',
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        onTurn: async () => {
          blockedTurnStarted.resolve();
          await new Promise<void>((r) => { finishBlockedTurn = r; });
          return { outcome: 'ok' };
        },
      });
      const seenC: TurnCompleteAckFrame[] = [];
      clientCConnected.onNotify((f) => { if (f.type === 'turn.complete_ack') seenC.push(f); });
      try {
        await clientCConnected.connect(5_000);
        const dispatched = serverC.dispatchTurn({
          turnId: 'turn-clear-pending',
          nodeId: 'node-c',
          agentType: 'default',
          actionScope: 'env: linux/x64\nws: cwd=/work branch=main base=head\nwrite: src/**\ngoal: clear pending completion',
        });
        assert.equal(dispatched.ok, true);
        await blockedTurnStarted.promise;

        // Reassign lease on server to epoch 2 without sending turn.cancel to clientCConnected (simulating stale epoch race)
        serverC.leaseMachine.cancelTurn('turn-clear-pending', 'race_reassign', 1, Date.now(), 'node-c');
        serverC.leaseMachine.assignTurn('turn-clear-pending', 'node-c', Date.now()); // epoch 2

        // Now local turn at epoch 1 finishes -> sends turn.complete(epoch 1) -> server replies accepted:false reason:stale_epoch
        finishBlockedTurn();
        const ackC = await waitForAck(seenC, (f) => f.turnId === 'turn-clear-pending');
        assert.equal(ackC.accepted, false);
        assert.equal(ackC.reason, 'stale_epoch');
        assert.equal(clientCConnected.getPendingCompletionCount(), 0, 'Client must evict pendingCompletions on terminal rejection');
      } finally {
        await clientCConnected.close();
        await serverC.close();
      }
    } finally {
      await clientA.close();
      await clientB.close();
      await server.close();
    }
  });
});

describe('WSS leaseEpoch ack fencing & reconnectTimer deduplication', () => {
  for (const extended of [false, true]) {
    const when = extended ? 'at the extended deadline' : 'immediately';
    it(`resume throttled uploads ${when} after a slow PUT outlives the timer`, { timeout: 5_000 }, async t => {
      const root = makeTmpDir('node-slow-put-');
      const ack = createDeferred();
      const slowStarted = createDeferred();
      const release = createDeferred();
      const received: TurnCompleteFrame[] = [];
      const server = new ControlPlaneWssServer({ onTurnComplete: frame => { received.push(frame); } });
      const { url } = await server.listen();
      const nodeId = 'peer', turnId = 'slow-put';
      const first = 'a'.repeat(64), second = 'b'.repeat(64), slow = 'c'.repeat(64), output = 'd'.repeat(64);
      const artifacts = extended ? [first, second, slow] : [first, slow];
      const puts: string[] = [];
      const client = new LeafNodeClient({
        nodeId, url, runtimes: [{ agentType: 'default', health: 'healthy', maxConcurrency: 1, availableConcurrency: 1 }],
        onTurn: async () => ({ outcome: 'ok', artifactDigests: artifacts, outputSha256: output }),
      });
      t.after(async () => {
        // Socket teardown may clear its timers during the next test.
        t.mock.timers.reset();
        release.resolve();
        await client.close();
        await server.close();
        fs.rmSync(root, { recursive: true, force: true });
      });
      client.enableCompletionRecovery(root, async sha => {
        const initial = !puts.includes(sha);
        puts.push(sha);
        if (initial && sha === first) throw new CasHttpError('PUT', sha, 503, '', 1_000);
        if (initial && sha === second) throw new CasHttpError('PUT', sha, 429, '', 2_000);
        if (sha === slow) {
          slowStarted.resolve();
          await release.promise;
        }
        return true;
      }, { probeMissing: async digests => digests });
      client.onNotify(frame => { if (frame.type === 'turn.complete_ack') ack.resolve(); });
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
      const flush = () => new Promise<void>(resolve => setImmediate(resolve));
      await client.connect();
      assert.ok(server.dispatchTurn({ nodeId, turnId, agentType: 'default', actionScope: makeScope('slow put') }).ok);
      await slowStarted.promise;
      await flush();
      t.mock.timers.tick(1_001);
      await flush();
      assert.deepEqual(puts, artifacts, 'the active batch still holds the upload lock');
      release.resolve();
      await flush();
      if (extended) {
        t.mock.timers.tick(998);
        await flush();
        assert.deepEqual(puts, artifacts, 'honor the longer Retry-After from a concurrent response');
        t.mock.timers.tick(1);
        await flush();
      }
      assert.deepEqual(puts, [...artifacts, ...artifacts.slice(0, -1), output]);
      await ack.promise;
      assert.deepEqual(received.map(frame => frame.outcome), ['ok']);
      assert.equal(client.getPendingCompletionCount(), 0);
    });
  }

  it('repeated PUT throttling and a restart preserve the checkpoint and resume at the blocked digest', { timeout: 10_000 }, async t => {
    const root = makeTmpDir('node-throttle-');
    const disconnected = createDeferred();
    const received = createDeferred<TurnCompleteFrame>();
    const ack = createDeferred();
    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 600_000, idleTimeoutMs: 1_200_000,
      onNodeDisconnected: () => disconnected.resolve(),
      onTurnComplete: frame => received.resolve(frame),
    });
    const { url } = await server.listen();
    const nodeId = 'peer', turnId = 'pages';
    const [first, second, output] = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)] as const;
    const usage = { inputTokens: 180, outputTokens: 21 };
    const puts: string[] = [];
    const limited = createDeferred();
    const otherStarted = createDeferred();
    const otherCancelled = createDeferred();
    let throttles = 6;
    let overloaded = true;
    let runs = 0;
    const createClient = () => {
      const client = new LeafNodeClient({
        nodeId, url, runtimes: [{ agentType: 'default', health: 'healthy', maxConcurrency: 2, availableConcurrency: 2 }],
        onTurn: async turn => {
          if (turn.turnId === 'other') {
            otherStarted.resolve();
            return { outcome: 'ok', outputSha256: 'd'.repeat(64) };
          }
          runs++;
          return { outcome: 'ok', artifactDigests: [first, second], outputSha256: output, telemetry: { usage } };
        },
      });
      client.enableCompletionRecovery(root, async sha => {
        puts.push(sha);
        if (sha === second && throttles > 0) {
          throttles--;
          limited.resolve();
          throw new CasHttpError('PUT', sha, 429, '', 42_000);
        }
        if (sha === output && overloaded) {
          overloaded = false;
          throw new CasHttpError('PUT', sha, 503, '', 1_000);
        }
        return true;
      });
      client.onNotify(frame => {
        if (frame.type === 'turn.complete_ack' && frame.turnId === turnId) ack.resolve();
        if (frame.type === 'turn.cancel' && frame.turnId === 'other') otherCancelled.resolve();
      });
      return client;
    };
    let client = createClient();
    t.after(async () => {
      await client.close();
      await server.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    await client.connect();
    assert.ok(server.dispatchTurn({ nodeId, turnId, agentType: 'default', actionScope: makeScope('pages') }).ok);
    await limited.promise;
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    // A second completion observes the same node limit. Terminal cancellation
    // removes it before the timer fires without disturbing the first turn.
    assert.ok(server.dispatchTurn({ nodeId, turnId: 'other', agentType: 'default', actionScope: makeScope('other') }).ok);
    await otherStarted.promise;
    await flush();
    assert.equal(client.getPendingCompletionCount(), 2);
    assert.deepEqual(puts, [first, second]);
    assert.ok(server.cancelTurn('other', 'already_cancelled').cancelled);
    await otherCancelled.promise;
    for (let attempt = 1; attempt <= 6; attempt++) {
      t.mock.timers.tick(41_999);
      await flush();
      assert.equal(puts.length, 1 + attempt);
      assert.deepEqual(client.getActiveLeaseTokens(), [{ turnId, leaseEpoch: 1, state: 'completing' }]);
      if (attempt === 6) {
        await client.close();
        await disconnected.promise;
        client = createClient();
        assert.equal(client.getPendingCompletionCount(), 1);
        await client.connect();
        await flush();
        assert.equal(puts.length, 7, 'the last millisecond of Retry-After survives restart');
      }
      t.mock.timers.tick(1);
      await flush();
    }
    assert.deepEqual(puts, [first, ...Array(7).fill(second), output]);
    t.mock.timers.tick(1_000);
    const frame = await received.promise;
    await ack.promise;
    assert.equal(frame.outcome, 'ok');
    assert.equal(frame.outputSha256, output);
    assert.deepEqual(frame.telemetry?.usage, usage);
    assert.equal(runs, 1);
    assert.equal(client.getPendingCompletionCount(), 0);
    const pending = fs.readdirSync(path.join(root, 'pending-turns'), { recursive: true });
    assert.ok(!pending.some(name => String(name).endsWith('.json')));
  });

  it('[B2] stale turn.complete_ack(accepted=false, leaseEpoch=1) does not evict newer leaseEpoch=2 pendingCompletion, while matching/older epochs are evicted', async () => {
    const serverConns: TransportConnection[] = [];
    const receivedCompletes: Array<{ connIdx: number; frame: TurnCompleteFrame }> = [];
    let connCounter = 0;

    let currentConn: TransportConnection | null = null;
    const getConn = (): TransportConnection => {
      assert.ok(currentConn, 'Expected active server WebSocket connection');
      return currentConn;
    };
    const epoch1CompleteSeen = createDeferred<void>();
    const epoch2CompleteSeen = createDeferred<void>();
    const epoch2ReconnectFlushSeen = createDeferred<TurnCompleteFrame>();
    const matchCompleteSeen = createDeferred<void>();
    const olderCompleteSeen = createDeferred<void>();
    const reconnectConnected = createDeferred<void>();

    const rawServer = http.createServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    rawServer.on('upgrade', (req, socket, head) => {
      const conn = upgradeHttpToWebSocket(req, socket, head);
      if (!conn) return;
      const idx = ++connCounter;
      serverConns.push(conn);
      currentConn = conn;
      conn.onMessage((raw) => {
        const frame = decodeFrame(raw);
        if (frame.type === 'node.hello') {
          conn.send(
            encodeFrame({
              type: 'control.hello_ack',
              protocolVersion: PROTOCOL_VERSION,
              nodeId: frame.nodeId,
              sessionId: `sess-b2-${idx}`,
              heartbeatIntervalMs: 15_000,
              graceDisconnectMs: 30_000,
              reconciledLeases: [],
              ts: Date.now(),
            }),
          );
          if (idx === 2) reconnectConnected.resolve();
        } else if (frame.type === 'turn.complete') {
          receivedCompletes.push({ connIdx: idx, frame });
          if (frame.turnId === 'turn-b2-race' && frame.leaseEpoch === 1 && idx === 1) {
            epoch1CompleteSeen.resolve();
          } else if (frame.turnId === 'turn-b2-race' && frame.leaseEpoch === 2 && idx === 1) {
            epoch2CompleteSeen.resolve();
          } else if (frame.turnId === 'turn-b2-race' && frame.leaseEpoch === 2 && idx >= 2) {
            epoch2ReconnectFlushSeen.resolve(frame);
          } else if (frame.turnId === 'turn-b2-match' && frame.leaseEpoch === 1) {
            matchCompleteSeen.resolve();
          } else if (frame.turnId === 'turn-b2-older' && frame.leaseEpoch === 1) {
            olderCompleteSeen.resolve();
          }
        }
      });
    });

    await new Promise<void>((r) => rawServer.listen(0, '127.0.0.1', () => r()));
    const port = (rawServer.address() as net.AddressInfo).port;

    const seenAcks: TurnCompleteAckFrame[] = [];
    const client = new LeafNodeClient({
      nodeId: 'node-b2',
      url: `ws://127.0.0.1:${port}/ws/node`,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
    });
    client.onNotify((f: NodeProtocolFrame) => {
      if (f.type === 'turn.complete_ack') seenAcks.push(f);
    });

    const waitForAckCount = async (target: number) => {
      const deadline = Date.now() + 3_000;
      while (seenAcks.length < target && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(seenAcks.length >= target, `Expected >= ${target} acks, got ${seenAcks.length}`);
    };

    try {
      await client.connect(5_000);
      assert.ok(getConn());

      // 1. Run turn-b2-race at epoch 1 -> client sends turn.complete(epoch=1), server holds ack
      getConn().send(
        encodeFrame({
          type: 'turn.assign',
          turnId: 'turn-b2-race',
          leaseEpoch: 1,
          agentType: 'default',
          actionScope: 'env: linux/x64\nws: cwd=/work branch=main base=head\nwrite: src/**\ngoal: epoch 1',
          ts: Date.now(),
        }),
      );
      await epoch1CompleteSeen.promise;

      // 2. Reassign turn-b2-race at epoch 2 -> client replaces pendingCompletion with epoch=2 and sends turn.complete(epoch=2)
      getConn().send(
        encodeFrame({
          type: 'turn.assign',
          turnId: 'turn-b2-race',
          leaseEpoch: 2,
          agentType: 'default',
          actionScope: 'env: linux/x64\nws: cwd=/work branch=main base=head\nwrite: src/**\ngoal: epoch 2',
          ts: Date.now(),
        }),
      );
      await epoch2CompleteSeen.promise;
      assert.equal(client.getPendingCompletionCount(), 1);
      assert.deepEqual(client.getActiveLeaseTokens(), [
        { turnId: 'turn-b2-race', leaseEpoch: 2, state: 'completing' },
      ]);

      // 3. Delayed stale_epoch rejection ack for epoch=1 arrives!
      getConn().send(
        encodeFrame({
          type: 'turn.complete_ack',
          turnId: 'turn-b2-race',
          leaseEpoch: 1,
          accepted: false,
          reason: 'stale_epoch',
          ts: Date.now(),
        }),
      );
      await waitForAckCount(1);

      // Also send a stale accepted=true ack for epoch=1
      getConn().send(
        encodeFrame({
          type: 'turn.complete_ack',
          turnId: 'turn-b2-race',
          leaseEpoch: 1,
          accepted: true,
          ts: Date.now(),
        }),
      );
      await waitForAckCount(2);

      // Epoch 2 MUST NOT be evicted by either stale epoch 1 ack!
      assert.equal(client.getPendingCompletionCount(), 1, 'Stale leaseEpoch=1 ack must NEVER evict leaseEpoch=2');
      assert.deepEqual(client.getActiveLeaseTokens(), [
        { turnId: 'turn-b2-race', leaseEpoch: 2, state: 'completing' },
      ]);

      // 4. Drop transport and let client reconnect -> epoch=2 completion MUST flush on reconnect!
      getConn().close(1001, 'transient_drop');
      await reconnectConnected.promise;
      const flushed = await Promise.race([
        epoch2ReconnectFlushSeen.promise,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error('Timed out waiting for leaseEpoch=2 completion flush on reconnect')), 3_000),
        ),
      ]);
      assert.equal(flushed.turnId, 'turn-b2-race');
      assert.equal(flushed.leaseEpoch, 2);

      // Ack epoch 2 -> now evicted
      getConn().send(
        encodeFrame({
          type: 'turn.complete_ack',
          turnId: 'turn-b2-race',
          leaseEpoch: 2,
          accepted: true,
          ts: Date.now(),
        }),
      );
      await waitForAckCount(3);
      assert.equal(client.getPendingCompletionCount(), 0);

      // 5. Verify matching epoch=1 terminal rejection IS evicted
      getConn().send(
        encodeFrame({
          type: 'turn.assign',
          turnId: 'turn-b2-match',
          leaseEpoch: 1,
          agentType: 'default',
          actionScope: 'env: linux/x64\nws: cwd=/work branch=main base=head\nwrite: src/**\ngoal: match epoch 1',
          ts: Date.now(),
        }),
      );
      await matchCompleteSeen.promise;
      assert.equal(client.getPendingCompletionCount(), 1);
      getConn().send(
        encodeFrame({
          type: 'turn.complete_ack',
          turnId: 'turn-b2-match',
          leaseEpoch: 1,
          accepted: false,
          reason: 'stale_epoch',
          ts: Date.now(),
        }),
      );
      await waitForAckCount(4);
      assert.equal(client.getPendingCompletionCount(), 0, 'Matching leaseEpoch=1 terminal rejection must evict');

      // 6. Verify older pending epoch=1 IS evicted by higher epoch=2 terminal rejection
      getConn().send(
        encodeFrame({
          type: 'turn.assign',
          turnId: 'turn-b2-older',
          leaseEpoch: 1,
          agentType: 'default',
          actionScope: 'env: linux/x64\nws: cwd=/work branch=main base=head\nwrite: src/**\ngoal: older epoch 1',
          ts: Date.now(),
        }),
      );
      await olderCompleteSeen.promise;
      assert.equal(client.getPendingCompletionCount(), 1);
      getConn().send(
        encodeFrame({
          type: 'turn.complete_ack',
          turnId: 'turn-b2-older',
          leaseEpoch: 2,
          accepted: false,
          reason: 'stale_epoch',
          ts: Date.now(),
        }),
      );
      await waitForAckCount(5);
      assert.equal(client.getPendingCompletionCount(), 0, 'Older pending epoch <= frame.leaseEpoch must be evicted');
      assert.ok(receivedCompletes.some((c) => c.connIdx >= 2 && c.frame.turnId === 'turn-b2-race' && c.frame.leaseEpoch === 2));
    } finally {
      await client.close();
      for (const c of serverConns) c.close(1001, 'test_done');
      await new Promise<void>((r) => rawServer.close(() => r()));
    }
  });

  it('[NB3] explicit connect() clears an armed reconnectTimer and avoids duplicate reconnect attempts', async () => {
    const token = 'tok-nb3-secret';
    const server = new ControlPlaneWssServer({
      nodeTokens: { 'node-nb3': token },
    });
    const addr = await server.listen();

    let disconnectCount = 0;
    const disconnected = createDeferred<void>();
    const client = new LeafNodeClient({
      nodeId: 'node-nb3',
      url: addr.url,
      authToken: token,
      reconnectBaseMs: 60_000,
      reconnectMaxMs: 60_000,
      runtimes: [],
      onTurn: async () => ({ outcome: 'ok' }),
      onDisconnected: () => {
        disconnectCount += 1;
        if (disconnectCount === 1) disconnected.resolve();
      },
    });

    try {
      const ack1 = await client.connect(5_000);
      assert.equal(client.isConnected(), true);

      // Force disconnect -> client arms a ~60s reconnectTimer
      server.disconnectNode('node-nb3', 'simulate_drop');
      await disconnected.promise;

      const internal = client as unknown as { reconnectTimer: ReturnType<typeof setTimeout> | null };
      assert.notEqual(internal.reconnectTimer, null, 'reconnectTimer must be armed after unexpected disconnect');

      // Explicit connect() MUST clear the armed reconnectTimer immediately and reconnect promptly
      const t0 = Date.now();
      const connectPromise = client.connect(5_000);
      assert.equal(internal.reconnectTimer, null, 'explicit connect() must synchronously clear armed reconnectTimer');

      const ack2 = await connectPromise;
      assert.notEqual(ack2.sessionId, ack1.sessionId);
      assert.equal(client.isConnected(), true);
      assert.equal(internal.reconnectTimer, null);
      assert.ok(Date.now() - t0 < 3_000, 'explicit connect() must not wait for the 60s reconnect backoff');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('[R73-#1] evictPendingCompletion preserves checkpointed pendingCompletions on non-terminal cancel/reject even when leaseEpoch matches', async () => {
    const tmpDir = makeTmpDir('leaf-r73-evict-guard-');
    const serverConns: TransportConnection[] = [];
    const receivedCompletes: TurnCompleteFrame[] = [];
    let connIdx = 0;

    const rawServer = http.createServer();
    rawServer.on('upgrade', (req, socket, head) => {
      const ws = upgradeHttpToWebSocket(req, socket, head);
      if (!ws) return;
      serverConns.push(ws);
      const myConn = ++connIdx;
      ws.onMessage((raw) => {
        const frame = decodeFrame(raw);
        if (frame.type === 'node.hello') {
          const reconciledLeases =
            myConn === 2
              ? frame.activeLeases.map((tok) => ({
                  turnId: tok.turnId,
                  leaseEpoch: tok.leaseEpoch,
                  action: 'cancel_stale' as const,
                  reason: 'transient_gateway_restart',
                }))
              : frame.activeLeases.map((tok) => ({
                  turnId: tok.turnId,
                  leaseEpoch: tok.leaseEpoch,
                  action: 'continue' as const,
                }));
          ws.send(encodeFrame({
            type: 'control.hello_ack',
            protocolVersion: PROTOCOL_VERSION,
            nodeId: frame.nodeId,
            sessionId: `sess-r73-${myConn}`,
            heartbeatIntervalMs: 5_000,
            graceDisconnectMs: 30_000,
            reconciledLeases,
            ts: Date.now(),
          }));
          if (myConn === 1) {
            ws.send(encodeFrame({
              type: 'turn.assign',
              turnId: 'turn-r73-pending',
              leaseEpoch: 1,
              agentType: 'default',
              actionScope: makeScope('r73 pending guard'),
              ts: Date.now(),
            }));
          }
        } else if (frame.type === 'turn.complete') {
          receivedCompletes.push(frame);
          if (receivedCompletes.length === 1) {
            // First delivery gets a non-terminal rejection with matching leaseEpoch=1: must NOT evict!
            ws.send(JSON.stringify({
              type: 'turn.complete_ack',
              turnId: frame.turnId,
              leaseEpoch: 1,
              accepted: false,
              reason: 'transient_overload',
              ts: Date.now(),
            }));
            // Close to force reconnect (conn 2 sends non-terminal cancel_stale with leaseEpoch=1)
            setTimeout(() => ws.close(1001, 'drop_after_transient_nack'), 20);
          } else {
            // Redelivery after reconnect succeeds -> evicts cleanly
            ws.send(JSON.stringify({
              type: 'turn.complete_ack',
              turnId: frame.turnId,
              leaseEpoch: 1,
              accepted: true,
              ts: Date.now(),
            }));
          }
        }
      });
    });

    await new Promise<void>((res) => rawServer.listen(0, '127.0.0.1', () => res()));
    const port = (rawServer.address() as net.AddressInfo).port;
    const secondConnected = createDeferred<void>();
    let connects = 0;

    const client = new LeafNodeClient({
      nodeId: 'node-r73-guard',
      url: `ws://127.0.0.1:${port}/ws/node`,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onConnected: () => {
        connects += 1;
        if (connects === 2) secondConnected.resolve();
      },
      onTurn: async () => ({ outcome: 'ok' }),
    });
    client.enableCompletionRecovery(tmpDir);

    try {
      await client.connect(5_000);
      await withTimeout(secondConnected.promise, 5_000, 'second connect');
      // Wait for redelivery and final accepted ack
      await withTimeout(
        (async () => {
          while (receivedCompletes.length < 2 || client.getPendingCompletionCount() > 0) {
            await sleep(15);
          }
        })(),
        5_000,
        'redelivered completion ack',
      );
      assert.equal(receivedCompletes.length, 2, 'non-terminal rejection and non-terminal cancel_stale must NOT evict pendingCompletion');
      assert.equal(client.getPendingCompletionCount(), 0);
    } finally {
      await client.close();
      for (const c of serverConns) c.close(1001, 'test_done');
      await new Promise<void>((r) => rawServer.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('destroys half-open TCP sockets immediately on heartbeat_timeout reconnect without leaking FDs', async () => {
    const server = new ControlPlaneWssServer({ heartbeatIntervalMs: 50 });
    const addr = await server.listen();

    type ProxyPair = {
      clientSock: net.Socket;
      upstream: net.Socket;
      closed: boolean;
      stalled: boolean;
    };
    const pairs: ProxyPair[] = [];
    const proxy = net.createServer((clientSock) => {
      const upstream = net.connect(addr.port, '127.0.0.1');
      const pair: ProxyPair = { clientSock, upstream, closed: false, stalled: false };
      pairs.push(pair);

      clientSock.on('error', () => {});
      upstream.on('error', () => {
        if (!pair.stalled) clientSock.destroy();
      });
      clientSock.on('close', () => {
        pair.closed = true;
        upstream.destroy();
      });
      upstream.on('close', () => {
        if (!pair.stalled) clientSock.destroy();
      });
      clientSock.pipe(upstream);
      upstream.pipe(clientSock);
    });
    await new Promise<void>((res) => proxy.listen(0, '127.0.0.1', () => res()));
    const proxyPort = (proxy.address() as net.AddressInfo).port;
    const proxyUrl = `ws://127.0.0.1:${proxyPort}/ws/node`;

    const stallPair = (pair: ProxyPair) => {
      pair.stalled = true;
      pair.clientSock.unpipe(pair.upstream);
      pair.upstream.unpipe(pair.clientSock);
      // Keep clientSock open and draining bytes without forwarding or replying with a WS close frame.
      pair.clientSock.resume();
    };

    const disconnectReasons: string[] = [];
    let connectCount = 0;
    const client = new LeafNodeClient({
      nodeId: 'node-half-open-fd-leak',
      url: proxyUrl,
      heartbeatIntervalMs: 50,
      watchdogIntervalMs: 20,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onConnected: () => { connectCount += 1; },
      onDisconnected: (reason) => { disconnectReasons.push(reason); },
      onTurn: async () => ({ outcome: 'ok' }),
    });

    try {
      await client.connect(5_000);
      assert.equal(connectCount, 1);

      const rounds = 6;
      const stalledPairs: ProxyPair[] = [];
      for (let i = 0; i < rounds; i += 1) {
        const currentPair = pairs[pairs.length - 1]!;
        assert.equal(currentPair.closed, false);
        stallPair(currentPair);
        stalledPairs.push(currentPair);

        const targetConnects = i + 2;
        await waitFor(() => connectCount >= targetConnects, 4_000, 15);
        await waitFor(() => currentPair.closed, 1_500, 10);
      }

      assert.equal(
        disconnectReasons.filter((r) => r === 'heartbeat_timeout').length >= rounds,
        true,
        `expected at least ${rounds} heartbeat_timeout disconnects, got: ${JSON.stringify(disconnectReasons)}`,
      );
      assert.equal(
        stalledPairs.every((p) => p.closed),
        true,
        'every stalled half-open TCP socket must be destroyed on heartbeat_timeout reconnect',
      );
      assert.equal(client.isConnected(), true, 'latest reconnected socket must remain healthy');

      // Also verify graceful client.close() destroys a stalled half-open peer socket (no indefinite hang)
      const finalPair = pairs[pairs.length - 1]!;
      stallPair(finalPair);
      await client.close('shutdown_stalled');
      await waitFor(() => finalPair.closed, 1_500, 10);
      assert.equal(finalPair.closed, true, 'graceful close() must destroy stalled half-open TCP socket');
    } finally {
      await client.close();
      for (const p of pairs) {
        p.clientSock.destroy();
        p.upstream.destroy();
      }
      await new Promise<void>((res) => proxy.close(() => res()));
      await server.close();
    }
  });

  it('completion delivery probes missing digests, skips existing blobs, uploads artifacts concurrently (<=6), and uploads outputSha256 last', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4867-wss-return-'));
    let completedFrame: TurnCompleteFrame | undefined;
    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 30_000,
      onTurnComplete: (frame) => {
        completedFrame = frame;
      },
    });
    const addr = await server.listen();

    const artifactShas = Array.from({ length: 16 }, (_, i) =>
      crypto.createHash('sha256').update(`i4867-art-${i}`).digest('hex'),
    );
    const outputSha = crypto.createHash('sha256').update('i4867-output-manifest').digest('hex');
    const alreadyOnGateway = new Set(artifactShas.slice(0, 6));

    const probedCalls: string[][] = [];
    const uploadedOrder: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let inFlightWhenOutputStarted = -1;
    let artifactsDoneWhenOutputStarted = -1;
    let artifactsCompleted = 0;

    const client = new LeafNodeClient({
      nodeId: 'node-i4867-return',
      url: addr.url,
      heartbeatIntervalMs: 30_000,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => ({
        outcome: 'ok',
        outputSha256: outputSha,
        artifactDigests: artifactShas,
      }),
    });

    client.enableCompletionRecovery(
      tmpDir,
      async (sha) => {
        if (sha === outputSha) {
          inFlightWhenOutputStarted = inFlight;
          artifactsDoneWhenOutputStarted = artifactsCompleted;
        }
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 15));
          uploadedOrder.push(sha);
          if (sha !== outputSha) artifactsCompleted += 1;
          return true;
        } finally {
          inFlight -= 1;
        }
      },
      {
        concurrency: 6,
        probeMissing: async (digests) => {
          probedCalls.push([...digests]);
          return digests.filter((d) => !alreadyOnGateway.has(d));
        },
      },
    );

    try {
      await client.connect(5_000);
      const dispatched = server.dispatchTurn({
        nodeId: 'node-i4867-return',
        turnId: 'turn-i4867-concurrent-return',
        agentType: 'default',
        actionScope: makeScope('concurrent return upload'),
      });
      assert.equal(dispatched.ok, true);

      await waitFor(() => completedFrame !== undefined && client.getPendingCompletionCount() === 0, 5_000, 10);
      assert.equal(completedFrame?.outputSha256, outputSha);
      assert.equal(probedCalls.length, 1, 'should probe missing digests upfront once');
      assert.equal(probedCalls[0]!.length, 17, 'probe should include all 16 artifacts + outputSha256');
      assert.equal(uploadedOrder.length, 11, 'must skip 6 existing artifacts and upload only 10 missing artifacts + outputSha256');
      for (const existing of alreadyOnGateway) {
        assert.equal(uploadedOrder.includes(existing), false, `existing digest ${existing} must not be re-uploaded`);
      }
      assert.ok(maxInFlight >= 2 && maxInFlight <= 6, `expected bounded concurrent uploads in [2,6], got ${maxInFlight}`);
      assert.equal(uploadedOrder.at(-1), outputSha, 'outputSha256 must finish last');
      assert.equal(inFlightWhenOutputStarted, 0, 'outputSha256 must not start while artifact uploads are still in flight');
      assert.equal(artifactsDoneWhenOutputStarted, 10, 'all 10 missing artifacts must complete before outputSha256 uploads');
    } finally {
      await client.close();
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists and restores durable async checkpoints beyond MAX_PATH before turn.complete and removes them on ack', async (t) => {
    const parent = makeTmpDir('leaf-node-async-ckpt-');
    const tmpDir = path.join(parent, 'nested-'.repeat(15), 'data-'.repeat(22), 'cas-blobs');
    const pendingRoot = path.toNamespacedPath(path.join(tmpDir, 'pending-turns'));
    const restored = createDeferred<number>();
    const receivedFrames: TurnCompleteFrame[] = [];
    let checkpointOnDiskWhenCompleteSent = false;
    const ackReceived = createDeferred<void>();

    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 30_000,
      idleTimeoutMs: 60_000,
      onTurnComplete: (frame) => {
        const files = fs.existsSync(pendingRoot)
          ? (fs.readdirSync(pendingRoot, { recursive: true }) as string[]).filter((f) => f.endsWith('.json'))
          : [];
        checkpointOnDiskWhenCompleteSent = files.length === 1 && path.join(pendingRoot, files[0]!).length > 260;
        const recovery = new LeafNodeClient({ nodeId: 'node-async-ckpt', url: addr.url });
        recovery.enableCompletionRecovery(tmpDir);
        restored.resolve(recovery.getPendingCompletionCount());
        void recovery.close();
        receivedFrames.push(frame);
      },
    });
    const addr = await server.listen();

    const outputSha = 'e'.repeat(64);
    let uploadAttempts = 0;
    const writeFileSyncSpy = t.mock.method(fs, 'writeFileSync');
    const renameSyncSpy = t.mock.method(fs, 'renameSync');
    const openAsyncSpy = t.mock.method(fs.promises, 'open');

    const client = new LeafNodeClient({
      nodeId: 'node-async-ckpt',
      url: addr.url,
      heartbeatIntervalMs: 30_000,
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async (turn) => {
        if (turn.turnId === 'turn-async-ok') {
          return { outcome: 'ok', outputSha256: outputSha };
        }
        return { outcome: 'ok' };
      },
    });
    client.enableCompletionRecovery(tmpDir, async () => {
      uploadAttempts += 1;
      return true;
    });
    client.onNotify((frame) => {
      if (frame.type === 'turn.complete_ack' && frame.turnId === 'turn-async-ok') {
        ackReceived.resolve();
      }
    });

    try {
      await client.connect(5_000);
      assert.equal(
        server.dispatchTurn({
          nodeId: 'node-async-ckpt',
          turnId: 'turn-async-ok',
          agentType: 'default',
          actionScope: makeScope('async checkpoint durability'),
        }).ok,
        true,
      );

      await ackReceived.promise;
      assert.equal(receivedFrames.length, 1);
      assert.equal(receivedFrames[0]!.outcome, 'ok');
      assert.equal(uploadAttempts, 1);
      assert.equal(
        checkpointOnDiskWhenCompleteSent,
        true,
        'durable async checkpoint must exist on disk before turn.complete is sent over WebSocket',
      );
      assert.equal(writeFileSyncSpy.mock.callCount(), 0, 'checkpoint must not call blocking fs.writeFileSync');
      assert.equal(renameSyncSpy.mock.callCount(), 0, 'checkpoint must not call blocking fs.renameSync');
      assert.equal(await restored.promise, 1, 'a new client must recover the on-disk completion before ack');
      const temp = String(openAsyncSpy.mock.calls[0]?.arguments[0]);
      assert.match(path.basename(temp), /^\.tmp-[a-f0-9]{16}$/);
      assert.ok(temp.length > 260);
      if (process.platform === 'win32') assert.equal(temp, path.toNamespacedPath(temp));
      assert.equal(client.getPendingCompletionCount(), 0);

      const pendingAfterAck = (fs.readdirSync(pendingRoot, { recursive: true }) as string[])
        .filter((f) => f.endsWith('.json'));
      assert.equal(pendingAfterAck.length, 0, 'acknowledged completion checkpoint must be removed');
    } finally {
      await client.close();
      await server.close();
      fs.rmSync(path.toNamespacedPath(parent), { recursive: true, force: true });
    }
  });
});
