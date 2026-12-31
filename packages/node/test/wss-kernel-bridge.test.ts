import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { GatewayServer } from '../../gateway/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { resolveIpcEndpoint } from '../../platform/src/ipc-endpoint.ts';
import {
  ControlPlaneWssServer,
  GatewayNodeWssBridge,
  LazyKernelUdsRpcClient,
  LeafNodeClient,
  NodeWssClient,
  ProtocolValidationError,
  createCombinedNodeAuthenticator,
  decodeFrame,
  encodeFrame,
  loadNodeTokensFromEnv,
  runNodeCli,
  validateFrame,
  type ControlHelloAckFrame,
  type NodeProtocolFrame,
  type NodeRuntimeCapability,
  type TurnAckFrame,
  type TurnAssignFrame,
  type TurnCompleteFrame,
} from '../src/index.ts';
import { openNode24WebSocket } from '../src/rfc6455.ts';
import { createDeferred } from './helpers/async.ts';
import { createTcpProxy, createTcpProxy as createSwitchableTcpProxy, makeScope, rawHttpUpgrade } from './helpers/wss.ts';

function hashTokenSha256(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

interface RealStack {
  tmpDir: string;
  db: KernelDb;
  kernel: KernelServer;
  kernelClient: KernelClient;
  gateway: GatewayServer;
  gwPort: number;
  gwUrl: string;
  wsUrl: string;
  close(): Promise<void>;
}

async function startRealStack(opts: { env?: NodeJS.ProcessEnv; nodeTokens?: Record<string, string> } = {}): Promise<RealStack> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3519-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const socketPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;

  const kernelEnv = opts.env ?? {};
  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, {
    socketPath,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
    idleSweepIntervalMs: 0,
    env: kernelEnv,
  });
  await kernel.start();

  const kernelClient = new KernelClient(socketPath, { env: kernelEnv });
  await kernelClient.connect();

  const gateway = new GatewayServer({
    host: '127.0.0.1',
    port: 0,
    stateDbPath: dbPath,
    tracesDir,
    socketPath,
    requireAuth: false,
    autoDiscoverPlugins: false,
    ssePollMs: 50,
    sseHeartbeatMs: 5000,
    env: opts.env ?? {},
    nodeTokens: opts.nodeTokens,
  });
  const addr = await gateway.start();

  return {
    tmpDir,
    db,
    kernel,
    kernelClient,
    gateway,
    gwPort: addr.port,
    gwUrl: addr.url,
    wsUrl: `ws://127.0.0.1:${addr.port}/ws/node`,
    async close() {
      await gateway.close();
      await kernelClient.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

interface RealKernelEnv {
  tmpDir: string;
  dbPath: string;
  tracesDir: string;
  socketPath: string;
  db: KernelDb;
  kernel: KernelServer;
  kernelClient: KernelClient;
  startGateway(opts?: { nodeTokens?: Record<string, string>; onTurnComplete?: (f: TurnCompleteFrame, nodeId: string) => void }): Promise<{ gateway: GatewayServer; port: number; wsUrl: string }>;
  close(): Promise<void>;
}

async function startRealKernelEnv(): Promise<RealKernelEnv> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3519-hard-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const socketPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;

  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, {
    socketPath,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
    idleSweepIntervalMs: 0,
    env: {},
  });
  await kernel.start();

  const kernelClient = new KernelClient(socketPath, { env: {} });
  await kernelClient.connect();

  return {
    tmpDir, dbPath, tracesDir, socketPath, db, kernel, kernelClient,
    async startGateway(opts = {}) {
      const gateway = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        requireAuth: false,
        autoDiscoverPlugins: false,
        ssePollMs: 50,
        sseHeartbeatMs: 5000,
        env: {},
        nodeTokens: opts.nodeTokens,
      });
      const addr = await gateway.start();
      return { gateway, port: addr.port, wsUrl: `ws://127.0.0.1:${addr.port}/ws/node` };
    },
    async close() {
      await kernelClient.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('Gateway /ws/node <-> Kernel.NodeRegistry real E2E bridge', () => {
  it('1. fail-closed 401 on missing/unconfigured/invalid tokens and rejects nodeId spoofing', async () => {
    // (a) Unconfigured Gateway (no LEAF_NODE_TOKENS_*): /ws/node MUST fail-closed 401 without breaking HTTP or 404 upgrades
    const unconfigured = await startRealStack({ env: {} });
    try {
      const ws401 = (await rawHttpUpgrade(unconfigured.gwPort, '/ws/node', { Authorization: 'Bearer anything' })).raw;
      assert.match(ws401, /^HTTP\/1\.1 401 Unauthorized\r\n/);

      const unknown404 = (await rawHttpUpgrade(unconfigured.gwPort, '/api/unknown-ws')).raw;
      assert.match(unknown404, /^HTTP\/1\.1 404 Not Found\r\n/);

      const health = await fetch(`${unconfigured.gwUrl}/healthz`);
      assert.equal(health.status, 200);
    } finally {
      await unconfigured.close();
    }

    // (b) Configured via LEAF_NODE_TOKENS_JSON (sha256) + LEAF_NODE_TOKENS_FILE ({ token, allowedNodeId })
    const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3519-tok-'));
    const tokensFile = path.join(tokenDir, 'node-tokens.json');
    const secretA = 'super-secret-node-a-token';
    const secretB = 'super-secret-node-b-token';
    fs.writeFileSync(tokensFile, JSON.stringify([{ allowedNodeId: 'node-b', token: secretB }]), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tokensFile, 0o600);

    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_TOKENS_JSON: JSON.stringify([{ nodeId: 'node-a', tokenSha256: hashTokenSha256(secretA) }]),
      LEAF_NODE_TOKENS_FILE: tokensFile,
    };
    assert.equal(loadNodeTokensFromEnv(env).length, 2);

    const stack = await startRealStack({ env });
    try {
      // Missing Bearer header -> 401
      const noAuth = (await rawHttpUpgrade(stack.gwPort, '/ws/node')).raw;
      assert.match(noAuth, /^HTTP\/1\.1 401 Unauthorized\r\n/);

      // Invalid Bearer token -> 401
      const badAuth = (await rawHttpUpgrade(stack.gwPort, '/ws/node', { Authorization: 'Bearer wrong-token' })).raw;
      assert.match(badAuth, /^HTTP\/1\.1 401 Unauthorized\r\n/);

      // Valid token for node-a, but client spoofs nodeId='node-b' -> protocol.error(NODE_ID_MISMATCH) + close
      const spoofErrorSeen = createDeferred<string>();
      const spoofDisconnected = createDeferred<string>();
      const spoofClient = new NodeWssClient({
        nodeId: 'node-b',
        url: stack.wsUrl,
        authToken: secretA,
        reconnectBaseMs: 5_000,
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        onDisconnected: (r) => spoofDisconnected.resolve(r),
        onTurn: async () => ({ outcome: 'ok' }),
      });
      spoofClient.onNotify((f) => {
        if (f.type === 'protocol.error') spoofErrorSeen.resolve(f.code);
      });

      const connectPromise = spoofClient.connect(500);
      const errCode = await spoofErrorSeen.promise;
      const closeReason = await spoofDisconnected.promise;
      await spoofClient.close();
      await assert.rejects(() => connectPromise);

      assert.equal(errCode, 'NODE_ID_MISMATCH');
      assert.match(closeReason, /node_id_mismatch/i);

      // Verify neither node-a nor node-b was registered in real Kernel.NodeRegistry
      const list = await stack.kernelClient.request<{ nodes: unknown[]; summary: { totalNodes: number } }>({ op: 'node.list' });
      assert.equal(list.nodes.length, 0);
      assert.equal(list.summary.totalNodes, 0);
    } finally {
      await stack.close();
      fs.rmSync(tokenDir, { recursive: true, force: true });
    }
  });

  it('2 & 3. registers in REAL Kernel.NodeRegistry (via GroupCommitQueue), visible in /api/diagnostics, and propagates dynamic getRuntimes + sendHeartbeatNow(draining) in <50ms', async () => {
    const secret = 'tok-live-node-1';
    const stack = await startRealStack({
      env: { LEAF_NODE_TOKENS_JSON: JSON.stringify([{ nodeId: 'node-live-1', tokenSha256: hashTokenSha256(secret) }]) },
    });

    let liveRuntimes: NodeRuntimeCapability[] = [
      { agentType: 'claude-code', maxConcurrency: 3, availableConcurrency: 3, health: 'healthy' },
      { agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
    ];

    const client = new NodeWssClient({
      nodeId: 'node-live-1',
      url: stack.wsUrl,
      authToken: secret,
      heartbeatIntervalMs: 30_000,
      getRuntimes: () => liveRuntimes,
      onTurn: async () => ({ outcome: 'ok' }),
    });

    try {
      const opsBefore = stack.kernel.getMetrics().groupCommit.totalOps;
      const ack = await client.connect();
      assert.equal(ack.nodeId, 'node-live-1');
      assert.deepEqual(stack.gateway.nodeBridge.connectedNodeIds(), ['node-live-1']);

      // Verified committed via GroupCommitQueue
      const opsAfterRegister = stack.kernel.getMetrics().groupCommit.totalOps;
      assert.ok(opsAfterRegister > opsBefore, `Expected GroupCommitQueue totalOps to increase (${opsBefore} -> ${opsAfterRegister})`);

      // Verified via Kernel RPC node.list
      const listed = await stack.kernelClient.request<{
        nodes: Array<{ nodeId: string; status: string; runtimes: NodeRuntimeCapability[] }>;
        summary: { totalNodes: number; onlineNodes: number; drainingNodes: number };
      }>({ op: 'node.list' });
      assert.equal(listed.summary.totalNodes, 1);
      assert.equal(listed.summary.onlineNodes, 1);
      assert.equal(listed.nodes[0]?.nodeId, 'node-live-1');
      assert.equal(listed.nodes[0]?.status, 'online');
      assert.equal(listed.nodes[0]?.runtimes.length, 2);

      // Verified via live HTTP GET /api/diagnostics
      const diagRes = await fetch(`${stack.gwUrl}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      const diag = (await diagRes.json()) as {
        runner: { nodes: Array<{ nodeId: string }>; nodesSummary: { onlineNodes: number; drainingNodes: number } };
      };
      assert.equal(diag.runner.nodesSummary.onlineNodes, 1);
      assert.equal(diag.runner.nodes.length, 1);
      assert.equal(diag.runner.nodes[0]?.nodeId, 'node-live-1');

      // Mutate dynamic runtimes (e.g. 429/403 degradation) + sendHeartbeatNow('draining') in <50ms!
      liveRuntimes = [
        { agentType: 'claude-code', maxConcurrency: 3, availableConcurrency: 1, health: 'degraded' },
        { agentType: 'codex', maxConcurrency: 2, availableConcurrency: 0, health: 'unavailable' },
      ];
      const t0 = performance.now();
      const acked = await client.sendHeartbeatNow('draining');
      const elapsedMs = performance.now() - t0;
      assert.equal(acked, true);
      assert.ok(elapsedMs < 50, `Expected sendHeartbeatNow('draining') < 50ms, got ${elapsedMs.toFixed(2)}ms`);

      const afterDrain = await stack.kernelClient.request<{
        nodes: Array<{ nodeId: string; status: string; runtimes: NodeRuntimeCapability[] }>;
        summary: { onlineNodes: number; drainingNodes: number };
      }>({ op: 'node.list' });
      assert.equal(afterDrain.summary.onlineNodes, 0);
      assert.equal(afterDrain.summary.drainingNodes, 1);
      assert.equal(afterDrain.nodes[0]?.status, 'draining');
      assert.deepEqual(afterDrain.nodes[0]?.runtimes, liveRuntimes);

      // Diagnostics reflects draining status immediately
      const diagDrainRes = await fetch(`${stack.gwUrl}/api/diagnostics`);
      const diagDrain = (await diagDrainRes.json()) as {
        runner: { nodesSummary: { onlineNodes: number; drainingNodes: number } };
      };
      assert.equal(diagDrain.runner.nodesSummary.drainingNodes, 1);
      assert.equal(diagDrain.runner.nodesSummary.onlineNodes, 0);
    } finally {
      await client.close();
      await stack.close();
    }
  });

  it('3b. guards against double-booking via pendingDispatchCountByAgent when dynamic getRuntimes has 1 slot', async () => {
    const secret = 'tok-race-guard';
    const stack = await startRealStack({ nodeTokens: { 'node-race': secret } });

    const nacks: TurnAckFrame[] = [];
    const nackDeferred = createDeferred<TurnAckFrame>();
    const origOnAck = stack.gateway.nodeBridge.wssServer;
    assert.ok(origOnAck);

    let avail = 1;
    const t1Started = createDeferred<void>();
    const t1Release = createDeferred<void>();
    let startedCount = 0;

    // Track NACKs via a dedicated GatewayNodeWssBridge callback by listening on client notify or bridge lease state
    const client = new NodeWssClient({
      nodeId: 'node-race',
      url: stack.wsUrl,
      authToken: secret,
      getRuntimes: () => [{ agentType: 'claude-code', maxConcurrency: 1, availableConcurrency: avail, health: 'healthy' }],
      onTurn: async (_turn) => {
        startedCount += 1;
        avail -= 1;
        t1Started.resolve();
        try {
          await t1Release.promise;
          return { outcome: 'ok' };
        } finally {
          avail += 1;
        }
      },
    });

    try {
      await client.connect();
      // Dispatch TWO turns synchronously back-to-back BEFORE the first microtask starts onTurn!
      const d1 = stack.gateway.nodeBridge.dispatchTurn('node-race', {
        turnId: 'turn-race-1', agentType: 'claude-code', actionScope: makeScope('first'),
      });
      const d2 = stack.gateway.nodeBridge.dispatchTurn('node-race', {
        turnId: 'turn-race-2', agentType: 'claude-code', actionScope: makeScope('second'),
      });
      assert.equal(d1.ok, true);
      assert.equal(d2.ok, true);

      // Wait for turn 2 to be cancelled via node NACK (no_capacity)
      stack.gateway.nodeBridge.wssServer.leaseMachine.onTransition((ev) => {
        if (ev.turnId === 'turn-race-2' && ev.to === 'cancelled') {
          nacks.push({ type: 'turn.ack', turnId: ev.turnId, leaseEpoch: ev.leaseEpoch, accepted: false, reason: ev.reason, ts: ev.ts });
          nackDeferred.resolve(nacks[0]!);
        }
      });
      if (stack.gateway.nodeBridge.getTurnLease('turn-race-2')?.state === 'cancelled') {
        nackDeferred.resolve({ type: 'turn.ack', turnId: 'turn-race-2', leaseEpoch: 1, accepted: false, reason: 'node_nack:no_capacity', ts: Date.now() });
      }

      await t1Started.promise;
      const nack = await nackDeferred.promise;
      assert.match(nack.reason ?? '', /no_capacity/);
      assert.equal(startedCount, 1);
      assert.equal(client.getPendingDispatchCount('claude-code'), 0);

      t1Release.resolve();
    } finally {
      await client.close();
      await stack.close();
    }
  });

  it('4. forwards extended TurnAssignFrame fields cleanly while rejecting FORBIDDEN_KEYS (accountId, proxyUrl)', async () => {
    const secret = 'tok-assign-fields';
    const stack = await startRealStack({ nodeTokens: { 'node-fields': secret } });

    const receivedTurn = createDeferred<TurnAssignFrame>();
    const completed = createDeferred<TurnCompleteFrame>();
    const client = new NodeWssClient({
      nodeId: 'node-fields',
      url: stack.wsUrl,
      authToken: secret,
      runtimes: [{ agentType: 'claude-code', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async (turn) => {
        receivedTurn.resolve(turn);
        return { outcome: 'ok', outputSha256: 'e'.repeat(64) };
      },
    });
    client.onNotify((f) => {
      if (f.type === 'turn.complete_ack') completed.resolve({ type: 'turn.complete', turnId: f.turnId, leaseEpoch: f.leaseEpoch, outcome: 'ok', ts: f.ts });
    });

    try {
      await client.connect();

      const blobRef = 'a'.repeat(64);
      const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
      const dispatched = stack.gateway.nodeBridge.dispatchTurn('node-fields', {
        turnId: 'turn-ext-1',
        agentType: 'claude-code',
        actionScope: makeScope('verify extended fields'),
        actorId: 'actor-worker-42',
        sessionId: 'sess-xyz-9',
        worktreeLeaseId: 'wl-lease-7',
        worktreePath: '/tmp/wt/actor-42',
        branch: 'feat/i3519',
        blobRefs: [blobRef],
        traceparent,
        telemetry: { queueMs: 7 },
      });
      assert.equal(dispatched.ok, true);

      const got = await receivedTurn.promise;
      assert.equal(got.actorId, 'actor-worker-42');
      assert.equal(got.sessionId, 'sess-xyz-9');
      assert.equal(got.worktreeLeaseId, 'wl-lease-7');
      assert.equal(got.worktreePath, '/tmp/wt/actor-42');
      assert.equal(got.branch, 'feat/i3519');
      assert.deepEqual(got.blobRefs, [blobRef]);
      assert.equal(got.traceparent, traceparent);
      await completed.promise;

      // Protocol round-trip validation of extended TurnAssignFrame & NodeHeartbeatFrame.status
      const hb = decodeFrame(encodeFrame({
        type: 'node.heartbeat', nodeId: 'node-fields', runtimes: [], activeLeases: [], status: 'draining', ts: 123,
      }));
      assert.equal(hb.type === 'node.heartbeat' && hb.status, 'draining');

      // Strictly reject FORBIDDEN_KEYS including accountId and proxyUrl on both wire validation and bridge dispatchTurn
      for (const badKey of ['accountId', 'proxyUrl', 'proxy_url', 'hostId', 'quota', 'rateLimit']) {
        assert.throws(
          () => validateFrame({
            type: 'turn.assign', turnId: 't-bad', leaseEpoch: 1, agentType: 'claude-code',
            actionScope: makeScope('bad'), ts: 1, [badKey]: 'forbidden-val',
          }),
          (err: unknown) => err instanceof ProtocolValidationError && err.code === 'FORBIDDEN_FIELD',
          `validateFrame must reject ${badKey}`,
        );
        assert.throws(
          () => stack.gateway.nodeBridge.dispatchTurn('node-fields', {
            turnId: 't-bad-dispatch', agentType: 'claude-code', actionScope: makeScope('bad'),
            [badKey]: 'forbidden-val',
          } as never),
          (err: unknown) => err instanceof ProtocolValidationError && err.code === 'FORBIDDEN_FIELD',
          `dispatchTurn must reject ${badKey}`,
        );
      }
    } finally {
      await client.close();
      await stack.close();
    }
  });

  it('5. abrupt WSS disconnect marks node offline + worktree lease waiting_node (90s grace), and reconnect reconciles cleanly', async () => {
    const secret = 'tok-grace-node';
    const stack = await startRealStack({ nodeTokens: { 'node-grace': secret } });
    const proxy = await createTcpProxy(stack.gwPort);

    const turnStarted = createDeferred<void>();
    const releaseTurn = createDeferred<void>();
    const reconnectAck = createDeferred<ControlHelloAckFrame>();
    const completeAck = createDeferred<void>();
    const disconnectObserved = createDeferred<void>();
    let connectCount = 0;
    let execCount = 0;

    // Hook disconnect transition on bridge leaseMachine to wait deterministically without polling
    stack.gateway.nodeBridge.wssServer.leaseMachine.onTransition((ev) => {
      if (ev.turnId === 'turn-wt-1' && ev.to === 'grace_disconnected') disconnectObserved.resolve();
    });

    const client = new NodeWssClient({
      nodeId: 'node-grace',
      url: proxy.url,
      authToken: secret,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      runtimes: [{ agentType: 'claude-code', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onConnected: (ack) => { connectCount += 1; if (connectCount === 2) reconnectAck.resolve(ack); },
      onTurn: async () => {
        execCount += 1;
        turnStarted.resolve();
        await releaseTurn.promise;
        return { outcome: 'ok', outputSha256: 'f'.repeat(64) };
      },
    });
    client.onNotify((f) => {
      if (f.type === 'turn.complete_ack' && f.turnId === 'turn-wt-1') completeAck.resolve();
    });

    try {
      await client.connect();

      // Acquire a REAL worktree lease in Kernel.NodeRegistry for node-grace / turn-wt-1 (short initial TTL to verify 90s grace extension!)
      const leaseRes = await stack.kernelClient.request<{
        ok: true; lease: { leaseId: string; status: string; leaseEpoch: number; expiresAt: number };
      }>({
        op: 'worktree_lease.acquire',
        nodeId: 'node-grace',
        actorId: 'actor-grace-1',
        turnId: 'turn-wt-1',
        worktreePath: '/work/wt/grace-1',
        branch: 'feat/grace',
        ttlMs: 5_000,
      });
      assert.equal(leaseRes.ok, true);
      assert.equal(leaseRes.lease.status, 'active');
      assert.equal(leaseRes.lease.leaseEpoch, 1);

      // Dispatch turn-wt-1 to node-grace
      const dispatched = stack.gateway.nodeBridge.dispatchTurn('node-grace', {
        turnId: 'turn-wt-1',
        agentType: 'claude-code',
        actionScope: makeScope('survive abrupt tcp drop'),
        actorId: 'actor-grace-1',
        worktreeLeaseId: leaseRes.lease.leaseId,
        worktreePath: '/work/wt/grace-1',
        branch: 'feat/grace',
      });
      assert.equal(dispatched.ok, true);
      await turnStarted.promise;

      // Abruptly sever the live TCP socket
      const dropTs = Date.now();
      proxy.setAllowed(false);
      proxy.dropAll();

      await disconnectObserved.promise;
      await stack.gateway.nodeBridge.whenIdle('node-grace');

      // Verify Kernel.NodeRegistry marked node offline AND worktree lease waiting_node with ~90s grace!
      const nodesOffline = await stack.kernelClient.request<{
        nodes: Array<{ nodeId: string; status: string }>;
        summary: { onlineNodes: number; waitingNodeLeases: number; activeWorktreeLeases: number };
      }>({ op: 'node.list' });
      assert.equal(nodesOffline.nodes[0]?.status, 'offline');
      assert.equal(nodesOffline.summary.onlineNodes, 0);
      assert.equal(nodesOffline.summary.waitingNodeLeases, 1);
      assert.equal(nodesOffline.summary.activeWorktreeLeases, 0);

      const waitingLeases = await stack.kernelClient.request<{
        leases: Array<{ leaseId: string; status: string; expiresAt: number }>;
      }>({ op: 'worktree_lease.list', nodeId: 'node-grace' });
      assert.equal(waitingLeases.leases.length, 1);
      assert.equal(waitingLeases.leases[0]?.status, 'waiting_node');
      assert.ok(
        waitingLeases.leases[0]!.expiresAt >= dropTs + 85_000,
        `Expected 90s reconnect grace expiresAt >= ${dropTs + 85_000}, got ${waitingLeases.leases[0]!.expiresAt}`,
      );

      // Restore network: client reconnects carrying activeLeases=[{turnId:'turn-wt-1', leaseEpoch:1}]
      proxy.setAllowed(true);
      const ack2 = await reconnectAck.promise;
      assert.deepEqual(ack2.reconciledLeases, [{ turnId: 'turn-wt-1', leaseEpoch: 1, action: 'continue' }]);

      // Verify Kernel.NodeRegistry reconciled node back to online AND worktree lease back to active!
      const nodesOnline = await stack.kernelClient.request<{
        nodes: Array<{ nodeId: string; status: string }>;
        summary: { onlineNodes: number; waitingNodeLeases: number; activeWorktreeLeases: number };
      }>({ op: 'node.list' });
      assert.equal(nodesOnline.nodes[0]?.status, 'online');
      assert.equal(nodesOnline.summary.onlineNodes, 1);
      assert.equal(nodesOnline.summary.waitingNodeLeases, 0);
      assert.equal(nodesOnline.summary.activeWorktreeLeases, 1);

      const activeLeases = await stack.kernelClient.request<{
        leases: Array<{ leaseId: string; status: string }>;
      }>({ op: 'worktree_lease.list', nodeId: 'node-grace' });
      assert.equal(activeLeases.leases[0]?.status, 'active');

      // Complete turn cleanly with zero duplicate runs
      releaseTurn.resolve();
      await completeAck.promise;
      assert.equal(execCount, 1);
    } finally {
      await client.close();
      await proxy.close();
      await stack.close();
    }
  });

  it('6. supports injectable connectRuntime hook in runNodeCli and clean Gateway shutdown with active WSS sockets', async () => {
    let captured: { nodeId: string; url: string; token?: string; runtimeCount: number; json: boolean } | null = null;
    const code = await runNodeCli(
      ['connect', '--url', 'wss://cp.example/ws/node', '--node-id', 'node-hook-1', '--token', 'tok-123', '--agent', 'claude-code:4', '--json'],
      {
        connectRuntime: async (params) => {
          captured = { nodeId: params.nodeId, url: params.url, token: params.token, runtimeCount: params.runtimes.length, json: params.json };
          return 0;
        },
      },
    );
    assert.equal(code, 0);
    assert.deepEqual(captured, {
      nodeId: 'node-hook-1',
      url: 'wss://cp.example/ws/node',
      token: 'tok-123',
      runtimeCount: 1,
      json: true,
    });

    // Verify malformed LEAF_NODE_TOKENS_JSON and missing LEAF_NODE_TOKENS_FILE fail closed without throwing
    assert.deepEqual(loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_JSON: '{bad-json', LEAF_NODE_TOKENS_FILE: '/nonexistent/tokens.json' }), []);

    // Verify GatewayServer.close() cleanly closes active WSS connections without hanging and cancelTurn aborts active turns
    const secret = 'tok-shutdown';
    const stack = await startRealStack({ nodeTokens: { 'node-shut': secret } });
    const disconnected = createDeferred<string>();
    const turnStarted = createDeferred<void>();
    const turnAborted = createDeferred<void>();
    const client = new NodeWssClient({
      nodeId: 'node-shut',
      url: stack.wsUrl,
      authToken: secret,
      reconnectBaseMs: 10_000,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onDisconnected: (r) => disconnected.resolve(r),
      onTurn: async (_turn, signal) => {
        turnStarted.resolve();
        await new Promise<void>((res) => {
          if (signal.aborted) { turnAborted.resolve(); res(); return; }
          signal.addEventListener('abort', () => { turnAborted.resolve(); res(); });
        });
        return { outcome: 'cancelled' };
      },
    });
    try {
      await client.connect();
      assert.deepEqual(stack.gateway.nodeBridge.connectedNodeIds(), ['node-shut']);
      assert.equal(
        stack.gateway.nodeBridge.dispatchTurn('node-shut', {
          turnId: 'turn-cancel-1', agentType: 'default', actionScope: makeScope('cancel test'),
        }).ok,
        true,
      );
      await turnStarted.promise;
      // Wrong nodeId cannot cancel another node's turn
      assert.equal(stack.gateway.nodeBridge.cancelTurn('other-node', 'turn-cancel-1', 'nope').cancelled, false);
      // Owning nodeId cancels and aborts live turn
      assert.equal(stack.gateway.nodeBridge.cancelTurn('node-shut', 'turn-cancel-1', 'operator_abort').cancelled, true);
      await turnAborted.promise;

      await stack.close();
      await disconnected.promise;
    } finally {
      await client.close();
    }
  });
});

describe('Review P1/P2 Hardening — Zero-Mock Regression Suite', () => {
  it('P1-3a: reused worktree path (Kernel lease_epoch >= 2) survives disconnect + reconnect without stale_epoch cancellation', async () => {
    const kenv = await startRealKernelEnv();
    const secret = 'tok-reused-wt';
    const { gateway, port } = await kenv.startGateway({ nodeTokens: { 'node-wt-reuse': secret } });
    const proxy = await createSwitchableTcpProxy(port);

    const turnStarted = createDeferred<void>();
    const releaseTurn = createDeferred<void>();
    const disconnectObserved = createDeferred<void>();
    const reconnectAck = createDeferred<ControlHelloAckFrame>();
    const completeAck = createDeferred<void>();
    let connectCount = 0;
    let aborted = false;

    gateway.nodeBridge.wssServer.leaseMachine.onTransition((ev) => {
      if (ev.turnId === 'turn-reuse-2' && ev.to === 'grace_disconnected') disconnectObserved.resolve();
    });

    const client = new NodeWssClient({
      nodeId: 'node-wt-reuse',
      url: proxy.url,
      authToken: secret,
      reconnectBaseMs: 20,
      reconnectMaxMs: 50,
      runtimes: [{ agentType: 'claude-code', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onConnected: (ack) => { connectCount += 1; if (connectCount === 2) reconnectAck.resolve(ack); },
      onTurn: async (_turn, signal) => {
        signal.addEventListener('abort', () => { aborted = true; });
        turnStarted.resolve();
        await releaseTurn.promise;
        return { outcome: 'ok', outputSha256: 'a'.repeat(64) };
      },
    });
    client.onNotify((f) => {
      if (f.type === 'turn.complete_ack' && f.turnId === 'turn-reuse-2') completeAck.resolve();
    });

    try {
      await client.connect();

      // Turn 1 acquires & releases /work/wt/shared -> lease_epoch = 1
      const lease1 = await kenv.kernelClient.request<{ ok: true; lease: { leaseId: string; leaseEpoch: number } }>({
        op: 'worktree_lease.acquire',
        nodeId: 'node-wt-reuse',
        actorId: 'actor-reuse',
        turnId: 'turn-reuse-1',
        worktreePath: '/work/wt/shared',
        branch: 'feat/reuse',
      });
      assert.equal(lease1.ok, true);
      assert.equal(lease1.lease.leaseEpoch, 1);
      await kenv.kernelClient.request({ op: 'worktree_lease.release', leaseId: lease1.lease.leaseId, leaseEpoch: 1 });

      // Turn 2 reuses the SAME /work/wt/shared -> Kernel bumps worktree_leases.lease_epoch = 2;
      // Gateway dispatches with Kernel's authoritative leaseEpoch = 2 so reconnect fencing aligns!
      const lease2 = await kenv.kernelClient.request<{ ok: true; lease: { leaseId: string; leaseEpoch: number } }>({
        op: 'worktree_lease.acquire',
        nodeId: 'node-wt-reuse',
        actorId: 'actor-reuse',
        turnId: 'turn-reuse-2',
        worktreePath: '/work/wt/shared',
        branch: 'feat/reuse',
      });
      assert.equal(lease2.ok, true);
      assert.equal(lease2.lease.leaseEpoch, 2);

      const disp = gateway.nodeBridge.dispatchTurn('node-wt-reuse', {
        turnId: 'turn-reuse-2',
        agentType: 'claude-code',
        actionScope: makeScope('reused worktree path reconnect'),
        leaseEpoch: lease2.lease.leaseEpoch,
        worktreeLeaseId: lease2.lease.leaseId,
        worktreePath: '/work/wt/shared',
      });
      assert.equal(disp.ok, true);
      if (disp.ok) assert.equal(disp.lease.leaseEpoch, 2);
      await turnStarted.promise;

      // Sever TCP & wait for Kernel waiting_node transition
      proxy.setAllowed(false);
      proxy.dropAll();
      await disconnectObserved.promise;
      await gateway.nodeBridge.whenIdle('node-wt-reuse');

      // Reconnect: must reconcile as `continue` (NOT `cancel_stale` / `stale_epoch`!)
      proxy.setAllowed(true);
      const ack2 = await reconnectAck.promise;
      assert.deepEqual(ack2.reconciledLeases, [{ turnId: 'turn-reuse-2', leaseEpoch: 2, action: 'continue' }]);
      assert.equal(aborted, false);

      const activeLeases = await kenv.kernelClient.request<{ leases: Array<{ leaseId: string; status: string; leaseEpoch: number }> }>({
        op: 'worktree_lease.list', nodeId: 'node-wt-reuse', activeOnly: true,
      });
      assert.equal(activeLeases.leases.length, 1);
      assert.equal(activeLeases.leases[0]?.status, 'active');
      assert.equal(activeLeases.leases[0]?.leaseEpoch, 2);

      releaseTurn.resolve();
      await completeAck.promise;
      assert.equal(aborted, false);
    } finally {
      await client.close();
      await proxy.close();
      await gateway.close();
      await kenv.close();
    }
  });

  it('P1-3b: Gateway restart against persistent Kernel SQLite preserves running turn (continue) instead of killing via unknown_turn', async () => {
    const kenv = await startRealKernelEnv();
    const secret = 'tok-gw-restart';
    const gw1 = await kenv.startGateway({ nodeTokens: { 'node-restart': secret } });
    const proxy = await createSwitchableTcpProxy(gw1.port);

    const turnStarted = createDeferred<void>();
    const releaseTurn = createDeferred<void>();
    const reconnectAck = createDeferred<ControlHelloAckFrame>();
    const completeAck = createDeferred<void>();
    let connectCount = 0;
    let execCount = 0;
    let aborted = false;

    const client = new NodeWssClient({
      nodeId: 'node-restart',
      url: proxy.url,
      authToken: secret,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      runtimes: [{ agentType: 'claude-code', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onConnected: (ack) => { connectCount += 1; if (connectCount === 2) reconnectAck.resolve(ack); },
      onTurn: async (_turn, signal) => {
        execCount += 1;
        signal.addEventListener('abort', () => { aborted = true; });
        turnStarted.resolve();
        await releaseTurn.promise;
        return { outcome: 'ok', outputSha256: 'b'.repeat(64) };
      },
    });
    client.onNotify((f) => {
      if (f.type === 'turn.complete_ack' && f.turnId === 'turn-persist-1') completeAck.resolve();
    });

    let gw2: { gateway: GatewayServer; port: number; wsUrl: string } | null = null;
    try {
      await client.connect();

      const leaseRes = await kenv.kernelClient.request<{ ok: true; lease: { leaseId: string } }>({
        op: 'worktree_lease.acquire',
        nodeId: 'node-restart',
        actorId: 'actor-persist',
        turnId: 'turn-persist-1',
        worktreePath: '/work/wt/persist-1',
        branch: 'feat/restart',
      });
      assert.equal(leaseRes.ok, true);

      assert.equal(
        gw1.gateway.nodeBridge.dispatchTurn('node-restart', {
          turnId: 'turn-persist-1',
          agentType: 'claude-code',
          actionScope: makeScope('survive gateway restart'),
          worktreeLeaseId: leaseRes.lease.leaseId,
          worktreePath: '/work/wt/persist-1',
        }).ok,
        true,
      );
      await turnStarted.promise;

      // Simulate Gateway restart: shut down Gateway #1 while Kernel SQLite stays alive
      proxy.setAllowed(false);
      proxy.dropAll();
      await gw1.gateway.close();

      // Start fresh Gateway #2 with completely empty in-memory LeaseStateMachine
      gw2 = await kenv.startGateway({ nodeTokens: { 'node-restart': secret } });
      assert.equal(gw2.gateway.nodeBridge.getTurnLease('turn-persist-1'), null);

      proxy.setTargetPort(gw2.port);
      proxy.setAllowed(true);

      const ack2 = await reconnectAck.promise;
      assert.deepEqual(ack2.reconciledLeases, [{ turnId: 'turn-persist-1', leaseEpoch: 1, action: 'continue' }]);
      assert.equal(aborted, false);
      // Gateway #2 adopted the active lease so completion works cleanly
      assert.equal(gw2.gateway.nodeBridge.getTurnLease('turn-persist-1')?.state, 'connected');

      releaseTurn.resolve();
      await completeAck.promise;
      assert.equal(execCount, 1);
      assert.equal(gw2.gateway.nodeBridge.getTurnLease('turn-persist-1')?.state, 'completed');
    } finally {
      await client.close();
      await proxy.close();
      await gw2?.gateway.close();
      await kenv.close();
    }
  });

  it('P1-2 + P2-7: gates dispatchTurn during onBeforeHelloAck, preserves healthy prior connection on failed hello, and sanitizes wire error', async () => {
    const helloEntered = createDeferred<void>();
    const allowHello1 = createDeferred<void>();
    let failNextHello = false;
    const disconnects: string[] = [];
    const loggedErrors: Array<{ context: string; err: unknown }> = [];

    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 30_000,
      onError: (context, err) => loggedErrors.push({ context, err }),
      onNodeDisconnected: (nodeId) => disconnects.push(nodeId),
      onBeforeHelloAck: async () => {
        if (failNextHello) {
          throw new Error('ECONNREFUSED /var/run/leaf/private-kernel.sock SQLITE_BUSY');
        }
        helloEntered.resolve();
        await allowHello1.promise;
      },
    });
    const addr = await server.listen();

    const turnStarted = createDeferred<void>();
    const releaseTurn = createDeferred<void>();
    const turnCompleteAck = createDeferred<void>();

    const client1 = new NodeWssClient({
      nodeId: 'node-gated',
      url: addr.url,
      reconnectBaseMs: 5_000,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => {
        turnStarted.resolve();
        await releaseTurn.promise;
        return { outcome: 'ok' };
      },
    });
    client1.onNotify((f) => {
      if (f.type === 'turn.complete_ack' && f.turnId === 'turn-gate-1') turnCompleteAck.resolve();
    });

    try {
      // Part A: Mid-handshake gating — dispatchTurn MUST NOT race ahead of control.hello_ack
      const connect1 = client1.connect(5_000);
      await helloEntered.promise;
      assert.deepEqual(server.connectedNodeIds(), []);
      const earlyDispatch = server.dispatchTurn({
        turnId: 'turn-early', nodeId: 'node-gated', agentType: 'default', actionScope: makeScope('too early'),
      });
      assert.equal(earlyDispatch.ok, false);
      if (!earlyDispatch.ok) assert.equal(earlyDispatch.reason, 'node_not_connected');

      allowHello1.resolve();
      await connect1;
      assert.deepEqual(server.connectedNodeIds(), ['node-gated']);

      // Start an active turn on healthy client1
      assert.equal(
        server.dispatchTurn({
          turnId: 'turn-gate-1', nodeId: 'node-gated', agentType: 'default', actionScope: makeScope('healthy turn'),
        }).ok,
        true,
      );
      await turnStarted.promise;

      // Part B: Second connection for same nodeId fails onBeforeHelloAck ->
      // MUST NOT close client1, MUST NOT mark node offline / fire onNodeDisconnected, MUST sanitize error on wire!
      failNextHello = true;
      const errFrameSeen = createDeferred<{ code: string; message: string }>();
      const client2Closed = createDeferred<string>();
      const client2 = new NodeWssClient({
        nodeId: 'node-gated',
        url: addr.url,
        reconnectBaseMs: 10_000,
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        onDisconnected: (reason) => client2Closed.resolve(reason),
        onTurn: async () => ({ outcome: 'ok' }),
      });
      client2.onNotify((f) => {
        if (f.type === 'protocol.error') errFrameSeen.resolve({ code: f.code, message: f.message });
      });

      const c2Promise = client2.connect(500);
      const wireErr = await errFrameSeen.promise;
      const closeReason = await client2Closed.promise;
      await client2.close();
      await assert.rejects(() => c2Promise);

      assert.equal(wireErr.code, 'HANDSHAKE_FAILED');
      assert.equal(wireErr.message, 'Handshake failed');
      assert.doesNotMatch(wireErr.message, /private-kernel\.sock|SQLITE_BUSY|ECONNREFUSED/);
      assert.match(closeReason, /handshake_failed/);
      assert.equal(loggedErrors.length, 1);
      assert.match(String(loggedErrors[0]?.err), /private-kernel\.sock/);

      // Prior healthy connection client1 is COMPLETELY intact!
      assert.equal(disconnects.length, 0);
      assert.equal(client1.isConnected(), true);
      assert.deepEqual(server.connectedNodeIds(), ['node-gated']);
      assert.equal(server.getNode('node-gated')?.connected, true);

      releaseTurn.resolve();
      await turnCompleteAck.promise;
      assert.equal(server.getTurnLease('turn-gate-1')?.state, 'completed');
    } finally {
      await client1.close();
      await server.close();
    }
  });

  it('P1-1: superseded socket queued frames (node.heartbeat + node.hello) do not overwrite successor state or kill live socket', async () => {
    const hb1Entered = createDeferred<void>();
    const releaseHb1 = createDeferred<void>();
    const heartbeatCalls: Array<{ status?: string; runtimeCount: number }> = [];

    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 30_000,
      onBeforeHeartbeatAck: async (_node, frame) => {
        heartbeatCalls.push({ status: frame.status, runtimeCount: frame.runtimes.length });
        if (heartbeatCalls.length === 1) {
          hb1Entered.resolve();
          await releaseHb1.promise;
        }
      },
    });
    const addr = await server.listen();

    const ws1 = await openNode24WebSocket(addr.url);
    const ws1HelloAck = createDeferred<ControlHelloAckFrame>();
    const ws1Closed = createDeferred<{ code: number; reason: string }>();
    ws1.onMessage((raw) => {
      const f = decodeFrame(raw);
      if (f.type === 'control.hello_ack') ws1HelloAck.resolve(f);
    });
    ws1.onClose((code, reason) => ws1Closed.resolve({ code, reason }));

    let ws2: Awaited<ReturnType<typeof openNode24WebSocket>> | null = null;
    try {
      // 1. Register ws1
      ws1.send(encodeFrame({
        type: 'node.hello', protocolVersion: 1, nodeId: 'node-sup', os: 'linux', arch: 'x64',
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        activeLeases: [], status: 'online', ts: Date.now(),
      }));
      await ws1HelloAck.promise;

      // 2. Send heartbeat #1 on ws1 (blocks inside onBeforeHeartbeatAck)
      ws1.send(encodeFrame({
        type: 'node.heartbeat', nodeId: 'node-sup',
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        activeLeases: [], status: 'online', ts: Date.now(),
      }));
      await hb1Entered.promise;

      // 3. Queue stale heartbeat #2 (draining, empty runtimes) AND stale node.hello (stale-os) behind hb1 on ws1!
      ws1.send(encodeFrame({
        type: 'node.heartbeat', nodeId: 'node-sup',
        runtimes: [], activeLeases: [], status: 'draining', ts: Date.now(),
      }));
      ws1.send(encodeFrame({
        type: 'node.hello', protocolVersion: 1, nodeId: 'node-sup', os: 'stale-os', arch: 'x64',
        runtimes: [], activeLeases: [], status: 'draining', ts: Date.now(),
      }));

      // 4. Connect successor ws2 for the SAME nodeId -> supersedes ws1 with fresh state
      ws2 = await openNode24WebSocket(addr.url);
      const ws2HelloAck = createDeferred<ControlHelloAckFrame>();
      let ws2ClosedFlag = false;
      ws2.onMessage((raw) => {
        const f = decodeFrame(raw);
        if (f.type === 'control.hello_ack') ws2HelloAck.resolve(f);
      });
      ws2.onClose(() => { ws2ClosedFlag = true; });
      ws2.send(encodeFrame({
        type: 'node.hello', protocolVersion: 1, nodeId: 'node-sup', os: 'fresh-os', arch: 'arm64',
        runtimes: [{ agentType: 'claude-code', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        activeLeases: [], status: 'online', ts: Date.now(),
      }));
      await ws2HelloAck.promise;
      const close1 = await ws1Closed.promise;
      assert.equal(close1.code, 1012);

      // 5. Release ws1's blocked heartbeat #1 so ws1's queued frames drain through connChain
      releaseHb1.resolve();
      // Give microtasks/event loop a couple turns to flush ws1's connChain completely
      await new Promise((r) => setTimeout(r, 30));

      // Verify ws2 is STILL alive, state was NOT overwritten, and stale hb #2 NEVER ran onBeforeHeartbeatAck!
      assert.equal(ws2ClosedFlag, false);
      assert.equal(ws2.isOpen(), true);
      assert.equal(heartbeatCalls.length, 1);
      const liveNode = server.getNode('node-sup');
      assert.equal(liveNode?.connected, true);
      assert.equal(liveNode?.os, 'fresh-os');
      assert.equal(liveNode?.arch, 'arm64');
      assert.equal(liveNode?.status, 'online');
      assert.equal(liveNode?.runtimes[0]?.agentType, 'claude-code');
      assert.equal(liveNode?.runtimes[0]?.maxConcurrency, 4);
    } finally {
      ws1.close(1000, 'done');
      ws2?.close(1000, 'done');
      await server.close();
    }
  });

  it('isolates a timed-out acquisition while preserving the shared Kernel socket', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-queued-'));
    const socketPath = resolveIpcEndpoint({ dataDir: dir, role: 'kernel' }).address;
    const db = openKernelDb(path.join(dir, 'state.db'));
    const kernel = new KernelServer(db, { socketPath, tracesDir: path.join(dir, 'traces'), groupCommitMs: 200 });
    const client = new LazyKernelUdsRpcClient(socketPath, 2_000);
    try {
      await kernel.start();
      const actorId = 'w-queued';
      await client.request({ op: 'actor.upsert', actor: { id: actorId, kind: 'worker', name: 'Queued', status: 'idle' } });
      const acquire = { op: 'turn.acquire', actorId, turnId: 'late', remoteNodeId: 'remote' };
      await Promise.all([
        assert.rejects(client.request(acquire, { timeoutMs: 50 }), /timed out after 50ms/),
        assert.doesNotReject(client.request({ ...acquire, turnId: 'parallel' })),
      ]);
      // The timed-out request may still commit on the server. Verify the shared
      // socket remains usable, then release any late lease before a fresh turn.
      const attempts = db.raw.prepare('SELECT turn_id, lease_epoch, status FROM turn_attempts WHERE actor_id=?').all(actorId) as Array<{ turn_id: string; lease_epoch: number; status: string }>;
      assert.ok(attempts.length >= 1);
      for (const attempt of attempts.filter(row => row.status === 'running')) {
        await client.request({ op: 'turn.release', actorId, turnId: attempt.turn_id, leaseEpoch: attempt.lease_epoch });
      }
      const grant = await client.request<{ ok: boolean; leaseEpoch: number }>({ ...acquire, turnId: 'fresh' });
      assert.equal(grant.ok, true);
      const finalAttempts = db.raw.prepare('SELECT turn_id FROM turn_attempts WHERE actor_id=? AND status=?').all(actorId, 'running') as Array<{ turn_id: string }>;
      assert.deepEqual(finalAttempts.map(row => row.turn_id), ['fresh']);
      await client.request({ op: 'turn.release', actorId, turnId: 'fresh', leaseEpoch: grant.leaseEpoch });
    } finally {
      await client.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('decodes a fragmented UTF-8 frame at the byte limit and resets on malformed frames', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-frames-'));
    const sockPath = path.join(dir, 'kernel.sock');
    const data = '界'.repeat(400_000);
    const frame = JSON.stringify({ id: 'nb-1', ok: true, data });
    const server = net.createServer((sock) => {
      sock.on('data', (chunk) => {
        const { id, op } = JSON.parse(chunk.toString());
        if (op === 'large') {
          const bytes = Buffer.from(frame);
          for (let i = 0; i < bytes.length; i += 8192) sock.write(bytes.subarray(i, i + 8192));
          sock.write('\n');
        } else if (op === 'bad') {
          sock.write('{broken\n');
        } else if (op === 'null') {
          sock.write('null\n');
        } else {
          sock.write(JSON.stringify({ id, ok: true, data: 'pong' }) + '\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const client = new LazyKernelUdsRpcClient(sockPath, 2_000, Buffer.byteLength(frame));
    try {
      assert.equal(await client.request({ op: 'large' }), data);
      await assert.rejects(client.request({ op: 'bad' }), /malformed JSON/);
      await assert.rejects(client.request({ op: 'null' }), /non-object JSON/);
      assert.equal(await client.request({ op: 'ping' }), 'pong');
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-4 + P2-2: LazyKernelUdsRpcClient handles close-during-connect, superseded-socket close, buffer cap, and total timeout', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-uds-race-'));
    const sockPath = path.join(tmpDir, 'mock-kernel.sock');

    let mode: 'normal' | 'overflow_then_ok' | 'hang' = 'normal';
    const serverSockets = new Set<net.Socket>();
    const udsServer = net.createServer((sock) => {
      serverSockets.add(sock);
      sock.on('close', () => serverSockets.delete(sock));
      sock.setEncoding('utf8');
      let buf = '';
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const req = JSON.parse(line) as { id: string; op: string };
            if (mode === 'hang') {
              // Deliberately never respond
            } else if (mode === 'overflow_then_ok' && req.op === 'trigger_overflow') {
              // Write > maxBufferBytes without newline so client destroys sock1 and rejects req1
              sock.write('x'.repeat(8192));
            } else {
              sock.write(`${JSON.stringify({ id: req.id, ok: true, data: { op: req.op, ok: true } })}\n`);
            }
          }
          nl = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>((res) => udsServer.listen(sockPath, () => res()));

    try {
      // (a) Close during connect destroys in-flight socket cleanly without leaking
      const cClose = new LazyKernelUdsRpcClient(sockPath, 1_000);
      const inflightDuringClose = cClose.request({ op: 'ping' });
      const closePromise = cClose.close();
      await assert.rejects(() => inflightDuringClose, /closed/i);
      await closePromise;

      // (b) Buffer cap triggers sock1 destroy; immediate RPC #2 on fresh sock2 is NOT aborted by sock1's delayed close!
      mode = 'overflow_then_ok';
      const cRace = new LazyKernelUdsRpcClient(sockPath, 1_000, 4096);
      try {
        let req2Promise: Promise<{ op: string; ok: boolean }> | null = null;
        await assert.rejects(
          () => cRace.request({ op: 'trigger_overflow' }).catch((err) => {
            // Issue req2 synchronously inside req1's rejection handler (while sock1 close is still pending!)
            req2Promise = cRace.request<{ op: string; ok: boolean }>({ op: 'after_overflow' });
            throw err;
          }),
          /exceeded max buffer/i,
        );
        const res2 = await req2Promise!;
        assert.deepEqual(res2, { op: 'after_overflow', ok: true });
      } finally {
        await cRace.close();
      }

      // (c) Total timeoutMs bounds stalled RPC cleanly
      mode = 'hang';
      const cTimeout = new LazyKernelUdsRpcClient(sockPath, 80);
      try {
        const t0 = Date.now();
        await assert.rejects(() => cTimeout.request({ op: 'stalled_op' }), /timed out after 80ms/);
        assert.ok(Date.now() - t0 < 500);
      } finally {
        await cTimeout.close();
      }
    } finally {
      for (const s of [...serverSockets]) s.destroy();
      await new Promise<void>((res) => udsServer.close(() => res()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P2-1: pre-hello timeout closes idle unbound WS socket with 1008/hello_timeout and clears timer after valid hello', async () => {
    const server = new ControlPlaneWssServer({ helloTimeoutMs: 70 });
    const addr = await server.listen();

    // (a) Idle unbound WS socket -> receives HELLO_TIMEOUT + closes 1008/hello_timeout
    const idleWs = await openNode24WebSocket(addr.url);
    const errSeen = createDeferred<NodeProtocolFrame>();
    const closedSeen = createDeferred<{ code: number; reason: string }>();
    idleWs.onMessage((raw) => errSeen.resolve(decodeFrame(raw)));
    idleWs.onClose((code, reason) => closedSeen.resolve({ code, reason }));

    // (b) Healthy client sends node.hello within timeout -> stays open well past 70ms
    const healthy = new NodeWssClient({
      nodeId: 'node-timely',
      url: addr.url,
      heartbeatIntervalMs: 30_000,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
    });

    try {
      await healthy.connect(1_000);
      const errFrame = await errSeen.promise;
      const closed = await closedSeen.promise;
      assert.equal(errFrame.type, 'protocol.error');
      if (errFrame.type === 'protocol.error') assert.equal(errFrame.code, 'HELLO_TIMEOUT');
      assert.equal(closed.code, 1008);
      assert.equal(closed.reason, 'hello_timeout');

      await new Promise((r) => setTimeout(r, 110));
      assert.equal(healthy.isConnected(), true);
    } finally {
      idleWs.close(1000, 'cleanup');
      await healthy.close();
      await server.close();
    }
  });

  it('P2-3, P2-4, P2-5, P2-6: disconnect RPC dedup+fallback, sendHeartbeatNow seq ordering, sync-path error handling, and token-auth hardening', async () => {
    // P2-3: disconnect does NOT call redundant worktree_lease.mark_waiting_node when node.disconnect succeeds,
    // and DOES call it as fallback when node.disconnect fails.
    const ops1: string[] = [];
    const bridgeOk = new GatewayNodeWssBridge({
      nodeTokens: { 'node-p23': 'tok-p23' },
      kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }) => {
        ops1.push(req.op);
        if (req.op === 'worktree_lease.reconcile_node') return { ok: true, directives: [] } as T;
        return { ok: true } as T;
      },
    });
    const addrOk = await bridgeOk.wssServer.listen();
    const cOk = new NodeWssClient({
      nodeId: 'node-p23', url: addrOk.url, authToken: 'tok-p23', reconnectBaseMs: 10_000,
      runtimes: [], onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      await cOk.connect();
      await cOk.close();
      await new Promise((r) => setTimeout(r, 30));
      await bridgeOk.whenIdle('node-p23');
      assert.equal(ops1.includes('node.disconnect'), true);
      assert.equal(ops1.includes('worktree_lease.mark_waiting_node'), false);
    } finally {
      await bridgeOk.close();
    }

    const ops2: string[] = [];
    const bridgeFallback = new GatewayNodeWssBridge({
      nodeTokens: { 'node-p23-fb': 'tok-p23-fb' },
      onError: () => {},
      kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }) => {
        ops2.push(req.op);
        if (req.op === 'node.disconnect') throw new Error('simulated disconnect rpc failure');
        if (req.op === 'worktree_lease.reconcile_node') return { ok: true, directives: [] } as T;
        return { ok: true } as T;
      },
    });
    const addrFb = await bridgeFallback.wssServer.listen();
    const cFb = new NodeWssClient({
      nodeId: 'node-p23-fb', url: addrFb.url, authToken: 'tok-p23-fb', reconnectBaseMs: 10_000,
      runtimes: [], onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      await cFb.connect();
      await cFb.close();
      await new Promise((r) => setTimeout(r, 30));
      await bridgeFallback.whenIdle('node-p23-fb');
      assert.equal(ops2.includes('node.disconnect'), true);
      assert.equal(ops2.includes('worktree_lease.mark_waiting_node'), true);
    } finally {
      await bridgeFallback.close();
    }

    // P2-4: sendHeartbeatNow('draining') MUST NOT resolve prematurely on an earlier in-flight periodic heartbeat ACK
    const hb1Started = createDeferred<void>();
    const releaseHb1 = createDeferred<void>();
    const releaseHb2 = createDeferred<void>();
    const seenStatuses: Array<string | undefined> = [];
    const srvHb = new ControlPlaneWssServer({
      heartbeatIntervalMs: 30,
      onBeforeHeartbeatAck: async (_node, frame) => {
        seenStatuses.push(frame.status);
        if (seenStatuses.length === 1) {
          hb1Started.resolve();
          await releaseHb1.promise;
        } else if (seenStatuses.length === 2) {
          await releaseHb2.promise;
        }
      },
    });
    const addrHb = await srvHb.listen();
    const cHb = new NodeWssClient({
      nodeId: 'node-p24', url: addrHb.url, heartbeatIntervalMs: 30, status: 'online',
      runtimes: [], onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      await cHb.connect();
      // Wait for periodic heartbeat #1 to be in-flight at server
      await hb1Started.promise;
      let drainingResolved = false;
      const drainingPromise = cHb.sendHeartbeatNow('draining', 2_000).then((ok) => {
        drainingResolved = true;
        return ok;
      });
      // Release ONLY periodic heartbeat #1 -> drainingPromise MUST remain pending!
      releaseHb1.resolve();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(drainingResolved, false, 'sendHeartbeatNow must not resolve from earlier periodic heartbeat ACK');

      // Now release heartbeat #2 (draining) -> drainingPromise resolves true!
      releaseHb2.resolve();
      assert.equal(await drainingPromise, true);
      assert.equal(srvHb.getNode('node-p24')?.status, 'draining');
    } finally {
      await cHb.close();
      await srvHb.close();
    }

    // P2-5 + P2-7: Sync path (!hasAsyncHooks) catches throwing listener without unhandledRejection and sanitizes error
    const syncErrors: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    const srvSync = new ControlPlaneWssServer({
      onError: (_ctx, err) => syncErrors.push(err),
      onNodeRegistered: () => { throw new Error('SECRET_DB_PATH=/tmp/example-workspace/internal/db.sqlite'); },
    });
    const addrSync = await srvSync.listen();
    const syncErrFrame = createDeferred<{ code: string; message: string }>();
    const cSync = new NodeWssClient({
      nodeId: 'node-p25', url: addrSync.url, runtimes: [], onTurn: async () => ({ outcome: 'ok' }),
    });
    cSync.onNotify((f) => {
      if (f.type === 'protocol.error') syncErrFrame.resolve({ code: f.code, message: f.message });
    });
    try {
      await cSync.connect();
      const wireErr = await syncErrFrame.promise;
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0);
      assert.equal(syncErrors.length, 1);
      assert.equal(wireErr.code, 'INTERNAL_ERROR');
      assert.equal(wireErr.message, 'Internal server error');
      assert.doesNotMatch(wireErr.message, /SECRET_DB_PATH|db\.sqlite/);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await cSync.close();
      await srvSync.close();
    }

    // P2-6 / createCombinedNodeAuthenticator validates 32-byte digest at construction time;
    // loadNodeTokensFromEnv fails closed on insecure permissions (0o644), stays quiet & loads on 0o600, and rejects directories.
    assert.throws(
      () => createCombinedNodeAuthenticator({ tokens: [{ nodeId: 'bad', tokenSha256: Buffer.alloc(16) }] }),
      /32-byte Buffer/,
    );
    const tokDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-tok-p26-'));
    const tokFile = path.join(tokDir, 'tokens.json');
    fs.writeFileSync(tokFile, JSON.stringify({ 'node-perm': 'tok-secret' }), 'utf8');
    fs.chmodSync(tokFile, 0o644);
    const origErrWrite = process.stderr.write.bind(process.stderr);
    let capturedStderr = '';
    process.stderr.write = ((c: string | Uint8Array) => {
      capturedStderr += typeof c === 'string' ? c : Buffer.from(c).toString('utf8');
      return true;
    }) as typeof process.stderr.write;
    try {
      if (process.platform !== 'win32') {
        const loadedWorldReadable = loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: tokFile });
        assert.equal(loadedWorldReadable.length, 0);
        assert.match(capturedStderr, /insecure_file_permissions/);

        capturedStderr = '';
        fs.chmodSync(tokFile, 0o600);
        const loadedPrivate = loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: tokFile });
        assert.equal(loadedPrivate.length, 1);
        assert.equal(capturedStderr, '');
      } else {
        const loadedWin = loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: tokFile });
        assert.equal(loadedWin.length, 1);
      }

      // Passing a directory fails closed safely via readRegularFileStrictSync
      const loadedDir = loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: tokDir });
      assert.equal(loadedDir.length, 0);
      assert.match(capturedStderr, /not_a_regular_file|EISDIR|EACCES|EPERM/);
    } finally {
      process.stderr.write = origErrWrite;
      fs.rmSync(tokDir, { recursive: true, force: true });
    }
  });
});

describe('GatewayNodeWssBridge.cancelTurn cross-node lease ownership guard', () => {
  it('[P2-#6] GatewayNodeWssBridge.cancelTurn returns { cancelled: false, reason: node_mismatch, lease } when lease belongs to another node', async () => {
    const bridge = new GatewayNodeWssBridge({
      nodeTokens: { 'node-owner': 'tok-owner' },
    });
    const httpServer = http.createServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    const detach = bridge.attachToHttpServer(httpServer);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', () => r()));
    const port = (httpServer.address() as net.AddressInfo).port;

    let releaseTurn!: () => void;
    const turnStarted = createDeferred<void>();
    const client = new LeafNodeClient({
      nodeId: 'node-owner',
      url: `ws://127.0.0.1:${port}/ws/node`,
      authToken: 'tok-owner',
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async (_frame, signal) => {
        turnStarted.resolve();
        await new Promise<void>((r) => {
          releaseTurn = r;
          signal.addEventListener('abort', () => r(), { once: true });
        });
        return { outcome: signal.aborted ? 'cancelled' : 'ok' };
      },
    });

    try {
      await client.connect(5_000);
      const assigned = bridge.dispatchTurn('node-owner', {
        turnId: 'turn-bridge-mismatch',
        agentType: 'default',
        actionScope: 'env: linux/x64\nws: cwd=/work branch=main base=head\nwrite: src/**\ngoal: test cancelTurn mismatch',
      });
      assert.equal(assigned.ok, true);
      await turnStarted.promise;

      const mismatch = bridge.cancelTurn('node-other', 'turn-bridge-mismatch', 'wrong_node');
      assert.equal(mismatch.cancelled, false);
      if (!mismatch.cancelled) {
        assert.equal(mismatch.reason, 'node_mismatch');
        assert.ok(mismatch.lease);
        assert.equal(mismatch.lease.turnId, 'turn-bridge-mismatch');
        assert.equal(mismatch.lease.nodeId, 'node-owner');
        assert.equal(mismatch.lease.state, 'connected');
      }

      // Lease must still be active and cancellable by owning node
      const validCancel = bridge.cancelTurn('node-owner', 'turn-bridge-mismatch', 'owner_cancel');
      assert.equal(validCancel.cancelled, true);
      releaseTurn();
    } finally {
      await client.close();
      detach();
      await bridge.close();
      await new Promise<void>((r) => httpServer.close(() => r()));
    }
  });
});

describe('node.hello appVersion and nodeSha propagation + legacy backward compatibility', () => {
  it('propagates appVersion and nodeSha from node.hello to Kernel.NodeRegistry while keeping legacy nodes without version fields 100% compatible', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4650-hello-ver-'));
    const dbPath = path.join(tmp, 'state.db');
    const socketPath = resolveIpcEndpoint({ dataDir: tmp, role: 'kernel' }).address;
    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, { socketPath });
    await kernel.start();
    const bridge = new GatewayNodeWssBridge({
      kernelSocketPath: socketPath,
      nodeTokens: { 'node-modern': 'tok-modern', 'node-legacy': 'tok-legacy' },
      heartbeatIntervalMs: 5_000,
    });
    const httpServer = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
    const detach = bridge.attachToHttpServer(httpServer, '/ws/node');
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const port = (httpServer.address() as AddressInfo).port;

    const modernClient = new LeafNodeClient({
      nodeId: 'node-modern',
      url: `ws://127.0.0.1:${port}/ws/node`,
      authToken: 'tok-modern',
      appVersion: '0.1.3',
      nodeSha: '33becac17',
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
    });
    const legacyClient = new LeafNodeClient({
      nodeId: 'node-legacy',
      url: `ws://127.0.0.1:${port}/ws/node`,
      authToken: 'tok-legacy',
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
    });

    try {
      await modernClient.connect(5_000);
      await legacyClient.connect(5_000);
      await bridge.whenIdle('node-modern');
      await bridge.whenIdle('node-legacy');

      assert.equal(bridge.getNode('node-modern')?.appVersion, '0.1.3');
      assert.equal(bridge.getNode('node-modern')?.nodeSha, '33becac17');
      assert.equal(bridge.getNode('node-legacy')?.appVersion, undefined);
      assert.equal(bridge.getNode('node-legacy')?.nodeSha, undefined);

      const modernRow = kdb.raw
        .prepare(`SELECT app_version, node_sha, status FROM nodes WHERE node_id = 'node-modern'`)
        .get() as { app_version: string | null; node_sha: string | null; status: string } | undefined;
      assert.equal(modernRow?.app_version, '0.1.3');
      assert.equal(modernRow?.node_sha, '33becac17');
      assert.equal(modernRow?.status, 'online');

      const legacyRow = kdb.raw
        .prepare(`SELECT app_version, node_sha, status FROM nodes WHERE node_id = 'node-legacy'`)
        .get() as { app_version: string | null; node_sha: string | null; status: string } | undefined;
      assert.equal(legacyRow?.app_version, null);
      assert.equal(legacyRow?.node_sha, null);
      assert.equal(legacyRow?.status, 'online');
    } finally {
      await modernClient.close();
      await legacyClient.close();
      detach();
      await bridge.close();
      await new Promise<void>((r) => httpServer.close(() => r()));
      await kernel.close();
      kdb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('node.hello completing state propagation across Kernel+Gateway restart', () => {
  it('propagates state=completing to Kernel reconcile_node, adopts lease with completing=true on kernel_restart_mid_turn, and keeps genuine cancels already_cancelled', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4997-bridge-'));
    const dbPath = path.join(tmp, 'state.db');
    const socketPath = resolveIpcEndpoint({ dataDir: tmp, role: 'kernel' }).address;
    const pendingRoot = path.join(tmp, 'node-state');
    const kdb = openKernelDb(dbPath);
    let kernel = new KernelServer(kdb, { socketPath });
    await kernel.start();

    const startBridge = async (onTurnComplete?: (frame: { turnId: string; outputSha256?: string }) => void) => {
      const bridge = new GatewayNodeWssBridge({
        kernelSocketPath: socketPath,
        nodeTokens: { 'node-cas': 'tok-cas' },
        heartbeatIntervalMs: 5_000,
        ...(onTurnComplete ? { onTurnComplete } : {}),
      });
      const httpServer = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
      const detach = bridge.attachToHttpServer(httpServer, '/ws/node');
      await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
      const port = (httpServer.address() as AddressInfo).port;
      return { bridge, httpServer, detach, port };
    };

    let srv = await startBridge();
    const proxy = await createSwitchableTcpProxy(srv.port);
    const gateRestart = createDeferred<void>();
    const gateCancel = createDeferred<void>();
    const bothStarted = createDeferred<void>();
    const reconnectAck = createDeferred<ControlHelloAckFrame>();
    const restartDelivered = createDeferred<string>();
    let startedCount = 0;
    let connectCount = 0;
    const directives: LeaseReconcileDirective[] = [];

    const client = new LeafNodeClient({
      nodeId: 'node-cas',
      url: proxy.url,
      authToken: 'tok-cas',
      transportMode: 'remote-cas',
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onReconcileDirective: (d) => { directives.push(d); },
      onConnected: (ack) => {
        connectCount += 1;
        if (connectCount === 2) reconnectAck.resolve(ack);
      },
      onTurn: async (turn) => {
        startedCount += 1;
        if (startedCount === 2) bothStarted.resolve();
        if (turn.turnId === 'turn-i4997-restart') {
          await gateRestart.promise;
          return { outcome: 'ok', outputSha256: 'a'.repeat(64) };
        }
        await gateCancel.promise;
        return { outcome: 'ok', outputSha256: 'b'.repeat(64) };
      },
    });
    client.enableCompletionRecovery(pendingRoot);

    try {
      await client.connect(5_000);
      await srv.bridge.whenIdle('node-cas');

      const now = Date.now();
      kdb.inTransaction(() => {
        for (const [actorId, turnId, attemptId] of [
          ['actor-restart', 'turn-i4997-restart', 'att-restart'],
          ['actor-cancel', 'turn-i4997-cancel', 'att-cancel'],
        ] as const) {
          kdb.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, updated_at) VALUES (?, 'worker', ?, 'running', 'default', ?)`)
            .run(actorId, actorId, now);
          const seq = Number(kdb.raw.prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
             VALUES (?, 'root', 'remote_turn', '{"text":"go"}', 'now', ?, ?)`,
          ).run(actorId, now, now).lastInsertRowid);
          kdb.raw.prepare(
            `INSERT INTO turn_attempts (
               attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
               status, owner_conn_id, had_progress, steps_completed, remote_node_id, started_at, updated_at
             ) VALUES (?, ?, ?, 1, 1, 3, 'running', 'conn:1', 0, 0, 'node-cas', ?, ?)`,
          ).run(attemptId, actorId, turnId, now, now);
          kdb.raw.prepare(
            `INSERT INTO turn_attempt_inbox (actor_id, inbox_seq, attempt_id, attempt_num, status, updated_at)
             VALUES (?, ?, ?, 1, 'running', ?)`,
          ).run(actorId, seq, attemptId, now);
        }
      });

      assert.equal(srv.bridge.dispatchTurn('node-cas', {
        turnId: 'turn-i4997-restart', agentType: 'default', actionScope: makeScope('restart-turn'), actorId: 'actor-restart',
      }).ok, true);
      assert.equal(srv.bridge.dispatchTurn('node-cas', {
        turnId: 'turn-i4997-cancel', agentType: 'default', actionScope: makeScope('cancel-turn'), actorId: 'actor-cancel',
      }).ok, true);
      await bothStarted.promise;

      // Drop transport and tear down BOTH Gateway bridge AND Kernel
      proxy.setAllowed(false);
      proxy.dropAll();
      srv.detach();
      await srv.bridge.close();
      await new Promise<void>((r) => srv.httpServer.close(() => r()));
      await kernel.close();

      // Both turns finish offline and persist pending-turns checkpoints
      gateRestart.resolve();
      gateCancel.resolve();
      const pendingDeadline = Date.now() + 3_000;
      while (client.getPendingCompletionCount() < 2 && Date.now() < pendingDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(client.getPendingCompletionCount(), 2);

      // Restart Kernel: startup recovery marks both running turns as kernel_restart_mid_turn.
      // Then simulate genuine user cancellation on actor-cancel (`owner_stop`).
      kernel = new KernelServer(kdb, { socketPath });
      await kernel.start();
      kdb.raw.prepare(
        `UPDATE turn_attempts SET failure_reason = 'owner_stop', recovery_source = NULL WHERE turn_id = 'turn-i4997-cancel'`,
      ).run();

      // Start fresh Gateway bridge (empty in-memory LeaseStateMachine) and observe delivered completion
      srv = await startBridge((frame) => {
        if (frame.turnId === 'turn-i4997-restart') restartDelivered.resolve(frame.outputSha256 ?? '');
      });
      proxy.setTargetPort(srv.port);
      proxy.setAllowed(true);

      const ack2 = await reconnectAck.promise;
      const byTurn = new Map(ack2.reconciledLeases.map((d) => [d.turnId, d]));
      assert.deepEqual(byTurn.get('turn-i4997-restart'), {
        turnId: 'turn-i4997-restart', leaseEpoch: 1, action: 'continue',
      });
      assert.deepEqual(byTurn.get('turn-i4997-cancel'), {
        turnId: 'turn-i4997-cancel', leaseEpoch: 1, action: 'cancel_stale', reason: 'already_cancelled',
      });
      assert.equal(srv.bridge.getTurnLease('turn-i4997-restart')?.completing, true);

      const deliveredSha = await restartDelivered.promise;
      assert.equal(deliveredSha, 'a'.repeat(64));

      const clearDeadline = Date.now() + 3_000;
      while (client.getPendingCompletionCount() > 0 && Date.now() < clearDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(client.getPendingCompletionCount(), 0);
      assert.equal(directives.some((d) => d.turnId === 'turn-i4997-cancel' && d.reason === 'already_cancelled'), true);
    } finally {
      gateRestart.resolve();
      gateCancel.resolve();
      await client.close();
      await proxy.close();
      srv.detach();
      await srv.bridge.close();
      await new Promise<void>((r) => srv.httpServer.close(() => r()));
      await kernel.close();
      kdb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
