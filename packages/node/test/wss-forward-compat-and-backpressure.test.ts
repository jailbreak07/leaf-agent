import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  ControlPlaneWssServer,
  GatewayNodeTurnDispatcher,
  GatewayNodeWssBridge,
  LazyKernelUdsRpcClient,
  LeafNodeClient,
  PROTOCOL_VERSION,
  ProtocolValidationError,
  Rfc6455ServerConnection,
  assertProtocolHygiene,
  createCombinedNodeAuthenticator,
  decodeFrame,
  encodeFrame,
  loadNodeTokensFromEnv,
  parseClosePayload,
  validateFrame,
  type ControlHelloAckFrame,
  type NodeHeartbeatFrame,
  type NodeHelloFrame,
  type NodeProtocolFrame,
  type RegisteredNodeState,
  type TurnAckFrame,
  type ProtocolErrorFrame,
  type TransportConnection,
  type TurnAssignFrame,
  type TurnProgressFrame,
} from '../src/index.ts';
import { openNode24WebSocket } from '../src/rfc6455.ts';
import { createDeferred } from './helpers/async.ts';
import { createFakeConn, createTcpProxy, makeScope, openRawWs } from './helpers/wss.ts';


function encodeClientWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength;
  const headerLen = (len < 126 ? 2 : len <= 0xffff ? 4 : 10) + 4;
  const out = Buffer.alloc(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  let off = 2;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
    off = 4;
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    off = 10;
  }
  const mask = crypto.randomBytes(4);
  mask.copy(out, off);
  off += 4;
  for (let i = 0; i < len; i += 1) out[off + i] = payload[i]! ^ mask[i & 3]!;
  return out;
}

function readServerWsFrame(buf: Buffer): { opcode: number; payload: Buffer; total: number } | null {
  if (buf.byteLength < 2) return null;
  const opcode = buf[0]! & 0x0f;
  let len = buf[1]! & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.byteLength < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.byteLength < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  if (buf.byteLength < off + len) return null;
  return { opcode, payload: buf.subarray(off, off + len), total: off + len };
}

describe('forward-compatibility protocol & WSS hooks (zero-mock)', () => {
  it('P0-3 (client): forces reconnect on lastAckAt timeout and on lid-close sleep clock jump', async () => {
    let fakeNow = 1_000_000;
    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 200,
      idleTimeoutMs: 0,
    });
    let client: LeafNodeClient | null = null;

    try {
      const addr = await server.listen();

      const disconnectReasons: string[] = [];
      const connectedAcks: ControlHelloAckFrame[] = [];
      const ack2Deferred = createDeferred<ControlHelloAckFrame>();
      const ack3Deferred = createDeferred<ControlHelloAckFrame>();

      client = new LeafNodeClient({
        nodeId: 'node-mac-watchdog',
        url: addr.url,
        heartbeatIntervalMs: 200,
        watchdogIntervalMs: 15,
        reconnectBaseMs: 15,
        reconnectMaxMs: 30,
        now: () => fakeNow,
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        onTurn: async () => ({ outcome: 'ok' }),
        onDisconnected: (reason) => disconnectReasons.push(reason),
        onConnected: (ack) => {
          connectedAcks.push(ack);
          if (connectedAcks.length === 2) ack2Deferred.resolve(ack);
          if (connectedAcks.length === 3) ack3Deferred.resolve(ack);
        },
      });

      const ack1 = await client.connect();
      assert.equal(connectedAcks.length, 1);

      // 1. Ack timeout (> 2 * heartbeatIntervalMs = 400ms, <= heartbeatIntervalMs + 5000 = 5200ms)
      fakeNow += 450;
      const ack2 = await ack2Deferred.promise;
      assert.notEqual(ack2.sessionId, ack1.sessionId);
      assert.equal(disconnectReasons[0], 'heartbeat_timeout');

      // 2. Lid-close / sleep clock jump (> heartbeatIntervalMs + 5000 = 5200ms)
      fakeNow += 6_000;
      const ack3 = await ack3Deferred.promise;
      assert.notEqual(ack3.sessionId, ack2.sessionId);
      assert.equal(disconnectReasons[1], 'clock_jump_sleep');
    } finally {
      await client?.close();
      await server.close();
    }
  });

  it('P0-3 (server): keeps ping-active connection alive and destroys silent zombie with 1001/heartbeat_timeout', async () => {
    const disconnectInfo = createDeferred<{ nodeId: string; closeReason: string; ownerConnId: string }>();
    const helloConnId = createDeferred<string>();
    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 1_000,
      idleTimeoutMs: 90,
      idleCheckIntervalMs: 15,
      onBeforeHelloAck: async (_node, _frame, ownerConnId) => {
        helloConnId.resolve(ownerConnId);
      },
      onNodeDisconnected: (nodeId, closeReason, ownerConnId) => {
        disconnectInfo.resolve({ nodeId, closeReason, ownerConnId });
      },
    });
    let socket: net.Socket | null = null;
    try {
      const addr = await server.listen();

      const opened = await openRawWs(addr.port);
      socket = opened.socket;
      let rx = opened.initialData;
      const frames: Array<{ opcode: number; payload: Buffer }> = [];
      const closeFrameDeferred = createDeferred<{ code: number; reason: string }>();
      const helloAckDeferred = createDeferred<void>();

      const drainRx = () => {
        while (true) {
          const f = readServerWsFrame(rx);
          if (!f) break;
          rx = rx.subarray(f.total);
          frames.push({ opcode: f.opcode, payload: f.payload });
          if (f.opcode === 0x1) {
            const decoded = decodeFrame(f.payload.toString('utf8'));
            if (decoded.type === 'control.hello_ack') helloAckDeferred.resolve();
          } else if (f.opcode === 0x8) {
            const parsed = parseClosePayload(f.payload);
            if (parsed.ok) closeFrameDeferred.resolve({ code: parsed.code, reason: parsed.reason });
          }
        }
      };
      socket.on('data', (chunk: Buffer) => { rx = Buffer.concat([rx, chunk]); drainRx(); });
      socket.on('error', () => {});
      drainRx();

      const helloJson = encodeFrame({
        type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-zombie-1',
        os: 'darwin', arch: 'arm64', runtimes: [], activeLeases: [], ts: Date.now(),
      });
      socket.write(encodeClientWsFrame(0x1, Buffer.from(helloJson, 'utf8')));
      await helloAckDeferred.promise;

      // Send RFC 6455 Ping frames every 30ms for 120ms (> idleTimeoutMs=90ms) -> must stay connected!
      for (let i = 0; i < 4; i += 1) {
        await new Promise((r) => setTimeout(r, 30));
        socket.write(encodeClientWsFrame(0x9, Buffer.from(`keepalive-${i}`)));
      }
      assert.deepEqual(server.connectedNodeIds(), ['node-zombie-1']);
      assert.ok(frames.some((f) => f.opcode === 0xA), 'server should answer ping with pong');

      // Now go completely silent -> server must proactively close with (1001, 'heartbeat_timeout')
      const [closeFrame, disc, registeredOwnerConnId] = await Promise.all([
        closeFrameDeferred.promise,
        disconnectInfo.promise,
        helloConnId.promise,
      ]);
      assert.equal(closeFrame.code, 1001);
      assert.equal(closeFrame.reason, 'heartbeat_timeout');
      assert.equal(disc.nodeId, 'node-zombie-1');
      assert.equal(disc.closeReason, 'heartbeat_timeout');
      assert.equal(disc.ownerConnId, registeredOwnerConnId);
      assert.deepEqual(server.connectedNodeIds(), []);
    } finally {
      socket?.destroy();
      await server.close();
    }
  });

  it('P1-1 + P0-4: setDraining(true, host_sleep) NACKs turn.assign, propagates drainReason, and close(host_sleep) delivers ownerConnId + fastRelease=true', async () => {
    const rpcCalls: Array<Record<string, unknown>> = [];
    const seenHeartbeats: NodeHeartbeatFrame[] = [];
    const seenNacks: TurnAckFrame[] = [];
    const seenDisconnects: Array<{ nodeId: string; closeReason: string; ownerConnId: string }> = [];
    let disconnectDeferred = createDeferred<void>();

    const bridge = new GatewayNodeWssBridge({
      nodeTokens: {
        'node-mac-sleep': {
          token: 'mac-secret-1',
          allowedPlacement: 'desktop',
          allowedCapabilities: ['browser', 'touchid'],
          keyId: 'key-mac-01',
        },
      },
      features: ['cas-v1', 'drain-v1'],
      appVersion: 'gateway-0.9.0',
      heartbeatIntervalMs: 30_000,
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }) => {
        rpcCalls.push(req);
        if (req.op === 'worktree_lease.reconcile_node') return { ok: true, directives: [] } as T;
        return { ok: true } as T;
      },
      onNodeHeartbeat: (_node, frame) => seenHeartbeats.push(frame),
      onTurnAck: (frame) => { if (!frame.accepted) seenNacks.push(frame); },
      onNodeDisconnected: (nodeId, closeReason, ownerConnId) => {
        seenDisconnects.push({ nodeId, closeReason, ownerConnId });
        disconnectDeferred.resolve();
      },
    });

    const httpServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    bridge.attachToHttpServer(httpServer);
    let httpListening = false;
    let proxy: Awaited<ReturnType<typeof createTcpProxy>> | null = null;
    let client: LeafNodeClient | null = null;
    let pollNack: ReturnType<typeof setInterval> | null = null;
    const rawSockets: net.Socket[] = [];

    try {
      await new Promise<void>((res) => httpServer.listen(0, '127.0.0.1', () => res()));
      httpListening = true;
      const port = (httpServer.address() as net.AddressInfo).port;
      proxy = await createTcpProxy(port);

      let onTurnCalls = 0;
      client = new LeafNodeClient({
        nodeId: 'node-mac-sleep',
        url: proxy.url,
        authToken: 'mac-secret-1',
        os: 'darwin',
        arch: 'arm64',
        placement: 'desktop',
        capabilities: ['browser', 'shell', 'browser'],
        transportMode: 'remote-cas',
        features: ['cas-v1'],
        appVersion: 'mac-0.1.0',
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async () => { onTurnCalls += 1; return { outcome: 'ok' }; },
      });

      const ack = await client.connect();
      assert.deepEqual(ack.features, ['cas-v1', 'drain-v1']);
      assert.equal(ack.appVersion, 'gateway-0.9.0');

      const regRpc = rpcCalls.find((r) => r.op === 'node.register')!;
      assert.ok(regRpc, 'expected node.register RPC');
      assert.equal(typeof regRpc.ownerConnId, 'string');
      const ownerConnId1 = regRpc.ownerConnId as string;
      assert.equal(regRpc.placement, 'desktop');
      assert.deepEqual(regRpc.capabilities, ['browser']); // 'shell' trimmed, 'browser' deduped
      assert.equal(regRpc.transportMode, 'remote-cas');
      assert.equal(regRpc.keyId, 'key-mac-01');

      // Activate local draining guard BEFORE sending heartbeat to test local race guard
      client.setDraining(true, 'host_sleep');
      assert.equal(client.isDraining(), true);

      const nackWait = createDeferred<void>();
      const origLen = seenNacks.length;
      pollNack = setInterval(() => {
        if (seenNacks.length > origLen) {
          if (pollNack) { clearInterval(pollNack); pollNack = null; }
          nackWait.resolve();
        }
      }, 5);
      pollNack.unref?.();

      const dispatched = bridge.dispatchTurn('node-mac-sleep', {
        turnId: 'turn-drain-race', agentType: 'default', actionScope: makeScope('must nack while draining'),
      });
      assert.equal(dispatched.ok, true);
      await nackWait.promise;
      assert.equal(seenNacks[0]!.accepted, false);
      assert.equal(seenNacks[0]!.reason, 'node_draining');
      assert.equal(onTurnCalls, 0);
      assert.equal(client.getPendingDispatchCount(), 0);
      assert.equal(bridge.getTurnLease('turn-drain-race')?.state, 'cancelled');

      // Immediate heartbeat carries status='draining' + drainReason='host_sleep'
      const hbAcked = await client.sendHeartbeatNow('draining', 'host_sleep');
      assert.equal(hbAcked, true);
      assert.equal(seenHeartbeats.at(-1)?.status, 'draining');
      assert.equal(seenHeartbeats.at(-1)?.drainReason, 'host_sleep');
      const hbRpc = rpcCalls.find((r) => r.op === 'node.heartbeat')!;
      assert.equal(hbRpc.drainReason, 'host_sleep');
      assert.equal(hbRpc.ownerConnId, ownerConnId1);

      // Graceful sleep close delivers closeReason='host_sleep', matching ownerConnId, fastRelease=true
      await client.close('host_sleep');
      await disconnectDeferred.promise;
      await bridge.whenIdle('node-mac-sleep');

      assert.equal(seenDisconnects.length, 1);
      assert.equal(seenDisconnects[0]!.closeReason, 'host_sleep');
      assert.equal(seenDisconnects[0]!.ownerConnId, ownerConnId1);

      const discRpc1 = rpcCalls.find((r) => r.op === 'node.disconnect')!;
      assert.equal(discRpc1.ownerConnId, ownerConnId1);
      assert.equal(discRpc1.closeReason, 'host_sleep');
      assert.equal(discRpc1.fastRelease, true);

      // Reconnect and verify abrupt TCP drop produces a NEW ownerConnId + fastRelease=false
      client.setDraining(false);
      disconnectDeferred = createDeferred<void>();
      await client.connect();
      const regRpcs = rpcCalls.filter((r) => r.op === 'node.register');
      const ownerConnId2 = regRpcs[1]!.ownerConnId as string;
      assert.notEqual(ownerConnId2, ownerConnId1);

      // Prevent auto-reconnect from racing before we inspect disconnect
      const abruptDrop = createDeferred<void>();
      const rawClient = await openRawWs(port, '/ws/node', 'mac-secret-1');
      rawSockets.push(rawClient.socket);
      rawClient.socket.destroy(); // ignored since no hello yet
      proxy.dropAll();
      await disconnectDeferred.promise;
      await bridge.whenIdle('node-mac-sleep');
      abruptDrop.resolve();

      const discRpcs = rpcCalls.filter((r) => r.op === 'node.disconnect');
      assert.equal(discRpcs.length, 2);
      assert.equal(discRpcs[1]!.ownerConnId, ownerConnId2);
      assert.equal(discRpcs[1]!.fastRelease, false);

      // Verify raw RFC 6455 close frame (1001, 'node_shutdown') also surfaces cleanly with fastRelease=true
      const raw2 = await openRawWs(port, '/ws/node', 'mac-secret-1');
      rawSockets.push(raw2.socket);
      disconnectDeferred = createDeferred<void>();
      const rawHelloAck = createDeferred<void>();
      let rawRx = raw2.initialData;
      raw2.socket.on('data', (c: Buffer) => {
        rawRx = Buffer.concat([rawRx, c]);
        while (true) {
          const f = readServerWsFrame(rawRx);
          if (!f) break;
          rawRx = rawRx.subarray(f.total);
          if (f.opcode === 0x1 && decodeFrame(f.payload.toString('utf8')).type === 'control.hello_ack') {
            rawHelloAck.resolve();
          }
        }
      });
      raw2.socket.write(encodeClientWsFrame(0x1, Buffer.from(encodeFrame({
        type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-mac-sleep',
        os: 'darwin', arch: 'arm64', placement: 'desktop', runtimes: [], activeLeases: [], ts: Date.now(),
      }), 'utf8')));
      await rawHelloAck.promise;
      const closePayload = Buffer.concat([Buffer.from([0x03, 0xe9]), Buffer.from('node_shutdown', 'utf8')]); // 1001
      raw2.socket.write(encodeClientWsFrame(0x8, closePayload));
      await disconnectDeferred.promise;
      await bridge.whenIdle('node-mac-sleep');
      raw2.socket.destroy();

      const discRpcsAfterRaw = rpcCalls.filter((r) => r.op === 'node.disconnect');
      assert.equal(discRpcsAfterRaw.at(-1)?.closeReason, 'node_shutdown');
      assert.equal(discRpcsAfterRaw.at(-1)?.fastRelease, true);
    } finally {
      if (pollNack) clearInterval(pollNack);
      for (const s of rawSockets) s.destroy();
      await client?.close();
      await proxy?.close();
      await bridge.close();
      if (httpListening) await new Promise<void>((res) => httpServer.close(() => res()));
    }
  });

  it('P1-2: enforces AuthResult allowedPlacement (PLACEMENT_MISMATCH / 1008), trims allowedCapabilities, and parses token scopes from env/file', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3525-tokens-'));
    let loaded: ReturnType<typeof loadNodeTokensFromEnv>;
    try {
      const tokenFile = path.join(tmpDir, 'tokens.json');
      fs.writeFileSync(tokenFile, JSON.stringify({
        tokens: [
          {
            nodeId: 'node-desktop-1',
            token: 'tok-desktop-1',
            allowedPlacement: 'desktop',
            allowedCapabilities: ['browser', 'touchid', 'browser'],
            keyId: 'kid-desktop-1',
          },
          {
            nodeId: 'node-bad-scope',
            token: 'tok-bad',
            allowedPlacement: 'invalid-zone',
          },
        ],
      }), { mode: 0o600 });

      loaded = loadNodeTokensFromEnv({
        LEAF_NODE_TOKENS_FILE: tokenFile,
        LEAF_NODE_TOKENS_JSON: JSON.stringify({
          'node-srv-1': {
            token: 'tok-srv-1',
            allowedPlacement: 'server',
            allowedCapabilities: ['exec', 'git'],
            keyId: 'kid-srv-1',
          },
        }),
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Malformed allowedPlacement entry must fail closed (excluded)
    assert.equal(loaded.length, 2);
    const desktopTok = loaded.find((t) => t.nodeId === 'node-desktop-1')!;
    assert.equal(desktopTok.allowedPlacement, 'desktop');
    assert.deepEqual(desktopTok.allowedCapabilities, ['browser', 'touchid']);
    assert.equal(desktopTok.keyId, 'kid-desktop-1');

    const observedBeforeHello: Array<{ node: RegisteredNodeState; frame: NodeHelloFrame }> = [];
    const server = new ControlPlaneWssServer({
      authenticate: createCombinedNodeAuthenticator({ tokens: loaded }).authenticateUpgrade,
      onBeforeHelloAck: async (node, frame) => {
        observedBeforeHello.push({ node, frame });
      },
    });

    try {
      const addr = await server.listen();
      // 1. Desktop token attempting default placement (omitted -> 'server') => PLACEMENT_MISMATCH + 1008
      {
        const { socket, initialData } = await openRawWs(addr.port, '/ws/node', 'tok-desktop-1');
        try {
          let rx = initialData;
          const errFrameP = createDeferred<NodeProtocolFrame>();
          const closeP = createDeferred<{ code: number; reason: string }>();
          socket.on('data', (c: Buffer) => {
            rx = Buffer.concat([rx, c]);
            while (true) {
              const f = readServerWsFrame(rx);
              if (!f) break;
              rx = rx.subarray(f.total);
              if (f.opcode === 0x1) errFrameP.resolve(decodeFrame(f.payload.toString('utf8')));
              if (f.opcode === 0x8) {
                const p = parseClosePayload(f.payload);
                if (p.ok) closeP.resolve({ code: p.code, reason: p.reason });
              }
            }
          });
          socket.write(encodeClientWsFrame(0x1, Buffer.from(encodeFrame({
            type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-desktop-1',
            os: 'darwin', arch: 'arm64', runtimes: [], activeLeases: [], ts: Date.now(),
          }), 'utf8')));
          const [errFrame, closeInfo] = await Promise.all([errFrameP.promise, closeP.promise]);
          assert.equal(errFrame.type, 'protocol.error');
          if (errFrame.type === 'protocol.error') assert.equal(errFrame.code, 'PLACEMENT_MISMATCH');
          assert.equal(closeInfo.code, 1008);
          assert.equal(closeInfo.reason, 'placement_mismatch');
          assert.equal(server.getNode('node-desktop-1'), null);
          assert.equal(observedBeforeHello.length, 0);
        } finally {
          socket.destroy();
        }
      }

      // 2. Desktop token with placement='desktop' succeeds & trims capabilities to allowedCapabilities
      const client = new LeafNodeClient({
        nodeId: 'node-desktop-1',
        url: addr.url,
        authToken: 'tok-desktop-1',
        os: 'darwin',
        arch: 'arm64',
        placement: 'desktop',
        capabilities: ['browser', 'root-shell', 'touchid', 'browser', 'keychain'],
        transportMode: 'remote-cas',
        runtimes: [],
        onTurn: async () => ({ outcome: 'ok' }),
      });
      try {
        await client.connect();
        assert.equal(observedBeforeHello.length, 1);
        assert.deepEqual(observedBeforeHello[0]!.node.capabilities, ['browser', 'touchid']);
        assert.deepEqual(observedBeforeHello[0]!.frame.capabilities, ['browser', 'touchid']);
        assert.equal(observedBeforeHello[0]!.node.placement, 'desktop');
        assert.equal(observedBeforeHello[0]!.node.keyId, 'kid-desktop-1');

        const stored = server.getNode('node-desktop-1')!;
        assert.deepEqual(stored.capabilities, ['browser', 'touchid']);
        assert.equal(stored.placement, 'desktop');
        assert.equal(stored.transportMode, 'remote-cas');
        assert.equal(stored.keyId, 'kid-desktop-1');
      } finally {
        await client.close();
      }
    } finally {
      await server.close();
    }
  });

  it('P1-3 + real Kernel E2E: validates new protocol fields, passes hygiene, delivers inputManifestSha256, and registers in real Kernel SQLite', async () => {
    const manifestSha = 'a'.repeat(64);
    const ts = 1_700_000_000_000;
    const scope = makeScope('test manifest and features');

    // Round-trip & hygiene assertions
    const newFrames: NodeProtocolFrame[] = [
      {
        type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-mac-1', os: 'darwin', arch: 'arm64',
        runtimes: [], activeLeases: [], status: 'online', placement: 'desktop',
        capabilities: ['browser', 'touchid'], transportMode: 'remote-cas',
        features: ['cas-v1', 'drain-v1'], appVersion: '1.2.3', ts,
      },
      {
        type: 'control.hello_ack', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-mac-1', sessionId: 'sess-9',
        heartbeatIntervalMs: 10_000, graceDisconnectMs: 90_000, reconciledLeases: [],
        features: ['cas-v1'], appVersion: 'gateway-1.0.0', ts,
      },
      {
        type: 'node.heartbeat', nodeId: 'node-mac-1', runtimes: [], activeLeases: [],
        status: 'draining', drainReason: 'host_sleep', ts,
      },
      {
        type: 'turn.assign', turnId: 'turn-cas-1', leaseEpoch: 1, agentType: 'default',
        actionScope: scope, blobRefs: ['b'.repeat(64)], inputManifestSha256: manifestSha, ts,
      },
    ];
    for (const f of newFrames) {
      assert.doesNotThrow(() => assertProtocolHygiene(f));
      assert.deepEqual(decodeFrame(encodeFrame(f)), f);
    }

    // Invalid field rejections
    assert.throws(
      () => validateFrame({ ...newFrames[0], placement: 'cloud' }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );
    assert.throws(
      () => validateFrame({ ...newFrames[0], transportMode: 'nfs' }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );
    assert.throws(
      () => validateFrame({ ...newFrames[2], drainReason: '   ' }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );
    assert.throws(
      () => validateFrame({ ...newFrames[3], inputManifestSha256: 'not-a-sha256' }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );
    assert.throws(
      () => validateFrame({ ...newFrames[3], inputManifestSha256: 'A'.repeat(64) }),
      (e: unknown) => e instanceof ProtocolValidationError && e.code === 'INVALID_FRAME',
    );

    // Real Kernel SQLite + UDS + GatewayNodeWssBridge + LeafNodeClient E2E
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3525-kernel-'));
    const db = openKernelDb(path.join(tmpDir, 'kernel.sqlite'));
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const kernel = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    const bridge = new GatewayNodeWssBridge({
      kernelSocketPath: sockPath,
      nodeTokens: { 'node-e2e-cas': { token: 'cas-tok', allowedPlacement: 'desktop', allowedCapabilities: ['browser'] } },
      features: ['cas-v1'],
      appVersion: 'gw-1.0',
    });
    const httpServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    let httpListening = false;
    let client: LeafNodeClient | null = null;

    try {
      await kernel.start();
      bridge.attachToHttpServer(httpServer);
      await new Promise<void>((res) => httpServer.listen(0, '127.0.0.1', () => res()));
      httpListening = true;
      const port = (httpServer.address() as net.AddressInfo).port;

      const receivedTurn = createDeferred<TurnAssignFrame>();
      client = new LeafNodeClient({
        nodeId: 'node-e2e-cas',
        url: `ws://127.0.0.1:${port}/ws/node`,
        authToken: 'cas-tok',
        os: 'darwin',
        arch: 'arm64',
        placement: 'desktop',
        capabilities: ['browser', 'blocked-cap'],
        transportMode: 'remote-cas',
        features: ['cas-v1'],
        appVersion: 'mac-1.0',
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        onTurn: async (turn) => {
          receivedTurn.resolve(turn);
          return { outcome: 'ok', outputSha256: 'c'.repeat(64) };
        },
      });

      await client.connect();
      // Reject invalid inputManifestSha256 at dispatch time
      const badDispatch = bridge.dispatchTurn('node-e2e-cas', {
        turnId: 'turn-bad-manifest', agentType: 'default', actionScope: scope, inputManifestSha256: 'short',
      });
      assert.equal(badDispatch.ok, false);
      if (!badDispatch.ok) assert.equal(badDispatch.reason, 'invalid_input');

      // Valid inputManifestSha256 arrives at client onTurn intact
      const okDispatch = bridge.dispatchTurn('node-e2e-cas', {
        turnId: 'turn-ok-manifest', agentType: 'default', actionScope: scope, inputManifestSha256: manifestSha,
      });
      assert.equal(okDispatch.ok, true);
      const turn = await receivedTurn.promise;
      assert.equal(turn.inputManifestSha256, manifestSha);

      // Sleep close cleanly marks node offline in real Kernel
      await client.close('host_sleep');
      await bridge.whenIdle('node-e2e-cas');
    } finally {
      await client?.close();
      await bridge.close();
      if (httpListening) await new Promise<void>((res) => httpServer.close(() => res()));
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Round-2 P1-1: stale connA disconnect behind reconnecting connB node.register is fenced (no disconnect, no mark_waiting_node) and Kernel stays online with active leases', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r2-p1-1-'));
    const db = openKernelDb(path.join(tmpDir, 'kernel.sqlite'));
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const kernel = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    const uds = new LazyKernelUdsRpcClient(sockPath);

    const rpcLog: Array<Record<string, unknown>> = [];
    let registerCount = 0;
    const connBRegisterCommitted = createDeferred<void>();
    const releaseConnBRegister = createDeferred<void>();
    const connADisconnected = createDeferred<{ nodeId: string; closeReason: string; ownerConnId: string }>();

    const bridge = new GatewayNodeWssBridge({
      nodeTokens: { 'node-p1-1': 'tok-p1-1' },
      heartbeatIntervalMs: 30_000,
      kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        rpcLog.push(req);
        const res = await uds.request<T>(req);
        if (req.op === 'node.register') {
          registerCount += 1;
          if (registerCount === 2) {
            connBRegisterCommitted.resolve();
            await releaseConnBRegister.promise;
          }
        }
        return res;
      },
      onNodeDisconnected: (nodeId, closeReason, ownerConnId) => {
        connADisconnected.resolve({ nodeId, closeReason, ownerConnId });
      },
    });
    let rawA: { socket: net.Socket; initialData: Buffer } | null = null;
    let rawB: { socket: net.Socket; initialData: Buffer } | null = null;

    const waitHelloAck = (sock: net.Socket, init: Buffer): Promise<void> => {
      const done = createDeferred<void>();
      let buf = init;
      const drain = () => {
        while (true) {
          const f = readServerWsFrame(buf);
          if (!f) break;
          buf = buf.subarray(f.total);
          if (f.opcode === 0x1 && decodeFrame(f.payload.toString('utf8')).type === 'control.hello_ack') {
            done.resolve();
          }
        }
      };
      sock.on('data', (c: Buffer) => { buf = Buffer.concat([buf, c]); drain(); });
      sock.on('error', () => {});
      drain();
      return done.promise;
    };

    try {
      await kernel.start();
      const addr = await bridge.wssServer.listen();
      rawA = await openRawWs(addr.port, '/ws/node', 'tok-p1-1');
      rawB = await openRawWs(addr.port, '/ws/node', 'tok-p1-1');

      const ackA = waitHelloAck(rawA.socket, rawA.initialData);
      rawA.socket.write(encodeClientWsFrame(0x1, Buffer.from(encodeFrame({
        type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-p1-1',
        os: 'linux', arch: 'x64',
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        activeLeases: [], ts: Date.now(),
      }), 'utf8')));
      await ackA;

      // Acquire an active worktree lease in REAL Kernel for node-p1-1
      const leaseRes = await uds.request<{ ok: boolean }>({
        op: 'worktree_lease.acquire',
        leaseId: 'wt-p1-1',
        nodeId: 'node-p1-1',
        actorId: 'actor-1',
        turnId: 'turn-p1-1',
        worktreePath: '/tmp/wt-p1-1',
        branch: 'feat/p1-1',
        ttlMs: 60_000,
      });
      assert.equal(leaseRes.ok, true);

      // Start connB handshake -> node.register(C2) commits in Kernel, then pauses mid-onBeforeHelloAck
      const ackB = waitHelloAck(rawB.socket, rawB.initialData);
      rawB.socket.write(encodeClientWsFrame(0x1, Buffer.from(encodeFrame({
        type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-p1-1',
        os: 'linux', arch: 'x64',
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        activeLeases: [{ turnId: 'turn-p1-1', leaseEpoch: 1, state: 'running' }], ts: Date.now(),
      }), 'utf8')));
      await connBRegisterCommitted.promise;

      // While connB's onBeforeHelloAck is in flight (after node.register(C2) succeeded), close connA!
      rawA.socket.write(encodeClientWsFrame(0x8, Buffer.concat([Buffer.from([0x03, 0xe9]), Buffer.from('host_sleep', 'utf8')])));
      const discA = await connADisconnected.promise;
      assert.equal(discA.nodeId, 'node-p1-1');

      // Now let connB finish handshake and drain all queued bridge ops
      releaseConnBRegister.resolve();
      await ackB;
      await bridge.whenIdle('node-p1-1');

      // connA's stale disconnect MUST NOT have emitted node.disconnect or worktree_lease.mark_waiting_node!
      assert.equal(rpcLog.some((r) => r.op === 'node.disconnect'), false);
      assert.equal(rpcLog.some((r) => r.op === 'worktree_lease.mark_waiting_node'), false);

      // Real Kernel MUST still show node-p1-1 online with active worktree lease
      const nodeList = await uds.request<{ nodes: Array<{ nodeId: string; status: string }> }>({ op: 'node.list' });
      const nodeRec = nodeList.nodes.find((n) => n.nodeId === 'node-p1-1');
      assert.equal(nodeRec?.status, 'online');
      const leaseList = await uds.request<{ leases: Array<{ leaseId: string; status: string }> }>({ op: 'worktree_lease.list' });
      assert.equal(leaseList.leases.find((l) => l.leaseId === 'wt-p1-1')?.status, 'active');

      // Also verify fenced kernel business rejection ({ ok: false, reason: 'stale_owner_conn' }) NEVER runs unfenced mark_waiting_node
      const fencedOps: string[] = [];
      const fencedBridge = new GatewayNodeWssBridge({
        nodeTokens: { 'node-fenced-rej': 'tok-fr' },
        kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          fencedOps.push(req.op);
          if (req.op === 'node.disconnect') return { ok: false, reason: 'stale_owner_conn' } as T;
          if (req.op === 'worktree_lease.reconcile_node') return { ok: true, directives: [] } as T;
          return { ok: true } as T;
        },
      });
      let fencedClient: LeafNodeClient | null = null;
      try {
        const fencedAddr = await fencedBridge.wssServer.listen();
        fencedClient = new LeafNodeClient({
          nodeId: 'node-fenced-rej', url: fencedAddr.url, authToken: 'tok-fr',
          reconnectBaseMs: 10_000, runtimes: [], onTurn: async () => ({ outcome: 'ok' }),
        });
        await fencedClient.connect();
        await fencedClient.close('host_sleep');
        await new Promise((r) => setTimeout(r, 30));
        await fencedBridge.whenIdle('node-fenced-rej');
        assert.equal(fencedOps.includes('node.disconnect'), true);
        assert.equal(fencedOps.includes('worktree_lease.mark_waiting_node'), false);
      } finally {
        await fencedClient?.close();
        await fencedBridge.close();
      }
    } finally {
      releaseConnBRegister.resolve();
      rawA?.socket.destroy();
      rawB?.socket.destroy();
      await bridge.close();
      await uds.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Round-2 P1-2 (a & b): socket closing mid-onBeforeHelloAck disconnects C2 when no prior conn exists, and restores C1 when prior healthy conn1 exists', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r2-p1-2-'));
    const db = openKernelDb(path.join(tmpDir, 'kernel.sqlite'));
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const kernel = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    const uds = new LazyKernelUdsRpcClient(sockPath);

    const waitHelloAck = (sock: net.Socket, init: Buffer): Promise<void> => {
      const done = createDeferred<void>();
      let buf = init;
      const drain = () => {
        while (true) {
          const f = readServerWsFrame(buf);
          if (!f) break;
          buf = buf.subarray(f.total);
          if (f.opcode === 0x1 && decodeFrame(f.payload.toString('utf8')).type === 'control.hello_ack') {
            done.resolve();
          }
        }
      };
      sock.on('data', (c: Buffer) => { buf = Buffer.concat([buf, c]); drain(); });
      sock.on('error', () => {});
      drain();
      return done.promise;
    };

    try {
      await kernel.start();

      // Case (a): No prior connection + conn2 closes mid-onBeforeHelloAck after node.register(C2)
      const rpcA: Array<Record<string, unknown>> = [];
      const recAEntered = createDeferred<void>();
      const recARelease = createDeferred<void>();
      const abortedA = createDeferred<{ nodeId: string; ownerConnId: string; closeReason?: string }>();

      const bridgeA = new GatewayNodeWssBridge({
        nodeTokens: { 'node-p1-2a': 'tok-2a' },
        heartbeatIntervalMs: 30_000,
        kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          rpcA.push(req);
          const res = await uds.request<T>(req);
          if (req.op === 'node.register') {
            recAEntered.resolve();
            await recARelease.promise;
          }
          return res;
        },
        onHelloAborted: (info) => abortedA.resolve(info),
      });
      let raw2a: { socket: net.Socket; initialData: Buffer } | null = null;
      try {
        const addrA = await bridgeA.wssServer.listen();
        raw2a = await openRawWs(addrA.port, '/ws/node', 'tok-2a');
        raw2a.socket.on('error', () => {});
        const serverEnded2a = createDeferred<void>();
        raw2a.socket.once('end', () => serverEnded2a.resolve());
        raw2a.socket.once('close', () => serverEnded2a.resolve());
        raw2a.socket.write(encodeClientWsFrame(0x1, Buffer.from(encodeFrame({
          type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-p1-2a',
          os: 'darwin', arch: 'arm64', runtimes: [], activeLeases: [], ts: Date.now(),
        }), 'utf8')));
        await recAEntered.promise;

        // Close conn2 with host_sleep BEFORE reconcile_node resolves and wait for server to observe close
        raw2a.socket.write(encodeClientWsFrame(0x8, Buffer.concat([Buffer.from([0x03, 0xe9]), Buffer.from('host_sleep', 'utf8')])));
        await serverEnded2a.promise;
        recARelease.resolve();

        const abortInfo = await abortedA.promise;
        await bridgeA.whenIdle('node-p1-2a');

        const reg2a = rpcA.find((r) => r.op === 'node.register')!;
        const c2a = reg2a.ownerConnId as string;
        assert.equal(abortInfo.nodeId, 'node-p1-2a');
        assert.equal(abortInfo.ownerConnId, c2a);
        assert.equal(abortInfo.closeReason, 'host_sleep');

        const disc2a = rpcA.find((r) => r.op === 'node.disconnect')!;
        assert.ok(disc2a, 'expected compensating node.disconnect for aborted C2');
        assert.equal(disc2a.ownerConnId, c2a);
        assert.equal(disc2a.closeReason, 'host_sleep');
        assert.equal(disc2a.fastRelease, true);

        const nodesA = await uds.request<{ nodes: Array<{ nodeId: string; status: string }> }>({ op: 'node.list' });
        assert.equal(nodesA.nodes.find((n) => n.nodeId === 'node-p1-2a')?.status, 'offline');
      } finally {
        recARelease.resolve();
        raw2a?.socket.destroy();
        await bridgeA.close();
      }

      // Case (b): Healthy conn1 (C1) + conn2 (C2) closes mid-onBeforeHelloAck -> Kernel restored to C1,
      // then conn1.close('host_sleep') disconnects cleanly with C1!
      const rpcB: Array<Record<string, unknown>> = [];
      let recBCount = 0;
      const recB2Entered = createDeferred<void>();
      const recB2Release = createDeferred<void>();
      const abortedB = createDeferred<{ nodeId: string; ownerConnId: string; closeReason?: string }>();
      const discB1 = createDeferred<{ nodeId: string; closeReason: string; ownerConnId: string }>();

      const bridgeB = new GatewayNodeWssBridge({
        nodeTokens: { 'node-p1-2b': 'tok-2b' },
        heartbeatIntervalMs: 30_000,
        kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          rpcB.push(req);
          const res = await uds.request<T>(req);
          if (req.op === 'node.register') {
            recBCount += 1;
            if (recBCount === 2) {
              recB2Entered.resolve();
              await recB2Release.promise;
            }
          }
          return res;
        },
        onHelloAborted: (info) => abortedB.resolve(info),
        onNodeDisconnected: (nodeId, closeReason, ownerConnId) => discB1.resolve({ nodeId, closeReason, ownerConnId }),
      });
      let raw1b: { socket: net.Socket; initialData: Buffer } | null = null;
      let raw2b: { socket: net.Socket; initialData: Buffer } | null = null;
      try {
        const addrB = await bridgeB.wssServer.listen();
        raw1b = await openRawWs(addrB.port, '/ws/node', 'tok-2b');
        raw2b = await openRawWs(addrB.port, '/ws/node', 'tok-2b');
        raw2b.socket.on('error', () => {});

        // 1. Connect healthy conn1 (C1)
        const ack1b = waitHelloAck(raw1b.socket, raw1b.initialData);
        raw1b.socket.write(encodeClientWsFrame(0x1, Buffer.from(encodeFrame({
          type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-p1-2b',
          os: 'darwin', arch: 'arm64',
          runtimes: [{ agentType: 'default', maxConcurrency: 3, availableConcurrency: 3, health: 'healthy' }],
          activeLeases: [], ts: Date.now(),
        }), 'utf8')));
        await ack1b;

        const reg1 = rpcB.filter((r) => r.op === 'node.register')[0]!;
        const c1 = reg1.ownerConnId as string;
        assert.equal(bridgeB.wssServer.getActiveOwnerConnId('node-p1-2b'), c1);

        // 2. conn2 (C2) starts hello -> node.register(C2) succeeds -> closes mid-reconcile_node
        raw2b.socket.write(encodeClientWsFrame(0x1, Buffer.from(encodeFrame({
          type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-p1-2b',
          os: 'linux', arch: 'x64',
          runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          activeLeases: [], ts: Date.now(),
        }), 'utf8')));
        await recB2Entered.promise;
        raw2b.socket.destroy();
        await new Promise((r) => setTimeout(r, 25));
        recB2Release.resolve();

        const abortBInfo = await abortedB.promise;
        await bridgeB.whenIdle('node-p1-2b');

        const regsAfterAbort = rpcB.filter((r) => r.op === 'node.register');
        assert.equal(regsAfterAbort.length, 3, 'expected register(C1), register(C2), and restoring register(C1)');
        const c2 = regsAfterAbort[1]!.ownerConnId as string;
        assert.notEqual(c2, c1);
        assert.equal(abortBInfo.ownerConnId, c2);
        assert.equal(regsAfterAbort[2]!.ownerConnId, c1);
        assert.equal(regsAfterAbort[2]!.os, 'darwin');
        assert.equal(rpcB.some((r) => r.op === 'node.disconnect'), false);

        const nodesOnline = await uds.request<{ nodes: Array<{ nodeId: string; status: string; os: string }> }>({ op: 'node.list' });
        const restoredNode = nodesOnline.nodes.find((n) => n.nodeId === 'node-p1-2b');
        assert.equal(restoredNode?.status, 'online');
        assert.equal(restoredNode?.os, 'darwin');

        // 3. Subsequent conn1.close('host_sleep') disconnects cleanly with C1
        raw1b.socket.write(encodeClientWsFrame(0x8, Buffer.concat([Buffer.from([0x03, 0xe9]), Buffer.from('host_sleep', 'utf8')])));
        const d1 = await discB1.promise;
        await bridgeB.whenIdle('node-p1-2b');
        assert.equal(d1.ownerConnId, c1);
        assert.equal(d1.closeReason, 'host_sleep');

        const discRpcs = rpcB.filter((r) => r.op === 'node.disconnect');
        assert.equal(discRpcs.length, 1);
        assert.equal(discRpcs[0]!.ownerConnId, c1);
        assert.equal(discRpcs[0]!.closeReason, 'host_sleep');
        assert.equal(discRpcs[0]!.fastRelease, true);

        const nodesOffline = await uds.request<{ nodes: Array<{ nodeId: string; status: string }> }>({ op: 'node.list' });
        assert.equal(nodesOffline.nodes.find((n) => n.nodeId === 'node-p1-2b')?.status, 'offline');
      } finally {
        recB2Release.resolve();
        raw1b?.socket.destroy();
        raw2b?.socket.destroy();
        await bridgeB.close();
      }
    } finally {
      await uds.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Round-2 P2-1, P2-2, P2-3: strict close payload validation, watchdog 25ms floor, and Kernel cancel_stale cancels local leaseMachine', async () => {
    // P2-1: parseClosePayload enforces <=125 bytes and strict UTF-8 (1002 / 1007)
    const maxValid = Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.alloc(123, 0x61)]);
    const parsedMax = parseClosePayload(maxValid);
    assert.equal(parsedMax.ok, true);
    if (parsedMax.ok) {
      assert.equal(parsedMax.code, 1000);
      assert.equal(parsedMax.reason.length, 123);
    }

    const tooLong = Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.alloc(124, 0x61)]);
    const parsedTooLong = parseClosePayload(tooLong);
    assert.deepEqual(parsedTooLong, { ok: false, code: 1002, reason: 'invalid_close_payload' });

    const invalidUtf8 = Buffer.from([0x03, 0xe8, 0xff, 0xfe]);
    assert.deepEqual(parseClosePayload(invalidUtf8), { ok: false, code: 1007, reason: 'invalid_close_reason_utf8' });

    const truncatedUtf8 = Buffer.from([0x03, 0xe8, 0xe2, 0x82]);
    assert.deepEqual(parseClosePayload(truncatedUtf8), { ok: false, code: 1007, reason: 'invalid_close_reason_utf8' });

    // Also confirm decoder remains clean for valid UTF-8 after a fatal decode error
    const validUtf8 = Buffer.concat([Buffer.from([0x03, 0xe9]), Buffer.from('host_sleep_🚀', 'utf8')]);
    assert.deepEqual(parseClosePayload(validUtf8), { ok: true, code: 1001, reason: 'host_sleep_🚀' });

    // P2-2: heartbeatIntervalMs < 13 clamps watchdog threshold to 2 * Math.max(25, heartbeatIntervalMs) = 50ms
    let fakeNow = 500_000;
    const releaseHeartbeats = createDeferred<void>();
    const p22Server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 10,
      idleTimeoutMs: 0,
      // Hold heartbeat acks during the test so the 25ms heartbeat timer cannot reset lastAckAt
      onBeforeHeartbeatAck: async () => { await releaseHeartbeats.promise; },
    });
    let p22Client: LeafNodeClient | null = null;
    try {
      const p22Addr = await p22Server.listen();
      const p22Disconnects: string[] = [];
      const p22Reconnect = createDeferred<void>();
      let p22Connects = 0;
      p22Client = new LeafNodeClient({
        nodeId: 'node-p2-2-floor',
        url: p22Addr.url,
        heartbeatIntervalMs: 10,
        watchdogIntervalMs: 10,
        reconnectBaseMs: 15,
        reconnectMaxMs: 30,
        now: () => fakeNow,
        runtimes: [],
        onTurn: async () => ({ outcome: 'ok' }),
        onDisconnected: (r) => p22Disconnects.push(r),
        onConnected: () => {
          p22Connects += 1;
          if (p22Connects === 2) p22Reconnect.resolve();
        },
      });
      await p22Client.connect();
      // Advance 40ms (> 2*10=20ms, but <= 2*25=50ms) and wait for multiple watchdog ticks -> MUST NOT disconnect!
      fakeNow += 40;
      await new Promise((r) => setTimeout(r, 45));
      assert.equal(p22Disconnects.length, 0);
      assert.equal(p22Client.isConnected(), true);

      // Advance past 50ms threshold (total 55ms > 2*25ms) -> MUST trigger heartbeat_timeout!
      fakeNow += 15;
      await p22Reconnect.promise;
      assert.equal(p22Disconnects[0], 'heartbeat_timeout');
    } finally {
      releaseHeartbeats.resolve();
      await p22Client?.close();
      await p22Server.close();
    }

    // P2-3: Kernel cancel_stale overriding local continue also cancels local leaseMachine record
    let returnKernelCancel = false;
    const p23Server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 30_000,
      onBeforeHelloAck: async (_node, frame) => {
        if (!returnKernelCancel) return [];
        return frame.activeLeases.map((l) => ({
          turnId: l.turnId,
          leaseEpoch: l.leaseEpoch,
          action: 'cancel_stale' as const,
          reason: 'lease_expired_in_kernel',
        }));
      },
    });
    let p23Proxy: Awaited<ReturnType<typeof createTcpProxy>> | null = null;
    let p23Client: LeafNodeClient | null = null;
    try {
      const p23Addr = await p23Server.listen();
      p23Proxy = await createTcpProxy(p23Addr.port);
      const turnStarted = createDeferred<void>();
      const turnAborted = createDeferred<void>();
      const reconnected = createDeferred<ControlHelloAckFrame>();
      let connectCount = 0;

      p23Client = new LeafNodeClient({
        nodeId: 'node-p2-3-cancel',
        url: p23Proxy.url,
        reconnectBaseMs: 20,
        reconnectMaxMs: 40,
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        onTurn: async (_turn, signal) => {
          turnStarted.resolve();
          await new Promise<void>((res) => {
            if (signal.aborted) { turnAborted.resolve(); res(); return; }
            signal.addEventListener('abort', () => { turnAborted.resolve(); res(); }, { once: true });
          });
          return { outcome: 'cancelled' };
        },
        onConnected: (ack) => {
          connectCount += 1;
          if (connectCount === 2) reconnected.resolve(ack);
        },
      });
      await p23Client.connect();
      const disp = p23Server.dispatchTurn({
        turnId: 'turn-p2-3-stale',
        nodeId: 'node-p2-3-cancel',
        agentType: 'default',
        actionScope: makeScope('kernel cancel_stale overrides local continue'),
      });
      assert.equal(disp.ok, true);
      await turnStarted.promise;

      // Drop transport so turn enters grace_disconnected locally, then reconnect with Kernel cancel_stale
      returnKernelCancel = true;
      p23Proxy.dropAll();
      const ack2 = await reconnected.promise;
      assert.deepEqual(ack2.reconciledLeases, [{
        turnId: 'turn-p2-3-stale',
        leaseEpoch: 1,
        action: 'cancel_stale',
        reason: 'lease_expired_in_kernel',
      }]);
      await turnAborted.promise;

      const localLease = p23Server.getTurnLease('turn-p2-3-stale');
      assert.equal(localLease?.state, 'cancelled');
      assert.equal(localLease?.cancelReason, 'kernel_reconcile:lease_expired_in_kernel');
    } finally {
      await p23Client?.close();
      await p23Proxy?.close();
      await p23Server.close();
    }
  });
});

describe('ControlPlaneWssServer async-hook inbound queue bounds, backpressure & fast disconnect cleanup', () => {
  it('applies pause/resume backpressure on real Rfc6455ServerConnection during slow async hook and drains FIFO cleanly', async () => {
    const hbEntered = createDeferred<void>();
    const releaseHb = createDeferred<void>();
    const progressSummaries: string[] = [];
    const allProgressDone = createDeferred<void>();
    const totalProgress = 12;

    let pauseCalls = 0;
    let resumeCalls = 0;
    const origPause = Rfc6455ServerConnection.prototype.pause;
    const origResume = Rfc6455ServerConnection.prototype.resume;
    Rfc6455ServerConnection.prototype.pause = function () {
      pauseCalls += 1;
      return origPause.call(this);
    };
    Rfc6455ServerConnection.prototype.resume = function () {
      resumeCalls += 1;
      return origResume.call(this);
    };

    const server = new ControlPlaneWssServer({
      host: '127.0.0.1',
      port: 0,
      heartbeatIntervalMs: 30_000,
      maxInboundQueueFrames: 4,
      onBeforeHeartbeatAck: async () => {
        hbEntered.resolve();
        await releaseHb.promise;
      },
      onTurnProgress: (frame) => {
        progressSummaries.push(frame.summary ?? '');
        if (progressSummaries.length === totalProgress) allProgressDone.resolve();
      },
    });
    const addr = await server.listen();
    const ws = await openNode24WebSocket(addr.url);
    const helloAck = createDeferred<ControlHelloAckFrame>();
    ws.onMessage((raw) => {
      const f = decodeFrame(raw);
      if (f.type === 'control.hello_ack') helloAck.resolve(f);
    });

    try {
      ws.send(
        encodeFrame({
          type: 'node.hello',
          protocolVersion: 1,
          nodeId: 'node-bp',
          os: 'linux',
          arch: 'x64',
          runtimes: [{ agentType: 'pi', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          activeLeases: [],
          status: 'online',
          ts: Date.now(),
        }),
      );
      await helloAck.promise;

      // Block inside onBeforeHeartbeatAck
      ws.send(
        encodeFrame({
          type: 'node.heartbeat',
          nodeId: 'node-bp',
          runtimes: [{ agentType: 'pi', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          activeLeases: [],
          status: 'online',
          ts: Date.now(),
        }),
      );
      await hbEntered.promise;

      // Burst 12 frames while async hook is stalled -> socket backpressure pauses draining instead of unbounded buffering
      for (let i = 0; i < totalProgress; i += 1) {
        ws.send(
          encodeFrame({
            type: 'turn.progress',
            turnId: 'turn-bp',
            leaseEpoch: 1,
            status: 'streaming',
            summary: `chunk-${i}`,
            ts: Date.now(),
          }),
        );
      }

      await new Promise((r) => setTimeout(r, 30));
      assert.ok(pauseCalls >= 1, `expected socket pause() backpressure to engage, got ${pauseCalls}`);
      assert.equal(progressSummaries.length, 0, 'queued frames must stay behind in-flight async hook');

      // Unblock async hook -> resume() drains all 12 frames in strict FIFO order without drops
      releaseHb.resolve();
      await allProgressDone.promise;
      assert.ok(resumeCalls >= 1, `expected socket resume() to fire after draining, got ${resumeCalls}`);
      assert.deepEqual(
        progressSummaries,
        Array.from({ length: totalProgress }, (_, i) => `chunk-${i}`),
      );
      assert.equal(ws.isOpen(), true);
    } finally {
      releaseHb.resolve();
      Rfc6455ServerConnection.prototype.pause = origPause;
      Rfc6455ServerConnection.prototype.resume = origResume;
      ws.close(1000, 'done');
      await server.close();
    }
  });

  it('evicts connection on maxInboundQueueFrames overflow with protocol.error + 1008 and immediately drops queued frames', async () => {
    const hbEntered = createDeferred<void>();
    const releaseHb = createDeferred<void>();
    const progressSeen: string[] = [];
    const disconnected = createDeferred<{ nodeId: string; reason: string }>();

    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 30_000,
      maxInboundQueueFrames: 3,
      onBeforeHeartbeatAck: async () => {
        hbEntered.resolve();
        await releaseHb.promise;
      },
      onTurnProgress: (frame) => {
        progressSeen.push(frame.summary ?? '');
      },
      onNodeDisconnected: (nodeId, closeReason) => {
        disconnected.resolve({ nodeId, reason: closeReason });
      },
    });
    const fake = createFakeConn({ supportPause: false });

    try {
      // A transport can deliver its close callback after the server has
      // already scheduled cleanup for the overflowing queue.
      server.attachConnection({
        ...fake.conn,
        onClose: cb => fake.conn.onClose((code, reason) => queueMicrotask(() => cb(code, reason))),
      });
      fake.receive(
        encodeFrame({
          type: 'node.hello',
          protocolVersion: 1,
          nodeId: 'node-overflow-count',
          os: 'linux',
          arch: 'x64',
          runtimes: [],
          activeLeases: [],
          status: 'online',
          ts: Date.now(),
        }),
      );
      await new Promise((r) => setTimeout(r, 10));

      fake.receive(
        encodeFrame({
          type: 'node.heartbeat',
          nodeId: 'node-overflow-count',
          runtimes: [],
          activeLeases: [],
          status: 'online',
          ts: Date.now(),
        }),
      );
      await hbEntered.promise;

      // Queue 3 frames (at limit), then 4th frame triggers hard overflow eviction
      for (let i = 0; i < 4; i += 1) {
        fake.receive(
          encodeFrame({
            type: 'turn.progress',
            turnId: 'turn-ovf',
            leaseEpoch: 1,
            status: 'streaming',
            summary: `ovf-${i}`,
            ts: Date.now(),
          }),
        );
      }

      const disc = await disconnected.promise;
      assert.equal(disc.nodeId, 'node-overflow-count');
      assert.equal(disc.reason, 'inbound_queue_overflow');
      const stats = server.connections.snapshot();
      assert.equal(stats.totalDisconnects, 1);
      assert.equal(stats.reasons.backpressure, 1);
      assert.equal(stats.reasons.client_abort, 0);
      assert.equal(fake.isOpen(), false);
      assert.equal(fake.closedEvents[0]?.code, 1008);
      assert.equal(fake.closedEvents[0]?.reason, 'inbound_queue_overflow');
      const errFrame = fake.sent.map(decodeFrame).find((f) => f.type === 'protocol.error') as ProtocolErrorFrame | undefined;
      assert.equal(errFrame?.code, 'INBOUND_QUEUE_OVERFLOW');
      assert.equal(server.getLiveNode('node-overflow-count'), null);

      // Releasing the stalled hook must NOT process any of the dropped frames or send heartbeat_ack
      releaseHb.resolve();
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(progressSeen, []);
      assert.equal(
        fake.sent.map(decodeFrame).some((f) => f.type === 'control.heartbeat_ack'),
        false,
      );
    } finally {
      releaseHb.resolve();
      await server.close();
    }
  });

  it('evicts real TCP connection when a queued frame exceeds maxInboundQueueBytes', async () => {
    const hbEntered = createDeferred<void>();
    const releaseHb = createDeferred<void>();
    const disconnected = createDeferred<{ nodeId: string; reason: string }>();

    const server = new ControlPlaneWssServer({
      host: '127.0.0.1',
      port: 0,
      heartbeatIntervalMs: 30_000,
      maxInboundQueueFrames: 32,
      maxInboundQueueBytes: 512,
      onBeforeHeartbeatAck: async () => {
        hbEntered.resolve();
        await releaseHb.promise;
      },
      onNodeDisconnected: (nodeId, closeReason) => {
        disconnected.resolve({ nodeId, reason: closeReason });
      },
    });
    const addr = await server.listen();
    const ws = await openNode24WebSocket(addr.url);
    const helloAck = createDeferred<ControlHelloAckFrame>();
    const wsClosed = createDeferred<{ code: number; reason: string }>();
    const errors: ProtocolErrorFrame[] = [];
    ws.onMessage((raw) => {
      const f = decodeFrame(raw);
      if (f.type === 'control.hello_ack') helloAck.resolve(f);
      if (f.type === 'protocol.error') errors.push(f);
    });
    ws.onClose((code, reason) => wsClosed.resolve({ code, reason }));

    try {
      ws.send(
        encodeFrame({
          type: 'node.hello',
          protocolVersion: 1,
          nodeId: 'node-overflow-bytes',
          os: 'linux',
          arch: 'x64',
          runtimes: [],
          activeLeases: [],
          status: 'online',
          ts: Date.now(),
        }),
      );
      await helloAck.promise;

      ws.send(
        encodeFrame({
          type: 'node.heartbeat',
          nodeId: 'node-overflow-bytes',
          runtimes: [],
          activeLeases: [],
          status: 'online',
          ts: Date.now(),
        }),
      );
      await hbEntered.promise;

      // Single queued frame > 512 bytes triggers byte-cap overflow immediately
      ws.send(
        encodeFrame({
          type: 'turn.progress',
          turnId: 'turn-bytes',
          leaseEpoch: 1,
          status: 'streaming',
          summary: 'x'.repeat(800),
          ts: Date.now(),
        }),
      );

      const [disc, closeEv] = await Promise.all([disconnected.promise, wsClosed.promise]);
      assert.equal(disc.nodeId, 'node-overflow-bytes');
      assert.equal(disc.reason, 'inbound_queue_overflow');
      assert.equal(server.connections.snapshot().lastDisconnect?.reason, 'backpressure');
      assert.equal(closeEv.code, 1008);
      assert.equal(closeEv.reason, 'inbound_queue_overflow');
      assert.ok(errors.some((e) => e.code === 'INBOUND_QUEUE_OVERFLOW'));
    } finally {
      releaseHb.resolve();
      ws.close(1000, 'done');
      await server.close();
    }
  });

  it('disconnect cleanup runs immediately without waiting for queued frames or a hung async hook', async () => {
    const hbEntered = createDeferred<void>();
    const releaseHb = createDeferred<void>();
    const progressSeen: string[] = [];
    const disconnected = createDeferred<{ nodeId: string; reason: string; affectedCount: number }>();

    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 30_000,
      maxInboundQueueFrames: 64,
      onBeforeHeartbeatAck: async () => {
        hbEntered.resolve();
        await releaseHb.promise;
      },
      onTurnProgress: (frame) => {
        progressSeen.push(frame.summary ?? '');
      },
      onNodeDisconnected: (nodeId, closeReason, _ownerConnId, affected) => {
        disconnected.resolve({ nodeId, reason: closeReason, affectedCount: affected.length });
      },
    });
    const fake = createFakeConn({ supportPause: true });

    try {
      server.attachConnection(fake.conn);
      fake.receive(
        encodeFrame({
          type: 'node.hello',
          protocolVersion: 1,
          nodeId: 'node-fast-disc',
          os: 'linux',
          arch: 'x64',
          runtimes: [{ agentType: 'pi', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          activeLeases: [],
          status: 'online',
          ts: Date.now(),
        }),
      );
      await new Promise((r) => setTimeout(r, 10));

      // Dispatch an active turn so we can verify lease transitions immediately on disconnect
      const dispatch = server.dispatchTurn({
        turnId: 'turn-fast-disc',
        nodeId: 'node-fast-disc',
        agentType: 'pi',
        actionScope: 'env: linux/x64\nws: cwd=/tmp branch=main base=head\nwrite: src/**\ngoal: run task',
      });
      assert.equal(dispatch.ok, true);

      // Start hung heartbeat hook and queue 20 frames behind it
      fake.receive(
        encodeFrame({
          type: 'node.heartbeat',
          nodeId: 'node-fast-disc',
          runtimes: [{ agentType: 'pi', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          activeLeases: [],
          status: 'online',
          ts: Date.now(),
        }),
      );
      await hbEntered.promise;

      for (let i = 0; i < 20; i += 1) {
        fake.receive(
          encodeFrame({
            type: 'turn.progress',
            turnId: 'turn-fast-disc',
            leaseEpoch: 1,
            status: 'streaming',
            summary: `queued-${i}`,
            ts: Date.now(),
          }),
        );
      }

      // Close connection while onBeforeHeartbeatAck is STILL hung -> disconnect cleanup MUST finish immediately
      fake.conn.close(1001, 'peer_dropped');
      const disc = await disconnected.promise;
      assert.equal(disc.nodeId, 'node-fast-disc');
      assert.equal(disc.reason, 'peer_dropped');
      assert.equal(disc.affectedCount, 1);
      assert.equal(server.getLiveNode('node-fast-disc'), null);
      assert.equal(server.getTurnLease('turn-fast-disc')?.state, 'grace_disconnected');

      // Releasing hung hook afterwards must NOT process dropped frames or resurrect node state
      releaseHb.resolve();
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(progressSeen, []);
      assert.equal(server.getLiveNode('node-fast-disc'), null);
      assert.equal(server.getNode('node-fast-disc')?.connected, false);
    } finally {
      releaseHb.resolve();
      await server.close();
    }
  });

  it('emits structured LiveEvent items from turn.progress events without duplicate token fallback and preserves legacy summary fallback', async () => {
    const liveEvents: Array<Record<string, unknown>> = [];
    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 30_000,
    });
    const fake = createFakeConn();
    server.attachConnection(fake.conn);
    fake.receive(
      encodeFrame({
        type: 'node.hello',
        protocolVersion: PROTOCOL_VERSION,
        nodeId: 'node-live-1',
        os: 'darwin',
        arch: 'arm64',
        placement: 'desktop',
        transportMode: 'remote-cas',
        status: 'online',
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        activeLeases: [],
        ts: Date.now(),
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    const dispatcher = new GatewayNodeTurnDispatcher({
      env: {},
      nodeBridge: {
        listNodes: () => server.listNodes(),
        getNode: (id: string) => server.getNode(id),
        connectedNodeIds: () => server.listNodes().filter((n) => n.connected).map((n) => n.nodeId),
        dispatchTurn: (nodeId, input) => server.dispatchTurn({ ...input, nodeId }),
        cancelTurn: (nodeId, turnId, reason) => server.cancelTurn(nodeId, turnId, reason),
        getTurnLease: (turnId) => server.getTurnLease(turnId),
        listActiveTurnLeases: (nodeId) => server.listActiveTurnLeases(nodeId),
        onLeaseTransition: (listener) => server.onLeaseTransition(listener),
      },
      listRunnable: () => [
        {
          actorId: 'w-live',
          kind: 'worker',
          agentType: 'default',
          actionScope: 'actor_turn: kind=worker actor=w-live',
          inputManifestSha256: 'a'.repeat(64),
          issueId: 'I91',
          preferredNodeId: 'node-live-1',
        },
      ],
      getSchedulerState: () => ({ draining: false }),
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      onLiveEvent: (ev) => {
        liveEvents.push(ev as unknown as Record<string, unknown>);
      },
      generateTurnId: () => 'turn-live-trace-1',
    });

    try {
      assert.equal(server.listNodes().length, 1, 'node-live-1 must be registered');
      await dispatcher.tickOnce();
      assert.equal(
        dispatcher.getActiveActorTurn('w-live')?.turnId,
        'turn-live-trace-1',
        `dispatcher metrics: ${JSON.stringify(dispatcher.getMetrics())}`,
      );

      // 1. Structured events frame: emits exact thinking/tool_start/tool_stdout/tool_end/token LiveEvents without duplicate summary token
      liveEvents.length = 0;
      dispatcher.onTurnProgress(
        {
          type: 'turn.progress',
          turnId: 'turn-live-trace-1',
          leaseEpoch: 1,
          status: 'streaming',
          summary: 'legacy-summary-should-not-duplicate',
          events: [
            { kind: 'thinking', text: 'checking diff', ts: 1000 },
            { kind: 'tool_start', toolName: 'bash', callId: 'c1', detail: 'node --test a.test.ts', cwd: '.', ts: 1001 },
            { kind: 'tool_stdout', toolName: 'bash', callId: 'c1', text: '# pass 1\n', ts: 1002 },
            { kind: 'tool_end', toolName: 'bash', callId: 'c1', exitCode: 0, ts: 1003 },
            { kind: 'token', text: 'Done.', ts: 1004 },
          ],
          ts: 1005,
        },
        'node-live-1',
      );
      const structured = liveEvents.filter((e) => e.turnId === 'turn-live-trace-1');
      assert.deepEqual(
        structured.map((e) => e.kind),
        ['thinking', 'tool_start', 'tool_stdout', 'tool_end', 'token'],
      );
      assert.equal(structured.some((e) => e.text === 'legacy-summary-should-not-duplicate'), false);
      assert.equal(structured[1]?.toolName, 'bash');
      assert.equal(structured[3]?.exitCode, 0);

      // 2. Legacy peer frame (no events): falls back cleanly to token event from summary
      liveEvents.length = 0;
      dispatcher.onTurnProgress(
        {
          type: 'turn.progress',
          turnId: 'turn-live-trace-1',
          leaseEpoch: 1,
          status: 'streaming',
          summary: 'legacy peer chunk',
          ts: 1010,
        },
        'node-live-1',
      );
      assert.equal(liveEvents.length, 1);
      assert.equal(liveEvents[0]?.kind, 'token');
      assert.equal(liveEvents[0]?.text, 'legacy peer chunk');
    } finally {
      await dispatcher.stop();
      await server.close();
    }
  });

  it('forwards structured TurnProgressFrame.events live over WSS via client.sendTurnProgress', async () => {
    const receivedFrames: TurnProgressFrame[] = [];
    const receivedEventDeferred = createDeferred<TurnProgressFrame>();
    const server = new ControlPlaneWssServer({
      authenticate: (req) =>
        req.headers.authorization === 'Bearer tok-live-progress'
          ? { ok: true, nodeId: 'node-live-progress' }
          : { ok: false, reason: 'bad' },
      onTurnProgress: (frame) => {
        receivedFrames.push(frame);
        if (frame.events && frame.events.length > 0) receivedEventDeferred.resolve(frame);
      },
    });
    const httpServer = http.createServer();
    httpServer.on('upgrade', (req, socket, head) => {
      server.handleUpgrade(req, socket, head, { rejectUnknownPath: true });
    });
    let client: LeafNodeClient | null = null;
    try {
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const port = (httpServer.address() as { port: number }).port;
      client = new LeafNodeClient({
        url: `ws://127.0.0.1:${port}/ws/node`,
        nodeId: 'node-live-progress',
        authToken: 'tok-live-progress',
        getRuntimes: () => [],
      });
      await client.connect();
      const events = [
        { kind: 'thinking' as const, text: 'inspecting logs', ts: 2000 },
        { kind: 'tool_start' as const, toolName: 'bash', callId: 'call-1', detail: 'npm test', cwd: '.', ts: 2001 },
        { kind: 'tool_end' as const, toolName: 'bash', callId: 'call-1', exitCode: 0, ts: 2002 },
      ];
      const sent = client.sendTurnProgress('turn-wss-events-1', 1, 'streaming', 'running tests', undefined, events);
      assert.equal(sent, true);

      const frame = await receivedEventDeferred.promise;
      assert.equal(frame.turnId, 'turn-wss-events-1');
      assert.equal(frame.status, 'streaming');
      assert.equal(frame.summary, 'running tests');
      assert.deepEqual(frame.events, events);
      assert.equal(receivedFrames.length, 1);
    } finally {
      await client?.close();
      await server.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
