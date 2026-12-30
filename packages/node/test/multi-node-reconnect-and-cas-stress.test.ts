import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GatewayServer } from '../../gateway/src/index.ts';
import { resolveIpcEndpoint } from '../../platform/src/ipc-endpoint.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  type KernelDb,
  type NodeListResponse,
  type NodePairCreateResponse,
  type NodePairExchangeResponse,
  type WorktreeLeaseListResponse,
} from '../../kernel/src/index.ts';
import {
  BlobIntegrityError,
  CasHttpBlobSyncAdapter,
  CasHttpError,
  ControlPlaneWssServer,
  DesktopBuildGuardrailError,
  GatewayNodeTurnDispatcher,
  GatewayNodeWssBridge,
  LeafNodeClient,
  type RunnableActorCandidate,
  LocalCasBlobStore,
  PROTOCOL_VERSION,
  TURN_BUSY_FEATURE,
  assertSafeTarArchiveSync,
  computeSha256,
  decodeFrame,
  deliverableInputBlobRefs,
  encodeFrame,
  generateNodeEd25519Keypair,
  signLeafSigRequest,
  type ControlHelloAckFrame,
  type LeaseReconcileDirective,
  type NodeEd25519Keypair,
  type NodeTokenInput,
  type RemoteBlobSyncAdapter,
  type RemoteDeliverableArtifact,
  type RemoteSyncOptions,
  type TransportConnection,
  type TurnAssignFrame,
  type TurnCompleteFrame,
} from '../src/index.ts';
import { openNode24WebSocket } from '../src/rfc6455.ts';
import { createDeferred, sleep, waitFor, withTimeout as withTimeoutPromise } from './helpers/async.ts';
import { buildTarArchive, buildTarEntry, createPaxRecord, createWorkspaceTarball } from './helpers/tar.ts';
import { makeTmpDir, rmTmpDir } from './helpers/tmp.ts';
import { createFakeConn, createTcpProxy, makeScope } from './helpers/wss.ts';

function hashTokenSha256(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

async function seedKernelRunningTurnAttempt(
  db: KernelDb,
  kernelClient: KernelClient,
  opts: { turnId: string; actorId: string; nodeId: string },
): Promise<void> {
  const now = Date.now();
  db.raw
    .prepare(
      `INSERT OR IGNORE INTO actors (id, kind, name, status, updated_at)
       VALUES (?, 'worker', ?, 'idle', ?)`,
    )
    .run(opts.actorId, opts.actorId, now);
  const acq = await kernelClient.request<{ ok: boolean; reason?: string }>({
    op: 'turn.acquire',
    remoteNodeId: opts.nodeId,
    actorId: opts.actorId,
    turnId: opts.turnId,
  });
  assert.equal(acq.ok, true, `turn.acquire failed for ${opts.turnId}: ${acq.reason ?? 'unknown'}`);
}

function hermeticTestEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LEAF_MODE: 'local',
    ...extra,
  };
}

interface RealBridgeStack {
  tmpDir: string;
  dbPath: string;
  tracesDir: string;
  socketPath: string;
  worktreesDir: string;
  db: KernelDb;
  kernel: KernelServer;
  kernelClient: KernelClient;
  gateway: GatewayServer;
  gwPort: number;
  gwUrl: string;
  wsUrl: string;
  pairNode(nodeId: string, deviceLabel?: string, osName?: string, arch?: string): Promise<NodeEd25519Keypair>;
  close(): Promise<void>;
}

async function startRealBridgeStack(opts: {
  prefix?: string;
  nodeTokens?: NodeTokenInput;
  nodeBridge?: GatewayNodeWssBridge;
  getNodeDispatchPolicy?: () => { mode: 'off' | 'shadow' | 'canary' | 'active' };
  worktreeLeaseTtlMs?: number;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<RealBridgeStack> {
  const tmpDir = makeTmpDir(opts.prefix ?? 'leaf-i3519-stress-');
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const socketPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;
  const worktreesDir = path.join(tmpDir, 'worktrees');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });

  const env = hermeticTestEnv({
    LEAF_WORKTREE_BASE_DIR: worktreesDir,
    ...opts.env,
  });

  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, {
    socketPath,
    tracesDir,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
    idleSweepIntervalMs: 0,
    env,
  });
  await kernel.start();

  const kernelClient = new KernelClient(socketPath);
  await kernelClient.connect();

  const gateway = new GatewayServer({
    host: '127.0.0.1',
    port: 0,
    stateDbPath: dbPath,
    tracesDir,
    socketPath,
    requireAuth: false,
    autoDiscoverPlugins: false,
    ssePollMs: 100,
    sseHeartbeatMs: 10_000,
    env,
    nodeTokens: opts.nodeTokens,
    ...(opts.nodeBridge ? { nodeBridge: opts.nodeBridge } : {}),
    ...(opts.getNodeDispatchPolicy ? { getNodeDispatchPolicy: opts.getNodeDispatchPolicy } : {}),
    ...(opts.worktreeLeaseTtlMs
      ? {
          nodeTurnDispatcher: {
            worktreeLeaseTtlMs: opts.worktreeLeaseTtlMs,
            worktreeLeaseHeartbeatMs: Math.max(40, Math.floor(opts.worktreeLeaseTtlMs / 3)),
          },
        }
      : {}),
  });
  const addr = await gateway.start();

  return {
    tmpDir,
    dbPath,
    tracesDir,
    socketPath,
    worktreesDir,
    db,
    kernel,
    kernelClient,
    gateway,
    gwPort: addr.port,
    gwUrl: addr.url,
    wsUrl: `ws://127.0.0.1:${addr.port}/ws/node`,
    async pairNode(nodeId: string, deviceLabel = `Device-${nodeId}`, osName = 'linux', arch = 'x64') {
      const kp = generateNodeEd25519Keypair();
      const pair = await kernelClient.request<NodePairCreateResponse>({
        op: 'node_pair.create',
        deviceLabel,
      });
      const exch = await kernelClient.request<NodePairExchangeResponse>({
        op: 'node_pair.exchange',
        code: pair.code,
        publicKeyPem: kp.publicKeyPem,
        nodeId,
        os: osName,
        arch,
      });
      assert.equal(exch.ok, true);
      return kp;
    },
    async close() {
      await gateway.close().catch(() => {});
      await kernelClient.close().catch(() => {});
      await kernel.close().catch(() => {});
      db.close();
      rmTmpDir(tmpDir);
    },
  };
}

describe('Multi-Node Bridge Offline Stress & Boundary Regression Suite', () => {
  // =========================================================================
  // PILLAR 1: Disconnect/reconnect storms, same-nodeId preemption & heartbeat timeout eviction
  // =========================================================================
  describe('1. Disconnect/reconnect storms, same-node_id preemption & heartbeat timeout eviction', () => {
    it('1.1 survives 6-node concurrent TCP flap & outage storm with in-flight turns (zero duplicate turn execution, zero lease leak)', async () => {
      const nodeCount = 6;
      const tokens: Array<{ nodeId: string; tokenSha256: string }> = [];
      const secrets = new Map<string, string>();
      for (let i = 1; i <= nodeCount; i += 1) {
        const nodeId = `node-storm-${i}`;
        const secret = `tok-storm-secret-${i}`;
        secrets.set(nodeId, secret);
        tokens.push({ nodeId, tokenSha256: hashTokenSha256(secret) });
      }

      const completions = new Map<string, TurnCompleteFrame[]>();
      const bridgeTmp = makeTmpDir('leaf-i3519-storm-');
      const dbPath = path.join(bridgeTmp, 'state.db');
      const socketPath = resolveIpcEndpoint({ dataDir: bridgeTmp, role: 'kernel' }).address;
      const db = openKernelDb(dbPath);
      const kernel = new KernelServer(db, {
        socketPath,
        tracesDir: path.join(bridgeTmp, 'traces'),
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
        idleSweepIntervalMs: 0,
        env: hermeticTestEnv(),
      });
      await kernel.start();
      const kClient = new KernelClient(socketPath);
      await kClient.connect();

      const httpServer = http.createServer((_req, res) => {
        res.statusCode = 404;
        res.end();
      });
      const bridge = new GatewayNodeWssBridge({
        kernelSocketPath: socketPath,
        nodeTokens: tokens,
        heartbeatIntervalMs: 800,
        graceDisconnectMs: 10_000,
        features: [TURN_BUSY_FEATURE],
        onError: () => {},
        onTurnComplete: (frame) => {
          const list = completions.get(frame.turnId) ?? [];
          list.push(frame);
          completions.set(frame.turnId, list);
        },
      });
      bridge.attachToHttpServer(httpServer);
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
      const serverPort = (httpServer.address() as net.AddressInfo).port;

      const proxies = await Promise.all(
        Array.from({ length: nodeCount }, () => createTcpProxy(serverPort)),
      );
      const releaseBarrier = createDeferred<void>();
      const turnExecCounts = new Map<string, number>();
      const reconcileContinues = new Map<string, number>();
      const clients: LeafNodeClient[] = [];

      try {
        for (let i = 0; i < nodeCount; i += 1) {
          const nodeId = `node-storm-${i + 1}`;
          const client = new LeafNodeClient({
            nodeId,
            url: proxies[i]!.url,
            authToken: secrets.get(nodeId)!,
            reconnectBaseMs: 15,
            reconnectMaxMs: 80,
            heartbeatIntervalMs: 250,
            runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
            capabilities: ['git', `shard-${(i % 3) + 1}`],
            onReconcileDirective: (d: LeaseReconcileDirective) => {
              if (d.action === 'continue') {
                reconcileContinues.set(d.turnId, (reconcileContinues.get(d.turnId) ?? 0) + 1);
              }
            },
            onTurn: async (turn: TurnAssignFrame, signal: AbortSignal) => {
              turnExecCounts.set(turn.turnId, (turnExecCounts.get(turn.turnId) ?? 0) + 1);
              await releaseBarrier.promise;
              if (signal.aborted) return { outcome: 'cancelled', error: 'aborted' };
              return { outcome: 'ok', outputSha256: computeSha256(`result:${turn.turnId}`) };
            },
          });
          clients.push(client);
        }

        await Promise.all(clients.map((c) => c.connect(3_000)));
        await bridge.whenIdle();

        // Dispatch 2 concurrent in-flight turns per node (12 turns total)
        const expectedTurnIds: string[] = [];
        for (let i = 1; i <= nodeCount; i += 1) {
          const nodeId = `node-storm-${i}`;
          for (const slot of ['a', 'b']) {
            const turnId = `turn-storm-${i}-${slot}`;
            const actorId = `worker-storm-${i}-${slot}`;
            expectedTurnIds.push(turnId);
            await seedKernelRunningTurnAttempt(db, kClient, { turnId, actorId, nodeId });
            const dispatched = bridge.dispatchTurn(nodeId, {
              turnId,
              actorId,
              agentType: 'codex',
              actionScope: makeScope(`storm ${turnId}`),
            });
            assert.equal(dispatched.ok, true);
          }
        }
        await waitFor(() => clients.every((c) => c.getActiveTurnCount() === 2));

        // Execute 3 waves of severe TCP disconnects & transient proxy outages
        for (let wave = 0; wave < 3; wave += 1) {
          for (const p of proxies) {
            p.setAllowed(false);
            p.dropAll();
          }
          await sleep(25);
          for (const p of proxies) {
            p.setAllowed(true);
          }
          await waitFor(
            () => clients.every((c) => c.isConnected()) && bridge.connectedNodeIds().length === nodeCount,
            5_000,
          );
        }

        await bridge.whenIdle();
        // Every in-flight turn must still be active once (never duplicated or aborted) and reconciled across flaps
        for (const turnId of expectedTurnIds) {
          assert.equal(turnExecCounts.get(turnId), 1, `Turn ${turnId} must execute exactly once`);
          assert.ok((reconcileContinues.get(turnId) ?? 0) >= 1, `Turn ${turnId} must reconcile continue`);
          assert.equal(bridge.getTurnLease(turnId)?.state, 'connected');
        }

        // Release barrier while triggering one final mid-completion drop on half the fleet to exercise completion replay
        releaseBarrier.resolve();
        proxies[0]!.dropAll();
        proxies[2]!.dropAll();
        proxies[4]!.dropAll();

        await waitFor(() => expectedTurnIds.every((id) => bridge.getTurnLease(id)?.state === 'completed'), 6_000);
        await waitFor(() => clients.every((c) => c.isConnected() && c.getActiveTurnCount() === 0), 5_000);
        await bridge.whenIdle();

        for (const turnId of expectedTurnIds) {
          const seen = completions.get(turnId) ?? [];
          assert.equal(seen.length, 1, `Server must accept turn.complete once for ${turnId}`);
          assert.equal(seen[0]!.outcome, 'ok');
          assert.equal(seen[0]!.outputSha256, computeSha256(`result:${turnId}`));
        }

        const reg = await kClient.request<NodeListResponse>({ op: 'node.list' });
        assert.equal(reg.summary.onlineNodes, nodeCount);
        for (const c of clients) {
          const liveOwner = bridge.wssServer.getActiveOwnerConnId(c.nodeId);
          const dbNode = reg.nodes.find((n) => n.nodeId === c.nodeId);
          assert.ok(dbNode, `Expected ${c.nodeId} in Kernel.NodeRegistry`);
          assert.equal(dbNode.status, 'online');
          assert.equal(dbNode.ownerConnId, liveOwner);
        }
      } finally {
        releaseBarrier.resolve();
        await Promise.all(clients.map((c) => c.close().catch(() => {})));
        await Promise.all(proxies.map((p) => p.close().catch(() => {})));
        await bridge.close().catch(() => {});
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        await kClient.close().catch(() => {});
        await kernel.close().catch(() => {});
        db.close();
        rmTmpDir(bridgeTmp);
      }
    });

    it('1.2 fences same-node_id preemption while old session is still open (live half-open socket, concurrent helloSeq race & onlyIfVacant backoff)', async () => {
      const nodeId = 'node-preempt-shared';
      const secret = 'tok-preempt-shared';
      const stack = await startRealBridgeStack({
        prefix: 'leaf-i3519-preempt-',
        nodeTokens: [{ nodeId, tokenSha256: hashTokenSha256(secret) }],
      });

      const oldDisconnections: Array<{ reason: string; delay?: number }> = [];
      const oldTurnStarted = createDeferred<void>();
      const oldTurnAborted = createDeferred<void>();
      const newTurnRelease = createDeferred<void>();

      // Proxy A lets us pause/inspect old client traffic while Client B connects directly to Gateway
      const proxyA = await createTcpProxy(stack.gwPort);
      const clientA = new LeafNodeClient({
        nodeId,
        url: proxyA.url,
        authToken: secret,
        reconnectBaseMs: 15,
        heartbeatIntervalMs: 5_000,
        runtimes: [{ agentType: 'claude-code', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        onDisconnected: (reason, delay) => oldDisconnections.push({ reason, delay }),
        onTurn: async (_turn, signal) => {
          oldTurnStarted.resolve();
          signal.addEventListener('abort', () => oldTurnAborted.resolve(), { once: true });
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { outcome: 'cancelled', error: 'superseded' };
        },
      });

      const clientB = new LeafNodeClient({
        nodeId,
        url: stack.wsUrl,
        authToken: secret,
        reconnectBaseMs: 20,
        heartbeatIntervalMs: 5_000,
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async (turn) => {
          await newTurnRelease.promise;
          return { outcome: 'ok', outputSha256: computeSha256(turn.turnId) };
        },
      });

      try {
        await clientA.connect(3_000);
        await stack.gateway.nodeBridge.whenIdle(nodeId);
        const ownerA = stack.gateway.nodeBridge.wssServer.getActiveOwnerConnId(nodeId);
        assert.ok(ownerA);

        // Dispatch a turn to Client A; keep Client A's socket open when Client B preempts with activeLeases: []
        const res1 = stack.gateway.nodeBridge.dispatchTurn(nodeId, {
          turnId: 'turn-old-session',
          actorId: 'worker-old',
          agentType: 'claude-code',
          actionScope: makeScope('old session turn'),
        });
        assert.equal(res1.ok, true);
        await oldTurnStarted.promise;

        // Client B connects with SAME nodeId while Client A is still open and holding turn-old-session
        await clientB.connect(3_000);
        await stack.gateway.nodeBridge.whenIdle(nodeId);

        const ownerB = stack.gateway.nodeBridge.wssServer.getActiveOwnerConnId(nodeId);
        assert.ok(ownerB && ownerB !== ownerA, 'Client B must take ownership with a distinct ownerConnId');

        // Old turn lease not reported by Client B is immediately cancelled (`missing_after_reconnect`)
        assert.equal(stack.gateway.nodeBridge.getTurnLease('turn-old-session')?.state, 'cancelled');
        assert.equal(stack.gateway.nodeBridge.getTurnLease('turn-old-session')?.cancelReason, 'missing_after_reconnect');

        // Client A must observe `superseded_by_reconnect` and enter `onlyIfVacant` backoff while keeping its local turn isolated
        await waitFor(() => oldDisconnections.length >= 2);
        assert.equal(oldDisconnections[0]!.reason, 'superseded_by_reconnect');
        assert.equal(oldDisconnections[1]!.reason, 'superseded_by_reconnect');

        // Dispatch a new turn to Client B and ensure Client A's `onlyIfVacant` retries NEVER displace Client B
        const res2 = stack.gateway.nodeBridge.dispatchTurn(nodeId, {
          turnId: 'turn-new-owner',
          actorId: 'worker-new',
          agentType: 'codex',
          actionScope: makeScope('new owner turn'),
        });
        assert.equal(res2.ok, true);
        await waitFor(() => clientB.getActiveTurnCount() === 1);

        // Verify Kernel.NodeRegistry reflects Client B's ownerConnId & runtimes (`codex`), untouched by Client A's close/retries
        const listRes = await stack.kernelClient.request<NodeListResponse>({ op: 'node.list' });
        const dbNode = listRes.nodes.find((n) => n.nodeId === nodeId);
        assert.ok(dbNode);
        assert.equal(dbNode.status, 'online');
        assert.equal(dbNode.ownerConnId, ownerB);
        assert.deepEqual(dbNode.runtimes.map((r) => r.agentType), ['codex']);

        newTurnRelease.resolve();
        await waitFor(() => stack.gateway.nodeBridge.getTurnLease('turn-new-owner')?.state === 'completed');

        // Once Client B disconnects, Client A's `onlyIfVacant` retry finally succeeds, receives `cancel_stale`
        // (`already_cancelled`) for `turn-old-session`, and aborts its stale local turn cleanly!
        await clientB.close();
        await withTimeoutPromise(oldTurnAborted.promise, 3_000, 'stale turn abort after vacancy rejoin');
        await waitFor(() => clientA.isConnected() && clientA.getActiveTurnCount() === 0, 3_000);
      } finally {
        newTurnRelease.resolve();
        await clientA.close().catch(() => {});
        await clientB.close().catch(() => {});
        await proxyA.close().catch(() => {});
        await stack.close();
      }

      // Subcase B: Concurrent in-flight `onBeforeHelloAck` race (`helloSeq` fencing) + half-open stale frame drop
      const gateConn1 = createDeferred<void>();
      const conn1Entered = createDeferred<void>();
      let helloCalls = 0;
      const registeredSessions: string[] = [];
      const raceServer = new ControlPlaneWssServer({
        onBeforeHelloAck: async (_node, frame) => {
          helloCalls += 1;
          if (helloCalls === 1 && frame.nodeSha === 'sha-old') {
            conn1Entered.resolve();
            await gateConn1.promise;
          }
        },
        onNodeRegistered: (node) => {
          registeredSessions.push(`${node.nodeSha}:${node.ownerConnId}`);
        },
      });

      const fakeOld = createFakeConn();
      const fakeNew = createFakeConn();
      try {
        raceServer.attachConnection(fakeOld.conn, { allowedNodeId: 'node-race' });
        fakeOld.receive(
          encodeFrame({
            type: 'node.hello',
            protocolVersion: PROTOCOL_VERSION,
            nodeId: 'node-race',
            os: 'linux',
            arch: 'x64',
            nodeSha: 'sha-old',
            runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
            activeLeases: [],
            ts: Date.now(),
          }),
        );
        await conn1Entered.promise;

        // Second connection arrives and completes handshake BEFORE first connection's async hook resolves
        raceServer.attachConnection(fakeNew.conn, { allowedNodeId: 'node-race' });
        fakeNew.receive(
          encodeFrame({
            type: 'node.hello',
            protocolVersion: PROTOCOL_VERSION,
            nodeId: 'node-race',
            os: 'linux',
            arch: 'x64',
            nodeSha: 'sha-new',
            runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
            activeLeases: [],
            ts: Date.now(),
          }),
        );
        await waitFor(() => fakeNew.sent.length === 1);
        const winnerOwner = raceServer.getActiveOwnerConnId('node-race');
        assert.ok(winnerOwner);

        // Unblock the slower old handshake: it must be fenced by helloSeq without displacing fakeNew
        gateConn1.resolve();
        await waitFor(() => !fakeOld.isOpen());
        assert.deepEqual(fakeOld.closedEvents, [{ code: 1012, reason: 'superseded_by_reconnect' }]);
        assert.equal(fakeOld.sent.length, 0, 'Superseded in-flight hello must never receive control.hello_ack');
        assert.equal(raceServer.getActiveOwnerConnId('node-race'), winnerOwner);
        assert.equal(raceServer.getNode('node-race')?.nodeSha, 'sha-new');
        assert.equal(registeredSessions.length, 1);

        // Subcase C: Half-open old socket (`isOpen() === true` while TCP FIN lags) injecting late frames is fenced by activeConns
        const rawA = createFakeConn();
        let allowCloseA = false;
        const halfOpenConnA: TransportConnection = {
          ...rawA.conn,
          close: (code, reason) => {
            if (allowCloseA) rawA.conn.close(code, reason);
          },
        };
        const connB = createFakeConn();
        raceServer.attachConnection(halfOpenConnA, { allowedNodeId: 'node-halfopen' });
        rawA.receive(
          encodeFrame({
            type: 'node.hello',
            protocolVersion: PROTOCOL_VERSION,
            nodeId: 'node-halfopen',
            os: 'linux',
            arch: 'x64',
            runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
            activeLeases: [],
            ts: Date.now(),
          }),
        );
        await waitFor(() => rawA.sent.length === 1);

        raceServer.attachConnection(connB.conn, { allowedNodeId: 'node-halfopen' });
        connB.receive(
          encodeFrame({
            type: 'node.hello',
            protocolVersion: PROTOCOL_VERSION,
            nodeId: 'node-halfopen',
            os: 'linux',
            arch: 'x64',
            runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
            activeLeases: [],
            ts: Date.now(),
          }),
        );
        await waitFor(() => connB.sent.length === 1);
        assert.equal(rawA.isOpen(), true, 'Half-open connA remains open to simulate lagging TCP close');

        const dispB = raceServer.dispatchTurn({
          nodeId: 'node-halfopen',
          turnId: 'turn-b-protected',
          agentType: 'codex',
          actionScope: makeScope('protected turn'),
        });
        assert.equal(dispB.ok, true);

        // Inject late/buffered frames from still-open displaced connA: must not mutate status or complete connB's turn
        rawA.receive(
          encodeFrame({
            type: 'node.heartbeat',
            nodeId: 'node-halfopen',
            status: 'draining',
            runtimes: [],
            activeLeases: [],
            ts: Date.now(),
          }),
        );
        rawA.receive(
          encodeFrame({
            type: 'turn.complete',
            turnId: 'turn-b-protected',
            leaseEpoch: 1,
            outcome: 'error',
            error: 'forged_from_displaced_conn',
            ts: Date.now(),
          }),
        );
        await sleep(20);
        assert.equal(raceServer.getNode('node-halfopen')?.status, 'online');
        assert.equal(raceServer.getTurnLease('turn-b-protected')?.state, 'connected');
        allowCloseA = true;
        rawA.conn.close(1012, 'superseded_by_reconnect');
      } finally {
        gateConn1.resolve();
        await raceServer.close();
      }
    });

    it('1.3 enforces heartbeat timeout eviction across server idle sweep, client blackhole watchdog, and Kernel stale-reap anti-resurrection', async () => {
      // Layer A: Server `idleTimeoutMs` evicts silent peer, transitions turn to `grace_disconnected`, and marks Kernel offline
      let serverNow = 1_000_000;
      const tmpDir = makeTmpDir('leaf-i3519-hb-');
      const db = openKernelDb(path.join(tmpDir, 'state.db'));
      const sockPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;
      const kernel = new KernelServer(db, {
        socketPath: sockPath,
        tracesDir: path.join(tmpDir, 'traces'),
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
        idleSweepIntervalMs: 0,
        env: hermeticTestEnv(),
      });
      await kernel.start();
      const kClient = new KernelClient(sockPath);
      await kClient.connect();

      const disconnectedEvents: Array<{ nodeId: string; reason: string }> = [];
      const bridge = new GatewayNodeWssBridge({
        kernelSocketPath: sockPath,
        authenticate: () => ({ allowedNodeId: 'node-silent-peer' }),
        heartbeatIntervalMs: 40,
        idleTimeoutMs: 90,
        idleCheckIntervalMs: 15,
        graceDisconnectMs: 5_000,
        now: () => serverNow,
        onError: () => {},
        onNodeDisconnected: (id, reason) => disconnectedEvents.push({ nodeId: id, reason }),
      });

      const silentFake = createFakeConn();
      try {
        bridge.wssServer.attachConnection(silentFake.conn, { allowedNodeId: 'node-silent-peer' });
        silentFake.receive(
          encodeFrame({
            type: 'node.hello',
            protocolVersion: PROTOCOL_VERSION,
            nodeId: 'node-silent-peer',
            os: 'linux',
            arch: 'x64',
            runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
            activeLeases: [],
            ts: Date.now(),
          }),
        );
        await waitFor(() => silentFake.sent.length === 1);
        await bridge.whenIdle('node-silent-peer');

        // Defect #2 characterization: idle sweep honors `opts.now`, whereas `node.lastSeenAt` currently uses `Date.now()`
        const registeredSnap = bridge.getNode('node-silent-peer');
        assert.ok(registeredSnap);
        assert.ok(registeredSnap.lastSeenAt > 1_700_000_000_000, 'Characterize P2: lastSeenAt currently reads wall-clock Date.now()');

        const disp = bridge.dispatchTurn('node-silent-peer', {
          turnId: 'turn-silent-evict',
          actorId: 'worker-silent',
          actionScope: makeScope('silent peer turn'),
          agentType: 'default',
        });
        assert.equal(disp.ok, true);

        // Advance injected clock past idleTimeoutMs (90ms) -> server idle timer closes with 1001 heartbeat_timeout
        serverNow += 250;
        await waitFor(() => !silentFake.isOpen(), 2_000);
        assert.deepEqual(silentFake.closedEvents, [{ code: 1001, reason: 'heartbeat_timeout' }]);
        await waitFor(() => disconnectedEvents.some((e) => e.reason === 'heartbeat_timeout'));
        await bridge.whenIdle('node-silent-peer');

        assert.equal(bridge.getTurnLease('turn-silent-evict')?.state, 'grace_disconnected');
        const listAfterIdle = await kClient.request<NodeListResponse>({ op: 'node.list' });
        assert.equal(listAfterIdle.nodes.find((n) => n.nodeId === 'node-silent-peer')?.status, 'offline');

        // Layer B: Client heartbeat watchdog detects blackholed TCP link (unacked heartbeats) and self-heals via reconnect
        const httpServer = http.createServer((_req, res) => {
          res.statusCode = 404;
          res.end();
        });
        const liveBridge = new GatewayNodeWssBridge({
          kernelSocketPath: sockPath,
          nodeTokens: [{ nodeId: 'node-watchdog', tokenSha256: hashTokenSha256('tok-wd') }],
          heartbeatIntervalMs: 60,
          idleTimeoutMs: 60_000, // Keep server generous so CLIENT watchdog triggers first
          graceDisconnectMs: 5_000,
          onError: () => {},
        });
        liveBridge.attachToHttpServer(httpServer);
        await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
        const livePort = (httpServer.address() as net.AddressInfo).port;
        const blackholeProxy = await createTcpProxy(livePort);

        const clientDisconnectReasons: string[] = [];
        const turnDone = createDeferred<void>();
        const wdClient = new LeafNodeClient({
          nodeId: 'node-watchdog',
          url: blackholeProxy.url,
          authToken: 'tok-wd',
          heartbeatIntervalMs: 60,
          watchdogIntervalMs: 15,
          reconnectBaseMs: 20,
          runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          onDisconnected: (r) => clientDisconnectReasons.push(r),
          onTurn: async () => {
            await turnDone.promise;
            return { outcome: 'ok' };
          },
        });

        try {
          await wdClient.connect(3_000);
          await liveBridge.whenIdle('node-watchdog');
          await seedKernelRunningTurnAttempt(db, kClient, {
            turnId: 'turn-wd-1',
            actorId: 'worker-wd',
            nodeId: 'node-watchdog',
          });
          assert.equal(
            liveBridge.dispatchTurn('node-watchdog', {
              turnId: 'turn-wd-1',
              actorId: 'worker-wd',
              agentType: 'default',
              actionScope: makeScope('watchdog turn'),
            }).ok,
            true,
          );
          await waitFor(() => wdClient.getActiveTurnCount() === 1);

          // Blackhole existing TCP sockets without sending FIN/RST while blocking new connections briefly
          blackholeProxy.setAllowed(false);
          blackholeProxy.pauseExisting();

          await waitFor(() => clientDisconnectReasons.includes('heartbeat_timeout'), 3_000);
          blackholeProxy.dropAll();
          blackholeProxy.setAllowed(true);

          await waitFor(() => wdClient.isConnected(), 3_000);
          await liveBridge.whenIdle('node-watchdog');
          assert.equal(liveBridge.getTurnLease('turn-wd-1')?.state, 'connected');

          turnDone.resolve();
          await waitFor(() => liveBridge.getTurnLease('turn-wd-1')?.state === 'completed');

          // Layer C: Kernel `NodeRegistry.reapStaleNodes` marks node offline -> subsequent stale heartbeat is evicted (1012 node_offline)
          const ownerBeforeReap = liveBridge.wssServer.getActiveOwnerConnId('node-watchdog');
          assert.ok(ownerBeforeReap);

          // Force Kernel to mark node-watchdog offline (simulating Kernel stale reap window elapsing)
          await kClient.request({
            op: 'node.disconnect',
            nodeId: 'node-watchdog',
            ownerConnId: ownerBeforeReap,
            closeReason: 'stale_reaped',
          });

          // Next heartbeat from wdClient hits `node_offline` in Kernel -> bridge evicts socket (1012) -> wdClient re-handshakes cleanly
          const flushed = await wdClient.flushHeartbeat({ immediate: true, timeoutMs: 400 });
          assert.equal(flushed, false, 'Heartbeat on Kernel-offline socket must not be acked');
          await waitFor(
            () =>
              wdClient.isConnected() &&
              liveBridge.wssServer.getActiveOwnerConnId('node-watchdog') !== null &&
              liveBridge.wssServer.getActiveOwnerConnId('node-watchdog') !== ownerBeforeReap,
            4_000,
          );
          await liveBridge.whenIdle('node-watchdog');
          const listAfterRejoin = await kClient.request<NodeListResponse>({ op: 'node.list' });
          assert.equal(listAfterRejoin.nodes.find((n) => n.nodeId === 'node-watchdog')?.status, 'online');
        } finally {
          turnDone.resolve();
          await wdClient.close().catch(() => {});
          await blackholeProxy.close().catch(() => {});
          await liveBridge.close().catch(() => {});
          await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        }
      } finally {
        await bridge.close().catch(() => {});
        await kClient.close().catch(() => {});
        await kernel.close().catch(() => {});
        db.close();
        rmTmpDir(tmpDir);
      }
    });
  });

  // =========================================================================
  // PILLAR 2: CAS chunked upload retries, corrupted digest interception, path traversal & timeout/cancel
  // =========================================================================
  describe('2. CAS chunked upload retries, corrupted digest interception, path traversal & timeout/cancellation', () => {
    it('2.1 recovers multi-chunk CAS deliverable uploads across 429 Retry-After, transient 502/503, crash-checkpoint restart & desktop build chunking', async () => {
      const nodeId = 'node-cas-chunked';
      const stack = await startRealBridgeStack({ prefix: 'leaf-i3519-cas-retry-' });
      await stack.gateway.nodeTurnDispatcher.stop();
      const localCasDir = makeTmpDir('leaf-i3519-local-cas-');
      const checkpointDir = makeTmpDir('leaf-i3519-ckpt-');

      try {
        const kp = await stack.pairNode(nodeId, 'Chunked-CAS-Node');

        // Prepare a 4-chunk artifact + final turn output manifest
        const chunkPayloads = [
          Buffer.from('chunk-0-already-on-gateway-'.repeat(64), 'utf8'),
          Buffer.from('chunk-1-rate-limited-429-'.repeat(64), 'utf8'),
          Buffer.from('chunk-2-transient-502-503-'.repeat(64), 'utf8'),
          Buffer.from('chunk-3-crash-recovery-tail-'.repeat(64), 'utf8'),
        ];
        const fullArtifact = Buffer.concat(chunkPayloads);
        const fullArtifactSha = computeSha256(fullArtifact);

        // Inject deterministic faults per digest on top of real Gateway HTTP endpoints
        const putAttempts = new Map<string, number>();
        const uploadOrder: string[] = [];
        let failAfterTwoUploads = false;

        const faultFetch: typeof fetch = async (input, init) => {
          const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? 'GET').toUpperCase();
          const casPutMatch = /\/api\/node\/cas\/([0-9a-f]{64})$/.exec(urlStr);
          if (method === 'PUT' && casPutMatch) {
            const sha = casPutMatch[1]!;
            const attempt = (putAttempts.get(sha) ?? 0) + 1;
            putAttempts.set(sha, attempt);

            if (sha === chunkShas[1] && attempt === 1) {
              return new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down' } }), {
                status: 429,
                headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
              });
            }
            if (sha === chunkShas[2] && attempt <= 2) {
              return new Response(JSON.stringify({ error: { code: 'BAD_GATEWAY', message: 'transient upstream' } }), {
                status: attempt === 1 ? 502 : 503,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (failAfterTwoUploads && sha === chunkShas[3]) {
              throw new TypeError('Simulated socket hang up before node restart');
            }
            const res = await globalThis.fetch(input, init);
            if (res.ok) uploadOrder.push(sha);
            return res;
          }
          return globalThis.fetch(input, init);
        };

        const casClient = new CasHttpBlobSyncAdapter({
          baseUrl: stack.gwUrl,
          nodeId,
          privateKeyPem: kp.privateKeyPem,
          fetchImpl: faultFetch,
          timeoutMs: 5_000,
        });
        const localStore = new LocalCasBlobStore({ rootDir: localCasDir, remoteSync: casClient });

        const chunkShas: string[] = [];
        for (const buf of chunkPayloads) {
          const put = await localStore.put(buf, { codec: 'raw' });
          chunkShas.push(put.sha256);
        }

        const deliverableMeta: RemoteDeliverableArtifact = {
          path: 'report.bin',
          sha256: fullArtifactSha,
          sizeBytes: fullArtifact.byteLength,
          chunks: chunkShas,
        };
        const resolvedChunkRefs = deliverableInputBlobRefs(deliverableMeta);
        assert.deepEqual(resolvedChunkRefs, chunkShas);

        const outputManifest = JSON.stringify({
          summary: 'Multi-chunk deliverable uploaded',
          deliverables: [deliverableMeta],
        });
        const outputPut = await localStore.put(outputManifest, { codec: 'raw' });
        const outputSha = outputPut.sha256;

        // Pre-seed chunk 0 onto Gateway CAS so batch `POST /api/node/cas/missing` skips uploading chunk 0
        await localStore.syncToRemote(chunkShas[0]!);
        assert.equal(putAttempts.get(chunkShas[0]!), 1);
        putAttempts.clear();
        uploadOrder.length = 0;

        // Phase 1: Client 1 runs turn, hits 429 on chunk 1, 502/503 on chunk 2, and disconnects while chunk 3 fails
        failAfterTwoUploads = true;
        const completedOnGateway = createDeferred<TurnCompleteFrame>();
        const origOnTurnComplete = stack.gateway.nodeTurnDispatcher.onTurnComplete.bind(stack.gateway.nodeTurnDispatcher);
        stack.gateway.nodeTurnDispatcher.onTurnComplete = (turnId, outcome, meta) => {
          origOnTurnComplete(turnId, outcome, meta);
          if (turnId === 'turn-cas-ckpt-1') {
            completedOnGateway.resolve({
              type: 'turn.complete',
              turnId,
              leaseEpoch: meta?.leaseEpoch ?? 1,
              outcome,
              outputSha256: meta?.outputSha256,
              error: meta?.error,
              ts: meta?.completedAt ?? Date.now(),
            });
          }
        };

        const client1 = new LeafNodeClient({
          nodeId,
          url: stack.wsUrl,
          privateKeyPem: kp.privateKeyPem,
          transportMode: 'remote-cas',
          runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          onTurn: async () => ({
            outcome: 'ok',
            artifactDigests: resolvedChunkRefs!,
            outputSha256: outputSha,
          }),
        });
        client1.enableCompletionRecovery(
          checkpointDir,
          (sha, opts) => localStore.syncToRemote(sha, undefined, opts),
          {
            probeMissing: (digests) => localStore.probeMissingRemote(digests),
            concurrency: 2,
          },
        );

        await client1.connect(3_000);
        await stack.gateway.nodeBridge.whenIdle(nodeId);
        await seedKernelRunningTurnAttempt(stack.db, stack.kernelClient, {
          turnId: 'turn-cas-ckpt-1',
          actorId: 'worker-cas-1',
          nodeId,
        });
        const disp = stack.gateway.nodeBridge.dispatchTurn(nodeId, {
          turnId: 'turn-cas-ckpt-1',
          actorId: 'worker-cas-1',
          agentType: 'codex',
          actionScope: makeScope('cas chunked upload'),
        });
        assert.equal(disp.ok, true);

        // Wait until chunk 1 (after 429 deferral) and chunk 2 (after 502+503 retries) are uploaded to Gateway, while chunk 3 is failing
        await waitFor(
          () =>
            uploadOrder.includes(chunkShas[1]!) &&
            uploadOrder.includes(chunkShas[2]!) &&
            (putAttempts.get(chunkShas[3]!) ?? 0) >= 1,
          5_000,
        );
        // Simulate abrupt client process exit before chunk 3 & outputSha finish
        await client1.close();

        assert.equal(putAttempts.get(chunkShas[0]!) ?? 0, 0, 'Pre-seeded chunk 0 must be skipped via /api/node/cas/missing');
        assert.equal(uploadOrder.includes(outputSha), false, 'outputSha256 must NOT upload before all artifact chunks succeed');

        // Phase 2: Fresh restarted LeafNodeClient loads disk checkpoint, probes `/api/node/cas/missing`, uploads only chunk 3 + outputSha
        failAfterTwoUploads = false;
        const beforeRestartPut1 = putAttempts.get(chunkShas[1]!) ?? 0;
        const beforeRestartPut2 = putAttempts.get(chunkShas[2]!) ?? 0;

        const client2 = new LeafNodeClient({
          nodeId,
          url: stack.wsUrl,
          privateKeyPem: kp.privateKeyPem,
          transportMode: 'remote-cas',
          runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          onTurn: async () => ({ outcome: 'ok' }),
        });
        client2.enableCompletionRecovery(
          checkpointDir,
          (sha, opts) => localStore.syncToRemote(sha, undefined, opts),
          {
            probeMissing: (digests) => localStore.probeMissingRemote(digests),
            concurrency: 2,
          },
        );

        try {
          await client2.connect(3_000);
          const finalFrame = await completedOnGateway.promise;
          assert.equal(finalFrame.outcome, 'ok');
          assert.equal(finalFrame.outputSha256, outputSha);

          // Chunks 1 & 2 were already stored on Gateway before crash -> zero duplicate PUTs on recovery!
          assert.equal(putAttempts.get(chunkShas[1]!), beforeRestartPut1);
          assert.equal(putAttempts.get(chunkShas[2]!), beforeRestartPut2);
          // outputSha256 must be the final uploaded digest
          assert.equal(uploadOrder[uploadOrder.length - 1], outputSha);

          // Verify Gateway actually holds all 4 chunks + output manifest intact and checkpoint file is cleaned up
          const stillMissing = await casClient.probeMissing([...chunkShas, outputSha]);
          assert.deepEqual(stillMissing, []);

          await waitFor(() => {
            const scopeDirs = fs.readdirSync(path.join(checkpointDir, 'pending-turns'));
            return scopeDirs.every((d) => fs.readdirSync(path.join(checkpointDir, 'pending-turns', d)).length === 0);
          });
        } finally {
          await client2.close().catch(() => {});
        }
      } finally {
        rmTmpDir(localCasDir);
        rmTmpDir(checkpointDir);
        await stack.close();
      }
    });

    it('2.2 intercepts corrupted digests at client pre-flight, Gateway HTTP PUT (422 & 401 LeafSig), and remote GET hydration', async () => {
      const nodeId = 'node-cas-corrupt';
      const secret = 'tok-cas-corrupt';
      const stack = await startRealBridgeStack({
        prefix: 'leaf-i3519-corrupt-',
        nodeTokens: [{ nodeId, tokenSha256: hashTokenSha256(secret) }],
      });
      const localDir = makeTmpDir('leaf-i3519-corrupt-local-');

      try {
        const kp = await stack.pairNode('node-cas-leafsig', 'LeafSig-Corrupt-Check');

        let networkCalls = 0;
        const clientAdapter = new CasHttpBlobSyncAdapter({
          baseUrl: stack.gwUrl,
          authToken: secret,
          fetchImpl: async (input, init) => {
            networkCalls += 1;
            return globalThis.fetch(input, init);
          },
        });

        const expectedBuf = Buffer.from('expected-authentic-cas-payload', 'utf8');
        const expectedSha = computeSha256(expectedBuf);
        const tamperedBuf = Buffer.from('tampered-corrupted-cas-payload', 'utf8');

        // 1. Client pre-flight: CasHttpBlobSyncAdapter.push rejects mismatched buffer BEFORE sending any HTTP request
        await assert.rejects(
          () => clientAdapter.push(expectedSha, tamperedBuf),
          (err: unknown) => err instanceof BlobIntegrityError && err.expectedSha256 === expectedSha,
        );
        assert.equal(networkCalls, 0, 'Corrupted buffer must be intercepted before network I/O');

        // 2. Gateway HTTP PUT (Bearer auth): raw tampered body streamed to `/api/node/cas/:sha256` -> 422 DIGEST_MISMATCH + zero residual file
        const putTamperedRes = await fetch(`${stack.gwUrl}/api/node/cas/${expectedSha}`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${secret}`,
            'Content-Type': 'application/octet-stream',
          },
          body: tamperedBuf,
        });
        assert.equal(putTamperedRes.status, 422);
        const putTamperedJson = (await putTamperedRes.json()) as { code?: string; error?: string };
        assert.equal(putTamperedJson.code, 'DIGEST_MISMATCH');

        // Verify Gateway tracesDir has neither the final blob nor leftover `.tmp` files
        const shardDir = path.join(stack.tracesDir, expectedSha.slice(0, 2));
        if (fs.existsSync(shardDir)) {
          assert.deepEqual(fs.readdirSync(shardDir), []);
        }

        // 3. Gateway HTTP PUT (LeafSig auth): signing header for expectedSha while sending tampered bytes fails closed
        const reqPath = `/api/node/cas/${expectedSha}`;
        const signed = signLeafSigRequest({
          method: 'PUT',
          path: reqPath,
          nodeId: 'node-cas-leafsig',
          privateKeyPem: kp.privateKeyPem,
          bodySha256Hex: computeSha256(tamperedBuf), // mismatch against URL :sha256
        });
        const leafSigMismatchRes = await fetch(`${stack.gwUrl}${reqPath}`, {
          method: 'PUT',
          headers: {
            Authorization: signed.authorization,
            'Content-Type': 'application/octet-stream',
          },
          body: tamperedBuf,
        });
        assert.equal(leafSigMismatchRes.status, 401);

        // 4. Remote GET hydration: faulty upstream serving corrupted bytes for a valid SHA-256 throws BlobIntegrityError & never poisons local CAS
        const faultyPullAdapter: RemoteBlobSyncAdapter = {
          async push() {},
          async pull() {
            return { data: tamperedBuf, codec: 'raw' };
          },
        };
        const verifyingStore = new LocalCasBlobStore({ rootDir: localDir, remoteSync: faultyPullAdapter });
        await assert.rejects(() => verifyingStore.get(expectedSha), BlobIntegrityError);
        assert.equal(verifyingStore.has(expectedSha), false);
      } finally {
        rmTmpDir(localDir);
        await stack.close();
      }
    });

    it('2.3 blocks path traversal & symlink escapes across Gateway CAS routes, LocalCasBlobStore, and assertSafeTarArchiveSync', async () => {
      const nodeId = 'node-traversal-guard';
      const secret = 'tok-traversal-guard';
      const stack = await startRealBridgeStack({
        prefix: 'leaf-i3519-traversal-',
        nodeTokens: [{ nodeId, tokenSha256: hashTokenSha256(secret) }],
      });
      const localDir = makeTmpDir('leaf-i3519-cas-trav-');
      const outsideDir = makeTmpDir('leaf-i3519-outside-');

      try {
        const outsideSecretFile = path.join(outsideDir, 'secret.txt');
        fs.writeFileSync(outsideSecretFile, 'TOP_SECRET_DO_NOT_READ', 'utf8');

        // 1. Gateway HTTP `/api/node/cas/:sha256` & `/api/node/cas/missing` reject traversal / malformed digests
        const maliciousCasKeys = [
          '..%2f..%2fetc%2fpasswd',
          '%2e%2e%2fstate.db',
          'A'.repeat(64), // uppercase rejected
          `${'a'.repeat(61)}../`,
          'not-a-sha256',
        ];
        for (const key of maliciousCasKeys) {
          for (const method of ['GET', 'HEAD', 'PUT'] as const) {
            const res = await fetch(`${stack.gwUrl}/api/node/cas/${key}`, {
              method,
              headers: {
                Authorization: `Bearer ${secret}`,
                ...(method === 'PUT' ? { 'Content-Type': 'application/octet-stream' } : {}),
              },
              ...(method === 'PUT' ? { body: Buffer.from('x') } : {}),
            });
            assert.ok(
              res.status === 400 || res.status === 404,
              `Expected 400/404 for ${method} /api/node/cas/${key}, got ${res.status}`,
            );
          }
        }

        const badMissingProbe = await fetch(`${stack.gwUrl}/api/node/cas/missing`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ digests: ['../../../etc/passwd'] }),
        });
        assert.equal(badMissingProbe.status, 400);

        // 2. LocalCasBlobStore rejects traversal keys, trace traversal, and symlinked blob/shard paths
        const dummyRemote: RemoteBlobSyncAdapter = {
          async push() {},
          async pull() {
            return null;
          },
        };
        const store = new LocalCasBlobStore({ rootDir: localDir, defaultCodec: 'raw', remoteSync: dummyRemote });
        for (const badSha of ['../' + 'a'.repeat(61), '../../etc/passwd', 'F'.repeat(64), 'a'.repeat(63)]) {
          await assert.rejects(() => store.get(badSha), /Invalid sha256/i);
          await assert.rejects(() => store.syncToRemote(badSha), /Invalid sha256/i);
          await assert.rejects(() => store.syncManyToRemote([badSha]), /Invalid sha256/i);
        }
        for (const badTrace of ['../escape', 'nested/trace', '..\\win', 'bad\0nul', 'CON', 'aux.txt']) {
          assert.throws(() => store.writeTraceAtomic(badTrace, 'x'), /Invalid traceId/);
          assert.throws(() => store.readTrace(badTrace), /Invalid traceId/);
        }

        // Replace legitimate blob file with a symlink pointing outside CAS root -> LocalCasBlobStore O_NOFOLLOW refuses to follow
        const legitSha = computeSha256('TOP_SECRET_DO_NOT_READ');
        const shardPath = path.join(localDir, legitSha.slice(0, 2));
        fs.mkdirSync(shardPath, { recursive: true });
        const symlinkBlobPath = path.join(shardPath, legitSha);
        fs.symlinkSync(outsideSecretFile, symlinkBlobPath);

        assert.equal(store.statSync(legitSha), null, 'statSync must refuse symlinked blob');
        assert.equal(store.getSync(legitSha), null, 'getSync O_NOFOLLOW must refuse symlinked blob without leaking target');
        assert.equal(await store.get(legitSha), null, 'async get O_NOFOLLOW must refuse symlinked blob without leaking target');

        // Symlinked `traces/` directory inside CAS root -> readTrace / writeTraceAtomic throws refusal
        fs.symlinkSync(outsideDir, path.join(localDir, 'traces'));
        assert.throws(() => store.readTrace('secret'), /symlink/i);
        assert.throws(() => store.writeTraceAtomic('escape-trace', 'payload'), /symlink/i);

        // 3. Tar archive validator (`assertSafeTarArchiveSync`) blocks tar-slip, PAX path override, and 2-hop symlink-chain escape
        const stagingDir = path.join(localDir, 'tar-staging');
        fs.mkdirSync(stagingDir, { recursive: true });

        const writeTar = (name: string, entries: Buffer[]): string => {
          const p = path.join(localDir, name);
          fs.writeFileSync(p, buildTarArchive(entries));
          return p;
        };

        // (a) Direct relative `../` tar-slip
        const slipTar = writeTar('slip.tar', [
          buildTarEntry('../escaped.txt', { content: Buffer.from('pwn') }),
        ]);
        assert.throws(
          () => assertSafeTarArchiveSync(slipTar, stagingDir),
          (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
        );

        // (b) Benign USTAR header masked by malicious PAX `path=../../pax-escape.txt` override
        const paxPayload = createPaxRecord('path', '../../pax-escape.txt');
        const paxTar = writeTar('pax-slip.tar', [
          buildTarEntry('PaxHeader/safe.txt', { typeflag: 'x', content: paxPayload }),
          buildTarEntry('safe.txt', { content: Buffer.from('hidden traversal') }),
        ]);
        assert.throws(
          () => assertSafeTarArchiveSync(paxTar, stagingDir),
          (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
        );

        // (c) Multi-hop symlink chain escape (`sub/up -> ..`, `sub/up/out -> ../outside`, file `sub/up/out/pwn.txt`)
        const chainTar = writeTar('symlink-chain.tar', [
          buildTarEntry('sub/', { typeflag: '5' }),
          buildTarEntry('sub/up', { typeflag: '2', linkname: '..' }),
          buildTarEntry('sub/up/out', { typeflag: '2', linkname: '../outside' }),
          buildTarEntry('sub/up/out/pwn.txt', { content: Buffer.from('escaped via 2-hop symlink') }),
        ]);
        assert.throws(
          () => assertSafeTarArchiveSync(chainTar, stagingDir),
          (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
        );
      } finally {
        rmTmpDir(localDir);
        rmTmpDir(outsideDir);
        await stack.close();
      }
    });

    it('2.4 enforces CAS timeoutMs & AbortSignal cancellation across head/probeMissing/pullMany/push/syncToRemote/syncManyToRemote', async () => {
      const payloadA = Buffer.from('timeout-blob-a', 'utf8');
      const shaA = computeSha256(payloadA);
      const shaB = computeSha256('timeout-blob-b');
      const shaC = computeSha256('timeout-blob-c');

      // Stalled HTTP server that holds requests open until client aborts
      let activeServerReqs = 0;
      const abortedOnServer = createDeferred<void>();
      const stallServer = http.createServer((req, _res) => {
        activeServerReqs += 1;
        req.on('close', () => {
          activeServerReqs -= 1;
          abortedOnServer.resolve();
        });
      });
      await new Promise<void>((resolve) => stallServer.listen(0, '127.0.0.1', () => resolve()));
      const stallPort = (stallServer.address() as net.AddressInfo).port;
      const stallUrl = `http://127.0.0.1:${stallPort}`;

      const localDir = makeTmpDir('leaf-i3519-cas-cancel-');
      try {
        const adapter = new CasHttpBlobSyncAdapter({
          baseUrl: stallUrl,
          authToken: 'tok-timeout',
          timeoutMs: 40,
          maxRetries: 0,
        });

        // 1. Per-request timeoutMs & in-flight AbortSignal abort stalled HEAD, GET, and PUT cleanly within bounded budget
        const t0 = Date.now();
        await assert.rejects(() => adapter.head(shaA, { timeoutMs: 30 }), /timed out|abort/i);
        await assert.rejects(() => adapter.pull(shaA, { timeoutMs: 30 }), /timed out|abort/i);
        await assert.rejects(() => adapter.push(shaA, payloadA, undefined, { timeoutMs: 30 }), /timed out|abort/i);
        assert.ok(Date.now() - t0 < 1_500);
        await abortedOnServer.promise;

        const pushAbort = new AbortController();
        const pushPromise = adapter.push(shaA, payloadA, undefined, {
          signal: pushAbort.signal,
          timeoutMs: 120_000,
        });
        setTimeout(() => pushAbort.abort(new Error('turn_cancelled_mid_put')), 20);
        await assert.rejects(() => pushPromise, /turn_cancelled_mid_put|abort/i);

        // 2. Caller AbortSignal cancels in-flight batch `probeMissing` immediately
        const probeAbort = new AbortController();
        const probePromise = adapter.probeMissing([shaA, shaB], {
          signal: probeAbort.signal,
          timeoutMs: 5_000,
        });
        setTimeout(() => probeAbort.abort(new Error('caller_cancelled_probe')), 20);
        await assert.rejects(() => probePromise, /caller_cancelled_probe|abort/i);

        // 3. `pullMany` cascades sibling cancellation via batchController when one worker fails permanently (403)
        let siblingAborted = false;
        const cascadeAdapter = new CasHttpBlobSyncAdapter({
          baseUrl: 'http://127.0.0.1:9',
          authToken: 'tok',
          maxRetries: 0,
          pullConcurrency: 2,
          fetchImpl: async (input, init) => {
            const url = String(input);
            if (url.endsWith(shaA)) {
              return new Response('forbidden', { status: 403 });
            }
            return await new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => {
                  siblingAborted = true;
                  reject(init.signal?.reason ?? new Error('aborted'));
                },
                { once: true },
              );
            });
          },
        });
        await assert.rejects(
          () => cascadeAdapter.pullMany([shaA, shaB], { timeoutMs: 5_000 }),
          (err: unknown) => err instanceof CasHttpError && err.status === 403,
        );
        assert.equal(siblingAborted, true, 'pullMany must abort in-flight sibling GET when a peer fails');

        // 4. `syncToRemote` & `syncManyToRemote` enforce pre-aborted signal even on `skipHead: true`,
        //    forward `{ signal, timeoutMs }` to `remoteSync.push`, and cascade sibling PUT aborts.
        const pushCalls: Array<{ sha: string; argCount: number; opts?: unknown }> = [];
        const mockRemote: RemoteBlobSyncAdapter = {
          async head(_sha, opts) {
            if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error('head_aborted');
            return false;
          },
          async push(...args: unknown[]) {
            pushCalls.push({ sha: String(args[0]), argCount: args.length, opts: args[3] });
          },
          async pull() {
            return null;
          },
        };
        const localStore = new LocalCasBlobStore({ rootDir: localDir, remoteSync: mockRemote });
        const putC = await localStore.put('payload-for-sync-cancel', { codec: 'raw' });
        assert.equal(putC.sha256 === shaC, false);

        const preAborted = new AbortController();
        preAborted.abort(new Error('turn_already_cancelled'));
        await assert.rejects(
          () => localStore.syncManyToRemote([putC.sha256], { signal: preAborted.signal }),
          /turn_already_cancelled/,
        );
        assert.equal(pushCalls.length, 0);

        const syncOpts: RemoteSyncOptions = { skipHead: true, signal: preAborted.signal, timeoutMs: 25 };
        await assert.rejects(
          () => localStore.syncToRemote(putC.sha256, 'application/octet-stream', syncOpts),
          /turn_already_cancelled/,
        );
        assert.equal(pushCalls.length, 0, 'skipHead: true must check signal.aborted before invoking push');

        const liveCtrl = new AbortController();
        await localStore.syncToRemote(putC.sha256, 'application/octet-stream', {
          skipHead: true,
          signal: liveCtrl.signal,
          timeoutMs: 25,
        });
        assert.equal(pushCalls.length, 1);
        assert.equal(pushCalls[0]!.argCount, 4);
        assert.deepEqual(pushCalls[0]!.opts, { signal: liveCtrl.signal, timeoutMs: 25 });

        // 5. `syncManyToRemote` cascades sibling PUT cancellation via batchController when one PUT fails mid-flight
        const putD1 = await localStore.put('payload-cascade-put-1', { codec: 'raw' });
        const putD2 = await localStore.put('payload-cascade-put-2', { codec: 'raw' });
        let siblingPutAborted = false;
        let seenPutTimeoutMs: number | undefined;
        const siblingPutInFlight = createDeferred<void>();
        const pushCascadeAdapter = new CasHttpBlobSyncAdapter({
          baseUrl: 'http://127.0.0.1:9',
          authToken: 'tok',
          timeoutMs: 120_000,
          pushConcurrency: 2,
          fetchImpl: async (input, init) => {
            const url = String(input);
            const method = (init?.method ?? 'GET').toUpperCase();
            if (method === 'POST' && url.endsWith('/api/node/cas/missing')) {
              return Response.json({ ok: true, missing: [putD1.sha256, putD2.sha256] });
            }
            if (method === 'PUT' && url.endsWith(putD1.sha256)) {
              await siblingPutInFlight.promise;
              return new Response('forbidden', { status: 403 });
            }
            siblingPutInFlight.resolve();
            return await new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => {
                  siblingPutAborted = true;
                  reject(init.signal?.reason ?? new Error('aborted'));
                },
                { once: true },
              );
            });
          },
        });
        const origPush = pushCascadeAdapter.push.bind(pushCascadeAdapter);
        pushCascadeAdapter.push = async (sha, data, meta, opts) => {
          seenPutTimeoutMs = opts?.timeoutMs;
          return origPush(sha, data, meta, opts);
        };
        const cascadeStore = new LocalCasBlobStore({ rootDir: localDir, remoteSync: pushCascadeAdapter });
        await assert.rejects(
          () => cascadeStore.syncManyToRemote([putD1.sha256, putD2.sha256], { concurrency: 2, timeoutMs: 3_500 }),
          (err: unknown) => err instanceof CasHttpError && err.status === 403,
        );
        assert.equal(siblingPutAborted, true, 'syncManyToRemote must abort in-flight sibling PUT when a peer fails');
        assert.equal(seenPutTimeoutMs, 3_500);
        await waitFor(() => activeServerReqs === 0);
      } finally {
        rmTmpDir(localDir);
        stallServer.closeAllConnections();
        await new Promise<void>((resolve) => stallServer.close(() => resolve()));
      }
    });
  });

  // =========================================================================
  // PILLAR 3: Multi-node capability (`caps`) routing, full-slot queuing & post-disconnect self-healing
  // =========================================================================
  describe('3. Multi-node capability (`caps`) routing match, full-slot queuing & post-disconnect task self-healing', () => {
    async function startRoutingHarness(opts: {
      prefix: string;
      nodeTokens: NodeTokenInput;
      listRunnable: () => RunnableActorCandidate[];
      onTurnResult?: (res: { actorId?: string; nodeId?: string; turnId: string; outcome: string }) => void;
    }) {
      const tmpDir = makeTmpDir(opts.prefix);
      const dbPath = path.join(tmpDir, 'state.db');
      const tracesDir = path.join(tmpDir, 'traces');
      const socketPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;
      const worktreesDir = path.join(tmpDir, 'worktrees');
      fs.mkdirSync(tracesDir, { recursive: true });
      fs.mkdirSync(worktreesDir, { recursive: true });
      const env = hermeticTestEnv({ LEAF_WORKTREE_BASE_DIR: worktreesDir });

      const db = openKernelDb(dbPath);
      const kernel = new KernelServer(db, {
        socketPath,
        tracesDir,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
        idleSweepIntervalMs: 0,
        env,
      });
      await kernel.start();
      const kernelClient = new KernelClient(socketPath);
      await kernelClient.connect();
      await kernelClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' },
      });

      let dispatcher!: GatewayNodeTurnDispatcher;
      const nodeBridge = new GatewayNodeWssBridge({
        features: [TURN_BUSY_FEATURE],
        env,
        nodeTokens: opts.nodeTokens,
        kernelSocketPath: socketPath,
        onError: () => {},
        onNodeRegistered: (node) => dispatcher?.onNodeRegistered(node),
        onNodeHeartbeat: (node, frame) => dispatcher?.onNodeHeartbeat(node, frame),
        onNodeDisconnected: (nodeId) => dispatcher?.onNodeDisconnected(nodeId),
        onTurnAck: (frame) => dispatcher?.onTurnAck(frame.turnId, frame.accepted, frame.reason),
        onTurnProgress: (frame, nodeId) => dispatcher?.onTurnProgress(frame, nodeId),
        onTurnComplete: (frame, nodeId) =>
          dispatcher?.onTurnComplete(frame.turnId, frame.outcome, {
            ...(frame.outputSha256 !== undefined ? { outputSha256: frame.outputSha256 } : {}),
            ...(frame.error !== undefined ? { error: frame.error } : {}),
            nodeId,
            leaseEpoch: frame.leaseEpoch,
            completedAt: frame.ts,
          }),
        getDispatchedTurnMeta: (turnId) => dispatcher?.getDispatchedTurnOwnership(turnId) ?? null,
      });

      dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge,
        kernelSocketPath: socketPath,
        worktreeLeaseTtlMs: 15_000,
        baseBackoffMs: 15,
        maxBackoffMs: 40,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        listRunnable: opts.listRunnable,
        onTurnResult: (res) => opts.onTurnResult?.(res),
        env,
      });

      const httpServer = http.createServer((_req, res) => {
        res.statusCode = 404;
        res.end();
      });
      nodeBridge.attachToHttpServer(httpServer);
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
      const port = (httpServer.address() as net.AddressInfo).port;

      return {
        tmpDir,
        worktreesDir,
        socketPath,
        kernel,
        kernelClient,
        nodeBridge,
        dispatcher,
        port,
        wsUrl: `ws://127.0.0.1:${port}/ws/node`,
        async upsertActors(actorIds: readonly string[]) {
          for (const id of actorIds) {
            await kernelClient.request({
              op: 'actor.upsert',
              actor: { id, kind: 'worker', name: id, parentId: 'root', status: 'idle' },
            });
            await kernelClient.request({
              op: 'inbox.post',
              message: {
                kind: 'message',
                senderId: 'root',
                targetActorId: id,
                payload: { body: `dispatch ${id}` },
                readUrgency: 'now',
              },
            });
          }
        },
        async close() {
          await dispatcher.stop().catch(() => {});
          await nodeBridge.close().catch(() => {});
          httpServer.closeAllConnections();
          await new Promise<void>((resolve) => httpServer.close(() => resolve()));
          await kernelClient.close().catch(() => {});
          await kernel.close().catch(() => {});
          db.close();
          rmTmpDir(tmpDir);
        },
      };
    }

    it('3.1 routes strictly by capability tags, platform tags, placement & token allowedCapabilities trimming across Kernel & Dispatcher', async () => {
      const tokLinux = 'tok-linux-gpu';
      const tokMac = 'tok-mac-companion';
      const tokTrimmed = 'tok-scoped-trimmed';

      let runnable: RunnableActorCandidate[] = [];
      const completedActors = new Set<string>();
      const harness = await startRoutingHarness({
        prefix: 'leaf-i3519-caps-',
        nodeTokens: [
          { nodeId: 'node-linux-gpu', tokenSha256: hashTokenSha256(tokLinux), allowedPlacement: 'server' },
          {
            nodeId: 'node-mac-arm64',
            tokenSha256: hashTokenSha256(tokMac),
            allowedPlacement: 'desktop',
            allowedCapabilities: ['macos-arm64', 'xcode'],
          },
          {
            nodeId: 'node-scoped-trimmed',
            tokenSha256: hashTokenSha256(tokTrimmed),
            allowedPlacement: 'server',
            allowedCapabilities: ['docker'], // Explicitly denies unauthorized `gpu.cuda` self-claim!
          },
        ],
        listRunnable: () => runnable.filter((c) => !completedActors.has(c.actorId)),
        onTurnResult: (res) => {
          if (res.actorId && res.outcome === 'ok') completedActors.add(res.actorId);
        },
      });

      const assignedToNode = new Map<string, string[]>();
      const recordTurn = (nodeId: string) => async (turn: TurnAssignFrame) => {
        const list = assignedToNode.get(nodeId) ?? [];
        list.push(turn.actorId ?? turn.turnId);
        assignedToNode.set(nodeId, list);
        return { outcome: 'ok' as const, outputSha256: computeSha256(turn.turnId) };
      };

      const linuxNode = new LeafNodeClient({
        nodeId: 'node-linux-gpu',
        url: harness.wsUrl,
        authToken: tokLinux,
        os: 'linux',
        arch: 'x64',
        placement: 'server',
        transportMode: 'remote-cas',
        capabilities: ['docker', 'gpu.cuda'],
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: recordTurn('node-linux-gpu'),
      });

      const macNode = new LeafNodeClient({
        nodeId: 'node-mac-arm64',
        url: harness.wsUrl,
        authToken: tokMac,
        os: 'darwin',
        arch: 'arm64',
        placement: 'desktop',
        transportMode: 'remote-cas',
        capabilities: ['macos-arm64', 'xcode'],
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: recordTurn('node-mac-arm64'),
      });

      const trimmedNode = new LeafNodeClient({
        nodeId: 'node-scoped-trimmed',
        url: harness.wsUrl,
        authToken: tokTrimmed,
        os: 'linux',
        arch: 'x64',
        placement: 'server',
        transportMode: 'remote-cas',
        // Attempts to escalate by advertising `gpu.cuda` in hello & heartbeat -> must be stripped to `['docker']`
        capabilities: ['docker', 'gpu.cuda'],
        runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        onTurn: recordTurn('node-scoped-trimmed'),
      });

      try {
        await harness.upsertActors([
          'actor-needs-cuda',
          'actor-needs-mac-build',
          'actor-needs-linux-arm64',
        ]);
        await Promise.all([linuxNode.connect(3_000), macNode.connect(3_000), trimmedNode.connect(3_000)]);
        await trimmedNode.flushHeartbeat({ includeManifest: true, immediate: true });
        await harness.nodeBridge.whenIdle();

        // 1. Verify auth-scope capability trimming in both WSS live state and Kernel.NodeRegistry
        assert.deepEqual(harness.nodeBridge.getNode('node-scoped-trimmed')?.capabilities, ['docker']);
        const kNodes = await harness.kernelClient.request<NodeListResponse>({ op: 'node.list' });
        assert.deepEqual(
          kNodes.nodes.find((n) => n.nodeId === 'node-scoped-trimmed')?.capabilities,
          ['docker'],
        );

        // 3. Verify GatewayNodeTurnDispatcher routes heterogeneous capability & platform-tag turns without misrouting
        const dummyManifest = computeSha256('remote-input-manifest');
        runnable = [
          {
            actorId: 'actor-needs-cuda',
            kind: 'worker',
            model: 'codex/gpt-5',
            requiredCapabilities: ['gpu.cuda'],
            inputManifestSha256: dummyManifest,
          },
          {
            actorId: 'actor-needs-mac-build',
            kind: 'worker',
            model: 'codex/gpt-5',
            requiredCapabilities: ['xcode', 'macos-arm64'],
            inputManifestSha256: dummyManifest,
          },
          {
            actorId: 'actor-needs-linux-arm64', // No linux/arm64 node online -> must remain unscheduled
            kind: 'worker',
            model: 'codex/gpt-5',
            requiredCapabilities: ['platform:linux/arm64'],
            inputManifestSha256: dummyManifest,
          },
        ];

        const dispatchedCount = await harness.dispatcher.tickOnce();
        assert.equal(dispatchedCount, 2, 'Only the 2 capability-matched actors may be dispatched');
        await waitFor(() => completedActors.has('actor-needs-cuda') && completedActors.has('actor-needs-mac-build'));

        assert.deepEqual(assignedToNode.get('node-linux-gpu'), ['actor-needs-cuda']);
        assert.deepEqual(assignedToNode.get('node-mac-arm64'), ['actor-needs-mac-build']);
        assert.equal(assignedToNode.get('node-scoped-trimmed'), undefined);
        assert.equal(completedActors.has('actor-needs-linux-arm64'), false);
      } finally {
        await Promise.all([linuxNode.close(), macNode.close(), trimmedNode.close()].map((p) => p.catch(() => {})));
        await harness.close();
      }
    });

    it('3.2 queues burst turns when capable node slots are full without spilling onto idle incapable nodes, then drains cleanly', async () => {
      const tokGpu = 'tok-gpu-cap2';
      const tokGeneric = 'tok-generic-cap8';

      const dummyManifest = computeSha256('queue-manifest');
      const allActors: RunnableActorCandidate[] = Array.from({ length: 5 }, (_, idx) => ({
        actorId: `worker-gpu-queue-${idx + 1}`,
        kind: 'worker',
        model: 'codex/gpt-5',
        requiredCapabilities: ['gpu.cuda'],
        inputManifestSha256: dummyManifest,
      }));
      const finishedActors = new Set<string>();

      const harness = await startRoutingHarness({
        prefix: 'leaf-i3519-queue-',
        nodeTokens: [
          { nodeId: 'node-gpu-cap2', tokenSha256: hashTokenSha256(tokGpu) },
          { nodeId: 'node-generic-cap8', tokenSha256: hashTokenSha256(tokGeneric) },
        ],
        listRunnable: () => allActors.filter((a) => !finishedActors.has(a.actorId)),
        onTurnResult: (res) => {
          if (res.actorId && res.outcome === 'ok') finishedActors.add(res.actorId);
        },
      });

      const inFlightGates = new Map<string, ReturnType<typeof createDeferred<void>>>();
      const gpuExecuted: string[] = [];
      let genericExecuted = 0;
      let maxConcurrentOnGpu = 0;
      let currentOnGpu = 0;

      const gpuNode = new LeafNodeClient({
        nodeId: 'node-gpu-cap2',
        url: harness.wsUrl,
        authToken: tokGpu,
        transportMode: 'remote-cas',
        capabilities: ['gpu.cuda'],
        heartbeatIntervalMs: 5_000,
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async (turn) => {
          const actorId = turn.actorId ?? turn.turnId;
          gpuExecuted.push(actorId);
          currentOnGpu += 1;
          maxConcurrentOnGpu = Math.max(maxConcurrentOnGpu, currentOnGpu);
          const gate = createDeferred<void>();
          inFlightGates.set(actorId, gate);
          try {
            await gate.promise;
            return { outcome: 'ok', outputSha256: computeSha256(turn.turnId) };
          } finally {
            currentOnGpu -= 1;
          }
        },
      });

      const genericNode = new LeafNodeClient({
        nodeId: 'node-generic-cap8',
        url: harness.wsUrl,
        authToken: tokGeneric,
        transportMode: 'remote-cas',
        capabilities: ['docker'], // Lacks `gpu.cuda` despite 8 available slots
        heartbeatIntervalMs: 5_000,
        runtimes: [{ agentType: 'codex', maxConcurrency: 8, availableConcurrency: 8, health: 'healthy' }],
        onTurn: async () => {
          genericExecuted += 1;
          return { outcome: 'ok' };
        },
      });

      try {
        await harness.upsertActors(allActors.map((a) => a.actorId));
        await Promise.all([gpuNode.connect(3_000), genericNode.connect(3_000)]);
        await harness.nodeBridge.whenIdle();

        // Wave 1: 5 GPU actors runnable, only 2 GPU slots exist -> exactly 2 dispatched, 3 queued, 0 spilled to generic
        assert.equal(await harness.dispatcher.tickOnce(), 2);
        await waitFor(() => inFlightGates.size === 2);
        assert.equal(await harness.dispatcher.tickOnce(), 0, 'Full-slot node must queue remaining 3 actors without over-dispatch');
        assert.equal(genericExecuted, 0, 'Incapable node with 8 free slots must receive 0 GPU turns');
        assert.equal(maxConcurrentOnGpu, 2);

        // Complete first 2 turns and flush heartbeat to advertise freed slots -> Wave 2 dispatches next 2 actors
        for (const gate of [...inFlightGates.values()]) gate.resolve();
        await waitFor(() => finishedActors.size === 2);
        await gpuNode.flushHeartbeat({ immediate: true });
        await harness.nodeBridge.whenIdle('node-gpu-cap2');

        assert.equal(await harness.dispatcher.tickOnce(), 2);
        await waitFor(() => inFlightGates.size === 4);
        assert.equal(maxConcurrentOnGpu, 2);

        // Complete Wave 2 -> Wave 3 drains final 5th queued actor
        for (const [actorId, gate] of inFlightGates.entries()) {
          if (!finishedActors.has(actorId)) gate.resolve();
        }
        await waitFor(() => finishedActors.size === 4);
        await gpuNode.flushHeartbeat({ immediate: true });
        await harness.nodeBridge.whenIdle('node-gpu-cap2');

        assert.equal(await harness.dispatcher.tickOnce(), 1);
        await waitFor(() => inFlightGates.size === 5);
        for (const gate of inFlightGates.values()) gate.resolve();
        await waitFor(() => finishedActors.size === 5);

        assert.equal(genericExecuted, 0);
        assert.equal(maxConcurrentOnGpu, 2);
        assert.equal(new Set(gpuExecuted).size, 5);
      } finally {
        for (const gate of inFlightGates.values()) gate.resolve();
        await Promise.all([gpuNode.close(), genericNode.close()].map((p) => p.catch(() => {})));
        await harness.close();
      }
    });

    it('reclaims missing remote turns at socket replacement and keeps only confirmed epochs', async () => {
      const nodeId = 'node-replacement';
      const authToken = 'replacement-token';
      const actors = ['worker-left', 'worker-right'];
      const work = actors.map((actorId) => ({
        actorId, kind: 'worker', model: 'codex/gpt-5', inputManifestSha256: computeSha256(actorId),
      }));
      let runnable = work;
      const harness = await startRoutingHarness({
        prefix: 'leaf-replacement-',
        nodeTokens: [{ nodeId, tokenSha256: hashTokenSha256(authToken) }],
        listRunnable: () => runnable,
      });
      const { dispatcher, kernel, nodeBridge, wsUrl } = harness;
      const runtimes = [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' as const }];
      const gate = createDeferred<void>();
      const clientOptions = {
        nodeId, authToken, url: wsUrl, transportMode: 'remote-cas' as const, runtimes,
        onTurn: async () => { await gate.promise; return { outcome: 'cancelled' as const }; },
      };
      const original = new LeafNodeClient(clientOptions);
      const fresh = new LeafNodeClient(clientOptions);
      let replacement: TransportConnection | undefined;
      try {
        await harness.upsertActors(actors);
        await original.connect(3_000);
        original.disableReconnect();
        dispatcher.start();
        await waitFor(() => original.getActiveTurnCount() === 2);
        runnable = [];
        const [lost, live] = actors.map((id) => dispatcher.getActiveActorTurn(id)!.turnId);
        const tokens = original.getActiveLeaseTokens();
        const stale = { ...tokens.find((tok) => tok.turnId === lost)!, leaseEpoch: 99 };
        const survivor = tokens.find((tok) => tok.turnId === live)!;
        for (const actor of actors) assert.ok(kernel.scheduler.getActiveTurn(actor));

        // Replace the open socket before its close reaches the gateway. One
        // turn ID is still present, but the current assignment is absent.
        replacement = await openNode24WebSocket(wsUrl, { authToken });
        const hello = createDeferred<ControlHelloAckFrame>();
        replacement.onMessage((wire) => {
          const frame = decodeFrame(wire);
          if (frame.type === 'control.hello_ack') hello.resolve(frame);
        });
        replacement.send(encodeFrame({
          type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId, os: 'darwin', arch: 'arm64',
          transportMode: 'remote-cas', runtimes, activeLeases: [stale, survivor], ts: Date.now(),
        }));
        const ack = await withTimeoutPromise(hello.promise, 3_000, 'replacement handshake');
        assert.deepEqual(ack.reconciledLeases, [
          { turnId: lost, leaseEpoch: stale.leaseEpoch, action: 'cancel_stale', reason: 'stale_epoch' },
          { turnId: live, leaseEpoch: survivor.leaseEpoch, action: 'continue' },
        ]);
        assert.equal(nodeBridge.getTurnLease(lost!)?.cancelReason, 'missing_after_reconnect');
        assert.equal(dispatcher.getMetrics().inFlightGuardedActors, 1);
        await waitFor(() => !kernel.scheduler.getActiveTurn(actors[0]!));
        assert.equal(kernel.scheduler.getActiveTurn(actors[1]!)?.turnId, live);

        // A cold replacement has no active leases. Do not wait for its first
        // heartbeat or for the previous connection's disconnect grace.
        await fresh.connect(3_000);
        assert.equal(nodeBridge.getTurnLease(live!)?.cancelReason, 'missing_after_reconnect');
        assert.equal(dispatcher.getMetrics().inFlightGuardedActors, 0);
        await waitFor(() => !kernel.scheduler.getActiveTurn(actors[1]!));
        runnable = work;
        dispatcher.wake();
        await waitFor(() => fresh.getActiveTurnCount() === 2);
        assert.ok(fresh.getActiveLeaseTokens().every((tok) => tok.turnId !== lost && tok.turnId !== live));
      } finally {
        runnable = [];
        replacement?.close();
        await Promise.all([original.close(), fresh.close()]);
        gate.resolve();
        await harness.close();
      }
    });

    it('3.3 self-heals task & worktree lease state after disconnect (transient reconnect continue vs crashed-node failover re-dispatch)', async () => {
      const tokPrimary = 'tok-heal-primary';
      const tokBackup = 'tok-heal-backup';

      const completedByActor = new Map<string, { nodeId?: string; turnId: string; outcome: string }>();
      let runnable: RunnableActorCandidate[] = [];
      const harness = await startRoutingHarness({
        prefix: 'leaf-i3519-selfheal-',
        nodeTokens: [
          { nodeId: 'node-heal-primary', tokenSha256: hashTokenSha256(tokPrimary) },
          { nodeId: 'node-heal-backup', tokenSha256: hashTokenSha256(tokBackup) },
        ],
        listRunnable: () => runnable.filter((c) => !completedByActor.has(c.actorId)),
        onTurnResult: (res) => {
          if (res.actorId && res.outcome === 'ok') {
            completedByActor.set(res.actorId, {
              nodeId: res.nodeId,
              turnId: res.turnId,
              outcome: res.outcome,
            });
          }
        },
      });

      const primaryProxy = await createTcpProxy(harness.port);
      const continueTurnStarted = createDeferred<string>();
      const continueTurnGate = createDeferred<void>();
      const crashTurnStarted = createDeferred<string>();
      let crashPrimaryHold = true;
      const executedHistory: Array<{ actorId: string; nodeId: string; turnId: string }> = [];

      let primaryClient: LeafNodeClient | null = new LeafNodeClient({
        nodeId: 'node-heal-primary',
        url: primaryProxy.url,
        authToken: tokPrimary,
        reconnectBaseMs: 20,
        heartbeatIntervalMs: 5_000,
        capabilities: ['gpu.cuda'],
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async (turn, signal) => {
          const actorId = turn.actorId ?? '';
          executedHistory.push({ actorId, nodeId: 'node-heal-primary', turnId: turn.turnId });
          if (actorId === 'actor-heal-continue') {
            continueTurnStarted.resolve(turn.turnId);
            await continueTurnGate.promise;
            return { outcome: 'ok', outputSha256: computeSha256(`continued:${turn.turnId}`) };
          }
          if (actorId === 'actor-heal-failover' && crashPrimaryHold) {
            crashTurnStarted.resolve(turn.turnId);
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
            return { outcome: 'cancelled', error: 'node_crashed' };
          }
          return { outcome: 'ok', outputSha256: computeSha256(turn.turnId) };
        },
      });

      const backupClient = new LeafNodeClient({
        nodeId: 'node-heal-backup',
        url: harness.wsUrl,
        authToken: tokBackup,
        reconnectBaseMs: 20,
        heartbeatIntervalMs: 5_000,
        capabilities: ['gpu.cuda'],
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async (turn) => {
          const actorId = turn.actorId ?? '';
          executedHistory.push({ actorId, nodeId: 'node-heal-backup', turnId: turn.turnId });
          return { outcome: 'ok', outputSha256: computeSha256(`failover:${turn.turnId}`) };
        },
      });

      try {
        await harness.upsertActors(['actor-heal-continue', 'actor-heal-failover']);
        await Promise.all([primaryClient.connect(3_000), backupClient.connect(3_000)]);
        await harness.nodeBridge.whenIdle();

        // -------------------------------------------------------------------
        // Scenario A: Transient network drop -> `grace_disconnected` / `waiting_node` -> no split-brain dispatch -> reconnect `continue`
        // -------------------------------------------------------------------
        const wtContinue = path.join(harness.worktreesDir, 'wt-heal-continue');
        runnable = [
          {
            actorId: 'actor-heal-continue',
            kind: 'worker',
            model: 'codex/gpt-5',
            preferredNodeId: 'node-heal-primary',
            requiredCapabilities: ['gpu.cuda'],
            worktreePath: wtContinue,
            branch: 'leaf/heal-continue',
          },
        ];

        assert.equal(await harness.dispatcher.tickOnce(), 1);
        const turnContinueId = await continueTurnStarted.promise;

        // Cut primary's network while backupClient is online & healthy
        primaryProxy.setAllowed(false);
        primaryProxy.dropAll();

        await waitFor(
          () => harness.nodeBridge.getTurnLease(turnContinueId)?.state === 'grace_disconnected',
          3_000,
        );
        await harness.nodeBridge.whenIdle('node-heal-primary');

        // Verify Kernel worktree lease transitioned to `waiting_node` (protecting the worktree!)
        const waitingLeases = await harness.kernelClient.request<WorktreeLeaseListResponse>({
          op: 'worktree_lease.list',
          actorId: 'actor-heal-continue',
          activeOnly: true,
        });
        assert.equal(waitingLeases.leases.length, 1);
        assert.equal(waitingLeases.leases[0]!.status, 'waiting_node');

        // Ticking dispatcher during grace window MUST NOT double-dispatch `actor-heal-continue` to backupClient
        assert.equal(await harness.dispatcher.tickOnce(), 0);
        assert.equal(executedHistory.filter((h) => h.actorId === 'actor-heal-continue').length, 1);

        // Restore network -> primary reconnects, reconciles `continue`, worktree lease returns to `active`, turn completes
        primaryProxy.setAllowed(true);
        await waitFor(
          () =>
            primaryClient!.isConnected() &&
            harness.nodeBridge.getTurnLease(turnContinueId)?.state === 'connected',
          4_000,
        );
        await harness.nodeBridge.whenIdle('node-heal-primary');

        const resumedLeases = await harness.kernelClient.request<WorktreeLeaseListResponse>({
          op: 'worktree_lease.list',
          actorId: 'actor-heal-continue',
          activeOnly: true,
        });
        assert.equal(resumedLeases.leases[0]!.status, 'active');

        continueTurnGate.resolve();
        await waitFor(() => completedByActor.has('actor-heal-continue'));
        assert.equal(completedByActor.get('actor-heal-continue')?.nodeId, 'node-heal-primary');
        assert.equal(completedByActor.get('actor-heal-continue')?.turnId, turnContinueId);

        // -------------------------------------------------------------------
        // Scenario B: Node crash losing in-flight turn (`activeLeases: []` / shutdown) -> orphaned lease released & failover re-dispatch
        // -------------------------------------------------------------------
        const wtFailover = path.join(harness.worktreesDir, 'wt-heal-failover');
        runnable = [
          {
            actorId: 'actor-heal-failover',
            kind: 'worker',
            model: 'codex/gpt-5',
            requiredCapabilities: ['gpu.cuda'],
            worktreePath: wtFailover,
            branch: 'leaf/heal-failover',
          },
        ];

        // Temporarily drain backupClient so initial dispatch deterministically lands on `node-heal-primary`
        backupClient.setDraining(true, 'hold_for_primary_assignment');
        await backupClient.flushHeartbeat({ immediate: true });
        await harness.nodeBridge.whenIdle('node-heal-backup');

        assert.equal(await harness.dispatcher.tickOnce(), 1);
        const crashedTurnId = await crashTurnStarted.promise;

        // Undrain backupClient so it is ready to take failover work once primary's lost turn is reconciled
        backupClient.setDraining(false);
        await backupClient.flushHeartbeat({ immediate: true });
        await harness.nodeBridge.whenIdle('node-heal-backup');

        // Simulate `node-heal-primary` process crash & cold restart with empty `activeLeases: []` (then going offline/draining)
        primaryProxy.dropAll();
        await primaryClient.close();
        primaryClient = null;
        crashPrimaryHold = false;

        const restartedPrimary = new LeafNodeClient({
          nodeId: 'node-heal-primary',
          url: primaryProxy.url,
          authToken: tokPrimary,
          status: 'draining', // Restarted in draining maintenance mode with activeLeases: []
          capabilities: ['gpu.cuda'],
          runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
          onTurn: async () => ({ outcome: 'ok' }),
        });

        try {
          await restartedPrimary.connect(3_000);
          await harness.nodeBridge.whenIdle('node-heal-primary');

          // Reconnecting with `activeLeases: []` immediately cancels `crashedTurnId` (`missing_after_reconnect`)
          // and releases the orphaned worktree lease in Kernel `worktree_lease.reconcile_node`!
          await waitFor(
            () => harness.nodeBridge.getTurnLease(crashedTurnId)?.state === 'cancelled',
            3_000,
          );
          assert.equal(
            harness.nodeBridge.getTurnLease(crashedTurnId)?.cancelReason,
            'missing_after_reconnect',
          );

          const postCrashLeases = await harness.kernelClient.request<WorktreeLeaseListResponse>({
            op: 'worktree_lease.list',
            actorId: 'actor-heal-failover',
            activeOnly: true,
          });
          assert.equal(postCrashLeases.leases.length, 0, 'Crashed turn worktree lease must be released upon empty-lease reconcile');

          // Wait past short backoff (15ms) and tick dispatcher -> automatically re-dispatches `actor-heal-failover` to `node-heal-backup`!
          await sleep(30);
          await waitFor(async () => {
            await harness.dispatcher.tickOnce();
            return completedByActor.has('actor-heal-failover');
          }, 4_000);

          assert.equal(completedByActor.get('actor-heal-failover')?.nodeId, 'node-heal-backup');
          assert.notEqual(completedByActor.get('actor-heal-failover')?.turnId, crashedTurnId);
        } finally {
          await restartedPrimary.close().catch(() => {});
        }
      } finally {
        continueTurnGate.resolve();
        if (primaryClient) await primaryClient.close().catch(() => {});
        await backupClient.close().catch(() => {});
        await primaryProxy.close().catch(() => {});
        await harness.close();
      }
    });
  });
});
