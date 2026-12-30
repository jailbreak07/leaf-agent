import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { resolveIpcEndpoint } from '../../platform/src/ipc-endpoint.ts';
import { ControlPlaneWssServer, decodeFrame, encodeFrame, GatewayNodeWssBridge, generateNodeEd25519Keypair, LazyKernelUdsRpcClient, LeafNodeClient, type LeaseReconcileDirective, PROTOCOL_VERSION, type TransportConnection } from '../src/index.ts';
import { createDeferred } from './helpers/async.ts';
import { createTcpProxy, makeScope, openRawWs } from './helpers/wss.ts';

describe("Handshake pre-commit verification and lease safety", () => {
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
    const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
    mask.copy(out, off);
    off += 4;
    for (let i = 0; i < len; i += 1) out[off + i] = payload[i]! ^ mask[i & 3]!;
    return out;
  }

  function readServerWsFrame(buf: Buffer): { opcode: number; payload: Buffer; total: number } | null {
    if (buf.length < 2) return null;
    const opcode = buf[0]! & 0x0f;
    let len = buf[1]! & 0x7f;
    let off = 2;
    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      len = Number(buf.readBigUInt64BE(2));
      off = 10;
    }
    if (buf.length < off + len) return null;
    return { opcode, payload: buf.subarray(off, off + len), total: off + len };
  }

  function waitHelloAck(sock: net.Socket, init: Buffer): Promise<void> {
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
    sock.on('data', (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      drain();
    });
    sock.on('error', () => {});
    drain();
    return done.promise;
  }

  function createMockTransportConn() {
    let open = true;
    let msgHandler: ((payload: string) => void) | null = null;
    let closeHandler: ((code: number, reason: string) => void) | null = null;
    const sent: string[] = [];
    let closeCode = 0;
    let closeReason = '';
    const conn: TransportConnection = {
      send: (p) => {
        sent.push(p);
      },
      close: (code = 1000, reason = '') => {
        if (!open) return;
        open = false;
        closeCode = code;
        closeReason = reason;
        closeHandler?.(code, reason);
      },
      isOpen: () => open,
      onMessage: (h) => {
        msgHandler = h;
      },
      onClose: (h) => {
        closeHandler = h;
      },
      onError: () => {},
    };
    return {
      conn,
      sent,
      getCloseInfo: () => ({ code: closeCode, reason: closeReason }),
      emitMessage: (p: string) => {
        msgHandler?.(p);
      },
    };
  }

  describe('F-01: /ws/node pre-commit verifyNodeActive ordering & post-commit worktree_lease.reconcile_node safety', () => {
    it('1) checks verifyNodeActive BEFORE any Kernel write so a revoked LeafSig hello never registers or releases active worktree_leases', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5193-revoked-hello-'));
      const db = openKernelDb(path.join(tmpDir, 'kernel.sqlite'));
      const sockPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;
      const kernel = new KernelServer(db, {
        socketPath: sockPath,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
        idleSweepIntervalMs: 0,
      });
      const uds = new LazyKernelUdsRpcClient(sockPath);

      const kp = generateNodeEd25519Keypair();
      let credStatus: 'active' | 'revoked' = 'active';
      const rpcLog: Array<Record<string, unknown> & { op: string }> = [];

      const bridge = new GatewayNodeWssBridge({
        heartbeatIntervalMs: 30_000,
        kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          rpcLog.push(structuredClone(req));
          if (req.op === 'node_credential.get') {
            return {
              ok: true,
              credential: {
                publicKeyPem: kp.publicKeyPem,
                status: credStatus,
                credentialId: 'cred-i5193-1',
              },
            } as T;
          }
          return uds.request<T>(req);
        },
      });

      try {
        await kernel.start();
        // Register competing node-other so we can verify worktree mutual exclusion stays intact
        await uds.request({
          op: 'node.register',
          nodeId: 'node-contender',
          os: 'linux',
          arch: 'x64',
          runtimes: [],
          status: 'online',
        });

        // 1. Connect healthy connA (LeafSig active) and acquire an active worktree lease in real Kernel SQLite
        const connA = createMockTransportConn();
        bridge.wssServer.attachConnection(connA.conn, { allowedNodeId: 'node-i5193-a', authScheme: 'leafsig' });
        connA.emitMessage(
          encodeFrame({
            type: 'node.hello',
            protocolVersion: PROTOCOL_VERSION,
            nodeId: 'node-i5193-a',
            os: 'linux',
            arch: 'x64',
            runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
            activeLeases: [],
            ts: Date.now(),
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
        await bridge.whenIdle('node-i5193-a');
        assert.deepEqual(bridge.connectedNodeIds(), ['node-i5193-a']);

        const acq = await uds.request<{ ok: boolean; lease?: { leaseId: string; leaseEpoch: number } }>({
          op: 'worktree_lease.acquire',
          leaseId: 'wt-i5193-revoked',
          nodeId: 'node-i5193-a',
          actorId: 'actor-running',
          turnId: 'turn-running-1',
          worktreePath: '/tmp/wt-i5193-revoked',
          branch: 'feat/i5193',
          ttlMs: 60_000,
        });
        assert.equal(acq.ok, true);

        // 2. Credential is revoked out-of-band; a stale pre-authenticated connB sends node.hello with activeLeases: []
        rpcLog.length = 0;
        credStatus = 'revoked';

        const connB = createMockTransportConn();
        bridge.wssServer.attachConnection(connB.conn, { allowedNodeId: 'node-i5193-a', authScheme: 'leafsig' });
        connB.emitMessage(
          encodeFrame({
            type: 'node.hello',
            protocolVersion: PROTOCOL_VERSION,
            nodeId: 'node-i5193-a',
            os: 'linux',
            arch: 'x64',
            runtimes: [],
            activeLeases: [],
            ts: Date.now(),
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
        await bridge.whenIdle('node-i5193-a');

        // connB rejected with 1008 credential_revoked BEFORE any node.register or worktree_lease.reconcile_node!
        assert.equal(connB.conn.isOpen(), false);
        assert.equal(connB.getCloseInfo().code, 1008);
        assert.equal(connB.getCloseInfo().reason, 'credential_revoked');
        assert.equal(connB.sent.some((f) => f.includes('control.hello_ack')), false);
        assert.equal(rpcLog.some((r) => r.op === 'node.register'), false, 'revoked hello must not write node.register');
        assert.equal(
          rpcLog.some((r) => r.op === 'worktree_lease.reconcile_node'),
          false,
          'revoked hello must never invoke worktree_lease.reconcile_node',
        );

        // 3. Running turn's worktree lease remains active: heartbeat succeeds and contender acquire stays locked!
        const hb = await uds.request<{ ok: boolean; reason?: string }>({
          op: 'worktree_lease.heartbeat',
          leaseId: 'wt-i5193-revoked',
          leaseEpoch: 1,
        });
        assert.equal(hb.ok, true, 'running turn worktree_lease.heartbeat must remain active');

        const contender = await uds.request<{ ok: boolean; reason?: string }>({
          op: 'worktree_lease.acquire',
          nodeId: 'node-contender',
          actorId: 'actor-contender',
          turnId: 'turn-contender',
          worktreePath: '/tmp/wt-i5193-revoked',
          branch: 'feat/conflict',
        });
        assert.equal(contender.ok, false);
        assert.equal(contender.reason, 'worktree_locked', 'worktree mutual exclusion must remain intact');
      } finally {
        await bridge.close();
        await uds.close();
        await kernel.close();
        db.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('2) aborted duplicate handshake (mid-hello TCP drop & mid-register revocation) never releases connA active worktree_leases, and gates dispatchTurn until control.hello_ack', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5193-abort-lease-'));
      const db = openKernelDb(path.join(tmpDir, 'kernel.sqlite'));
      const sockPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;
      const kernel = new KernelServer(db, {
        socketPath: sockPath,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
        idleSweepIntervalMs: 0,
      });
      const uds = new LazyKernelUdsRpcClient(sockPath);

      const rpcLog: Array<Record<string, unknown> & { op: string }> = [];
      let registerCount = 0;
      let reconcileCount = 0;
      const reg2Committed = createDeferred<void>();
      const releaseReg2 = createDeferred<void>();
      const rec2Entered = createDeferred<void>();
      const releaseRec2 = createDeferred<void>();
      const aborted = createDeferred<{ nodeId: string; ownerConnId: string; closeReason?: string }>();

      const bridge = new GatewayNodeWssBridge({
        nodeTokens: { 'node-i5193-b': 'tok-i5193-b' },
        heartbeatIntervalMs: 30_000,
        kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          rpcLog.push(structuredClone(req));
          if (req.op === 'worktree_lease.reconcile_node') {
            reconcileCount += 1;
            if (reconcileCount === 2) {
              rec2Entered.resolve();
              await releaseRec2.promise;
            }
          }
          const res = await uds.request<T>(req);
          if (req.op === 'node.register') {
            registerCount += 1;
            if (registerCount === 2) {
              reg2Committed.resolve();
              await releaseReg2.promise;
            }
          }
          return res;
        },
        onHelloAborted: (info) => aborted.resolve(info),
      });

      let rawA: { socket: net.Socket; initialData: Buffer } | null = null;
      let rawB: { socket: net.Socket; initialData: Buffer } | null = null;
      let rawC: { socket: net.Socket; initialData: Buffer } | null = null;

      try {
        await kernel.start();
        await uds.request({
          op: 'node.register',
          nodeId: 'node-other',
          os: 'linux',
          arch: 'x64',
          runtimes: [],
          status: 'online',
        });

        const addr = await bridge.wssServer.listen();
        rawA = await openRawWs(addr.port, '/ws/node', 'tok-i5193-b');
        rawB = await openRawWs(addr.port, '/ws/node', 'tok-i5193-b');
        rawB.socket.on('error', () => {});

        // 1. Healthy connA connects and acquires an active worktree lease for turn T1
        const ackA = waitHelloAck(rawA.socket, rawA.initialData);
        rawA.socket.write(
          encodeClientWsFrame(
            0x1,
            Buffer.from(
              encodeFrame({
                type: 'node.hello',
                protocolVersion: PROTOCOL_VERSION,
                nodeId: 'node-i5193-b',
                os: 'linux',
                arch: 'x64',
                runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
                activeLeases: [],
                ts: Date.now(),
              }),
              'utf8',
            ),
          ),
        );
        await ackA;
        const c1 = bridge.wssServer.getActiveOwnerConnId('node-i5193-b')!;
        assert.ok(c1);

        const leaseRes = await uds.request<{ ok: boolean }>({
          op: 'worktree_lease.acquire',
          leaseId: 'wt-i5193-t1',
          nodeId: 'node-i5193-b',
          actorId: 'actor-t1',
          turnId: 'turn-t1',
          worktreePath: '/tmp/wt-i5193-t1',
          branch: 'feat/t1',
          ttlMs: 60_000,
        });
        assert.equal(leaseRes.ok, true);

        // 2. Duplicate connB sends node.hello with activeLeases: [] and drops mid-handshake after node.register(C2)
        rawB.socket.write(
          encodeClientWsFrame(
            0x1,
            Buffer.from(
              encodeFrame({
                type: 'node.hello',
                protocolVersion: PROTOCOL_VERSION,
                nodeId: 'node-i5193-b',
                os: 'linux',
                arch: 'x64',
                runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
                activeLeases: [],
                ts: Date.now(),
              }),
              'utf8',
            ),
          ),
        );
        await reg2Committed.promise;
        rawB.socket.destroy();
        await new Promise((r) => setTimeout(r, 25));
        releaseReg2.resolve();

        await aborted.promise;
        await bridge.whenIdle('node-i5193-b');

        // connB NEVER executed worktree_lease.reconcile_node; connA remains authoritative owner!
        assert.equal(
          rpcLog.filter((r) => r.op === 'worktree_lease.reconcile_node').length,
          1,
          'aborted connB must not execute worktree_lease.reconcile_node',
        );
        assert.equal(bridge.wssServer.getActiveOwnerConnId('node-i5193-b'), c1);

        // Kernel worktree lease wt--t1 MUST still be active (heartbeat ok + mutex locked)!
        const leasesAfterAbort = await uds.request<{ leases: Array<{ leaseId: string; status: string }> }>({
          op: 'worktree_lease.list',
          nodeId: 'node-i5193-b',
        });
        assert.equal(leasesAfterAbort.leases.find((l) => l.leaseId === 'wt-i5193-t1')?.status, 'active');

        const hbAfterAbort = await uds.request<{ ok: boolean }>({
          op: 'worktree_lease.heartbeat',
          leaseId: 'wt-i5193-t1',
          leaseEpoch: 1,
        });
        assert.equal(hbAfterAbort.ok, true);

        const contenderAcquire = await uds.request<{ ok: boolean; reason?: string }>({
          op: 'worktree_lease.acquire',
          nodeId: 'node-other',
          actorId: 'actor-other',
          turnId: 'turn-other',
          worktreePath: '/tmp/wt-i5193-t1',
          branch: 'feat/other',
        });
        assert.equal(contenderAcquire.ok, false);
        assert.equal(contenderAcquire.reason, 'worktree_locked');

        // 3. Real legitimate reconnect connC commits activeConns.set, then runs reconcile_node while gating dispatchTurn until hello_ack
        rawC = await openRawWs(addr.port, '/ws/node', 'tok-i5193-b');
        const ackC = waitHelloAck(rawC.socket, rawC.initialData);
        rawC.socket.write(
          encodeClientWsFrame(
            0x1,
            Buffer.from(
              encodeFrame({
                type: 'node.hello',
                protocolVersion: PROTOCOL_VERSION,
                nodeId: 'node-i5193-b',
                os: 'linux',
                arch: 'x64',
                runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
                activeLeases: [{ turnId: 'turn-t1', leaseEpoch: 1, state: 'running' }],
                ts: Date.now(),
              }),
              'utf8',
            ),
          ),
        );
        await rec2Entered.promise;

        // Post-commit, pre-hello_ack window: activeOwnerConnId is already connC, while connectedNodeIds & dispatchTurn stay gated!
        const c3 = bridge.wssServer.getActiveOwnerConnId('node-i5193-b');
        assert.ok(c3 && c3 !== c1);
        assert.deepEqual(bridge.connectedNodeIds(), []);
        const gatedDispatch = bridge.dispatchTurn('node-i5193-b', {
          turnId: 'turn-early-race',
          agentType: 'default',
          actionScope: makeScope('must not race ahead of hello_ack'),
        });
        assert.equal(gatedDispatch.ok, false);
        if (!gatedDispatch.ok) assert.equal(gatedDispatch.reason, 'node_not_connected');

        releaseRec2.resolve();
        await ackC;
        await bridge.whenIdle('node-i5193-b');

        assert.deepEqual(bridge.connectedNodeIds(), ['node-i5193-b']);
        const leasesAfterCommit = await uds.request<{ leases: Array<{ leaseId: string; status: string }> }>({
          op: 'worktree_lease.list',
          nodeId: 'node-i5193-b',
        });
        assert.equal(leasesAfterCommit.leases.find((l) => l.leaseId === 'wt-i5193-t1')?.status, 'active');
      } finally {
        releaseReg2.resolve();
        releaseRec2.resolve();
        rawA?.socket.destroy();
        rawB?.socket.destroy();
        rawC?.socket.destroy();
        await bridge.close();
        await uds.close();
        await kernel.close();
        db.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});

describe("Worktree-leased turn disconnect grace", () => {
  describe('LeafNodeClient worktree-leased turn disconnect grace abort', () => {
    it('fences an expired worktree synchronously on wake before reconnect or grace timer delivery', async () => {
      const server = new ControlPlaneWssServer({ heartbeatIntervalMs: 5_000, graceDisconnectMs: 60_000 });
      const proxy = await createTcpProxy((await server.listen()).port);
      const started = createDeferred<AbortSignal>(), disconnected = createDeferred<void>(), release = createDeferred<void>();
      let now = Date.now();
      const client = new LeafNodeClient({
        nodeId: 'node-wake', url: proxy.url, now: () => now, reconnectBaseMs: 30_000,
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        onDisconnected: () => disconnected.resolve(),
        onTurn: async (_, signal) => { started.resolve(signal); await release.promise; return { outcome: 'ok' }; },
      });
      try {
        await client.connect();
        assert.equal(server.dispatchTurn({
          nodeId: 'node-wake', agentType: 'default', turnId: 'turn-wake',
          actionScope: makeScope('offline during sleep'), worktreeLeaseId: 'lease', worktreePath: '/work/repo-wt',
        }).ok, true);
        const signal = await started.promise;
        proxy.setAllowed(false);
        proxy.dropAll();
        await disconnected.promise;
        now += 59_999;
        client.notifySystemWake();
        assert.equal(signal.aborted, false);
        now++;
        client.notifySystemWake();
        assert.equal(signal.reason, 'transport_disconnected');
        assert.deepEqual(client.getActiveLeaseTokens(), []);
      } finally {
        release.resolve();
        await client.close();
        await proxy.close();
        await server.close();
      }
    });

    it('aborts worktree-leased turn after graceDisconnectMs without buffering stale completion, while leaving non-worktree turns alive offline', async () => {
      const server = new ControlPlaneWssServer({
        heartbeatIntervalMs: 5_000,
        graceDisconnectMs: 250,
      });
      const addr = await server.listen();
      const proxy = await createTcpProxy(addr.port);

      const wtStarted = createDeferred<AbortSignal>();
      const wtAborted = createDeferred<string>();
      const plainStarted = createDeferred<AbortSignal>();
      const releasePlain = createDeferred<void>();

      const client = new LeafNodeClient({
        nodeId: 'node-i5256-unit',
        url: proxy.url,
        reconnectBaseMs: 30,
        reconnectMaxMs: 50,
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async (turn, signal) => {
          if (turn.worktreeLeaseId) {
            wtStarted.resolve(signal);
            await new Promise<void>((resolve) => {
              if (signal.aborted) {
                wtAborted.resolve(String(signal.reason));
                resolve();
                return;
              }
              signal.addEventListener('abort', () => {
                wtAborted.resolve(String(signal.reason));
                resolve();
              }, { once: true });
            });
            return { outcome: 'cancelled', error: String(signal.reason) };
          }
          plainStarted.resolve(signal);
          await releasePlain.promise;
          return { outcome: 'ok' };
        },
      });

      try {
        await client.connect();
        assert.equal(server.dispatchTurn({
          turnId: 'turn-wt-expire',
          nodeId: 'node-i5256-unit',
          agentType: 'default',
          actionScope: makeScope('worktree turn expires offline'),
          worktreeLeaseId: 'wl-i5256-1',
          worktreePath: '/work/repo-wt',
        }).ok, true);
        assert.equal(server.dispatchTurn({
          turnId: 'turn-plain-offline',
          nodeId: 'node-i5256-unit',
          agentType: 'default',
          actionScope: makeScope('plain turn survives offline'),
        }).ok, true);

        const wtSignal = await wtStarted.promise;
        const plainSignal = await plainStarted.promise;

        // Drop TCP and block reconnects so disconnect grace expires.
        proxy.setAllowed(false);
        proxy.dropAll();

        const reason = await Promise.race([
          wtAborted.promise,
          new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('worktree turn did not abort after grace')), 2_500)),
        ]);
        assert.equal(reason, 'transport_disconnected');
        assert.equal(wtSignal.aborted, true);
        assert.equal(plainSignal.aborted, false, 'non-worktree turn must not abort on graceDisconnectMs');

        // Allow onTurn cleanup microtask to settle.
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(client.getPendingCompletionCount(), 0, 'stale-expired worktree turn must not queue pendingCompletion');
        assert.deepEqual(
          client.getActiveLeaseTokens(),
          [{ turnId: 'turn-plain-offline', leaseEpoch: 1, state: 'running' }],
          'stale-expired worktree turn must be omitted from activeLeases',
        );

        // Reconnect and verify plain turn completes cleanly without stale worktree completion.
        releasePlain.resolve();
        const plainDone = createDeferred<void>();
        client.onNotify((f) => {
          if (f.type === 'turn.complete_ack' && f.turnId === 'turn-plain-offline') plainDone.resolve();
        });
        proxy.setAllowed(true);
        await plainDone.promise;
        assert.equal(client.getActiveTurnCount(), 0);
        assert.equal(client.getPendingCompletionCount(), 0);
      } finally {
        releasePlain.resolve();
        await client.close();
        await proxy.close();
        await server.close();
      }
    });

    it('clears worktree disconnect grace timer on short reconnect continue and never resets timer on failed reconnects', async () => {
      const server = new ControlPlaneWssServer({
        heartbeatIntervalMs: 5_000,
        graceDisconnectMs: 600,
      });
      const addr = await server.listen();
      const proxy = await createTcpProxy(addr.port);

      const started = createDeferred<AbortSignal>();
      const releaseTurn = createDeferred<void>();
      const continued = createDeferred<void>();
      const completed = createDeferred<void>();

      const client = new LeafNodeClient({
        nodeId: 'node-i5256-short',
        url: proxy.url,
        reconnectBaseMs: 25,
        reconnectMaxMs: 40,
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        onReconcileDirective: (d) => {
          if (d.turnId === 'turn-wt-short' && d.action === 'continue') continued.resolve();
        },
        onTurn: async (_turn, signal) => {
          started.resolve(signal);
          await releaseTurn.promise;
          return { outcome: 'ok' };
        },
      });
      client.onNotify((f) => {
        if (f.type === 'turn.complete_ack' && f.turnId === 'turn-wt-short') completed.resolve();
      });

      try {
        await client.connect();
        assert.equal(server.dispatchTurn({
          turnId: 'turn-wt-short',
          nodeId: 'node-i5256-short',
          agentType: 'default',
          actionScope: makeScope('short disconnect continues'),
          worktreeLeaseId: 'wl-i5256-short',
          worktreePath: '/work/repo-wt-short',
        }).ok, true);

        const signal = await started.promise;

        // Transient 120ms disconnect (< 600ms grace).
        proxy.setAllowed(false);
        proxy.dropAll();
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(signal.aborted, false);
        proxy.setAllowed(true);

        await continued.promise;
        // Wait well past the original 600ms grace deadline to verify the timer was cancelled.
        await new Promise((r) => setTimeout(r, 750));
        assert.equal(signal.aborted, false, 'turn must remain alive after continue reconciled');

        releaseTurn.resolve();
        await completed.promise;
        assert.equal(server.getTurnLease('turn-wt-short')?.state, 'completed');
      } finally {
        releaseTurn.resolve();
        await client.close();
        await proxy.close();
        await server.close();
      }
    });
  });
});

describe("WSS lease reset and reopened grace expiry", () => {
  function createMockTransportPair() {
    let serverMessage: ((payload: string) => void) | null = null;
    let serverClose: ((code: number, reason: string) => void) | null = null;
    let clientMessage: ((payload: string) => void) | null = null;
    let clientClose: ((code: number, reason: string) => void) | null = null;
    let open = true;
    const sentByServer: string[] = [];

    const closeBoth = (code = 1000, reason = ''): void => {
      if (!open) return;
      open = false;
      queueMicrotask(() => {
        serverClose?.(code, reason);
        clientClose?.(code, reason);
      });
    };

    const serverConn: TransportConnection = {
      send: (payload) => {
        if (!open) return;
        sentByServer.push(payload);
        queueMicrotask(() => clientMessage?.(payload));
      },
      close: (code = 1000, reason = '') => closeBoth(code, reason),
      isOpen: () => open,
      onMessage: (handler) => { serverMessage = handler; },
      onClose: (handler) => { serverClose = handler; },
      onError: () => {},
    };
    const clientConn: TransportConnection = {
      send: (payload) => {
        if (!open) return;
        queueMicrotask(() => serverMessage?.(payload));
      },
      close: (code = 1000, reason = '') => closeBoth(code, reason),
      isOpen: () => open,
      onMessage: (handler) => { clientMessage = handler; },
      onClose: (handler) => { clientClose = handler; },
      onError: () => {},
    };
    return { serverConn, clientConn, sentByServer };
  }

  type ActiveLease = { turnId: string; leaseEpoch: number; state: 'running' | 'completing' };

  function unknownTurn(turn: ActiveLease): LeaseReconcileDirective {
    return { turnId: turn.turnId, leaseEpoch: turn.leaseEpoch, action: 'cancel_stale', reason: 'unknown_turn' };
  }

  function continueTurn(turn: ActiveLease): LeaseReconcileDirective {
    return { turnId: turn.turnId, leaseEpoch: turn.leaseEpoch, action: 'continue' };
  }

  async function connectNode(
    server: ControlPlaneWssServer,
    nodeId: string,
    activeLeases: readonly ActiveLease[] = [],
  ) {
    const pair = createMockTransportPair();
    const ack = createDeferred<ReturnType<typeof decodeFrame>>();
    pair.clientConn.onMessage((raw) => {
      const frame = decodeFrame(raw);
      if (frame.type === 'control.hello_ack') ack.resolve(frame);
    });
    server.attachConnection(pair.serverConn, { allowedNodeId: nodeId });
    pair.clientConn.send(encodeFrame({
      type: 'node.hello',
      protocolVersion: PROTOCOL_VERSION,
      nodeId,
      os: 'linux',
      arch: 'x64',
      transportMode: 'remote-cas',
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      activeLeases,
      ts: Date.now(),
    }));
    const frame = await ack.promise;
    assert.equal(frame.type, 'control.hello_ack');
    return { pair, ack: frame };
  }

  function dispatch(server: ControlPlaneWssServer, nodeId: string, turnId: string, leaseEpoch?: number) {
    return server.dispatchTurn({
      nodeId,
      turnId,
      leaseEpoch,
      agentType: 'default',
      actionScope: makeScope(`exercise ${turnId}`),
    });
  }

  describe('WSS lease reset and reopened grace expiry', () => {
    it('keeps Kernel unknown_turn authoritative and purges stale leases on workspace reset', async () => {
      let clock = 10_000;
      let disconnectWaiter: ReturnType<typeof createDeferred<unknown>> | null = null;
      const server = new ControlPlaneWssServer({
        now: () => clock,
        graceDisconnectMs: 10_000,
        onNodeDisconnected: (_nodeId, _reason, _ownerConnId, affected) => disconnectWaiter?.resolve(affected),
        onHelloCommitted: async (_node, frame) =>
          frame.activeLeases.map((turn) => unknownTurn(turn)),
      });
      const nodeId = 'node-i5529-reset';

      try {
        const first = await connectNode(server, nodeId);
        assert.equal(dispatch(server, nodeId, 'turn-unknown').ok, true);

        disconnectWaiter = createDeferred();
        first.pair.clientConn.close(1001, 'network_lost');
        await disconnectWaiter.promise;
        assert.equal(server.getTurnLease('turn-unknown')?.state, 'grace_disconnected');

        // The local lease is still active, so this handshake specifically proves
        // that Kernel's unknown_turn cancellation cannot be merged into continue.
        const second = await connectNode(server, nodeId, [{ turnId: 'turn-unknown', leaseEpoch: 1, state: 'running' }]);
        assert.deepEqual(second.ack.reconciledLeases, [unknownTurn({ turnId: 'turn-unknown', leaseEpoch: 1, state: 'running' })]);
        assert.equal(server.getTurnLease('turn-unknown')?.state, 'cancelled');
        second.pair.clientConn.close(1001, 'test_next_phase');

        const thirdDisconnect = createDeferred<unknown>();
        disconnectWaiter = thirdDisconnect;
        await thirdDisconnect.promise;
        const reset = dispatch(server, nodeId, 'turn-after-reset');
        assert.equal(reset.ok, false, 'node must be offline before the reset phase starts');

        const third = await connectNode(server, nodeId);
        assert.equal(dispatch(server, nodeId, 'turn-after-reset').ok, true);
        third.pair.clientConn.close(1001, 'network_lost');
        disconnectWaiter = createDeferred();
        await disconnectWaiter.promise;
        assert.equal(server.getTurnLease('turn-after-reset')?.state, 'grace_disconnected');

        server.resetLeaseState('workspace_epoch_changed');
        assert.equal(server.getTurnLease('turn-after-reset'), null);

        const fourth = await connectNode(server, nodeId, [{ turnId: 'turn-after-reset', leaseEpoch: 1, state: 'running' }]);
        assert.deepEqual(fourth.ack.reconciledLeases, [unknownTurn({ turnId: 'turn-after-reset', leaseEpoch: 1, state: 'running' })]);
        assert.equal(server.getTurnLease('turn-after-reset'), null);
        disconnectWaiter = createDeferred();
        fourth.pair.clientConn.close(1001, 'test_done');
        await disconnectWaiter.promise;
      } finally {
        await server.close();
      }
    });

    it('requires the same epoch to keep a reopened upload alive across socket replacement', async () => {
      const nodeId = 'node-upload';
      const upload = { turnId: 'turn-upload', leaseEpoch: 2, state: 'completing' as const };
      const server = new ControlPlaneWssServer({
        onHelloCommitted: async (_node, frame) => frame.activeLeases.map(continueTurn),
      });
      try {
        await connectNode(server, nodeId);
        assert.ok(dispatch(server, nodeId, upload.turnId, upload.leaseEpoch).ok);
        assert.ok(server.cancelTurn(upload.turnId, 'test_cancel').cancelled);
        await connectNode(server, nodeId, [upload]);
        assert.equal(server.listReopenedActiveLeases(nodeId).length, 1);
        const resumed = await connectNode(server, nodeId, [upload]);
        assert.deepEqual(resumed.ack.reconciledLeases, [continueTurn(upload)]);
        const stale = await connectNode(server, nodeId, [{ ...upload, leaseEpoch: 1 }]);
        assert.deepEqual(stale.ack.reconciledLeases, [
          { turnId: upload.turnId, leaseEpoch: 1, action: 'cancel_stale', reason: 'stale_epoch' },
        ]);
        assert.equal(server.listReopenedActiveLeases(nodeId).length, 0);
        assert.equal(server.getTurnLease(upload.turnId)?.cancelReason, 'missing_after_reconnect');
      } finally {
        await server.close();
      }
    });

    it('expires a reopened completing lease through advanceTime and the real timer', async () => {
      let clock = 20_000;
      let disconnectWaiter: ReturnType<typeof createDeferred<unknown>> | null = null;
      const server = new ControlPlaneWssServer({
        now: () => clock,
        graceDisconnectMs: 10_000,
        onNodeDisconnected: (_nodeId, _reason, _ownerConnId, affected) => disconnectWaiter?.resolve(affected),
        onBeforeHelloAck: async (_node, frame) =>
          frame.activeLeases.filter((turn) => turn.state === 'completing').map((turn) => continueTurn(turn)),
        onHelloCommitted: async (_node, frame) =>
          frame.activeLeases.filter((turn) => turn.state === 'completing').map((turn) => continueTurn(turn)),
      });
      const nodeId = 'node-i5529-reopen';

      try {
        const first = await connectNode(server, nodeId);
        assert.equal(dispatch(server, nodeId, 'turn-reopen-clock').ok, true);
        assert.equal(server.cancelTurn('turn-reopen-clock', 'test_cancel').cancelled, true);
        first.pair.clientConn.close(1001, 'network_lost');
        disconnectWaiter = createDeferred();
        await disconnectWaiter.promise;

        const second = await connectNode(server, nodeId, [{ turnId: 'turn-reopen-clock', leaseEpoch: 1, state: 'completing' }]);
        assert.deepEqual(second.ack.reconciledLeases, [continueTurn({ turnId: 'turn-reopen-clock', leaseEpoch: 1, state: 'completing' })]);
        assert.equal(server.listReopenedActiveLeases(nodeId).length, 1);

        second.pair.clientConn.close(1001, 'second_disconnect');
        disconnectWaiter = createDeferred();
        const affected = await disconnectWaiter.promise as Array<{ turnId: string; state: string; graceExpiresAt: number | null }>;
        assert.equal(affected.find((turn) => turn.turnId === 'turn-reopen-clock')?.state, 'grace_disconnected');
        assert.equal(server.listReopenedActiveLeases(nodeId).length, 1);

        clock += 10_000;
        server.advanceTime(clock);
        assert.equal(server.listReopenedActiveLeases(nodeId).length, 0);
        assert.equal(server.getTurnLease('turn-reopen-clock')?.state, 'cancelled');

        const third = await connectNode(server, nodeId);
        const reassigned = dispatch(server, nodeId, 'turn-reopen-clock', 2);
        assert.equal(reassigned.ok, true);
        assert.equal(reassigned.lease?.leaseEpoch, 2);
        third.pair.clientConn.close(1001, 'test_done');
        disconnectWaiter = createDeferred();
        await disconnectWaiter.promise;
      } finally {
        await server.close();
      }

      // A short-grace server isolates the real timer path from the deterministic
      // clock test above. The callback must evict the shadow lease without a
      // caller needing to invoke getTurnLease or advanceTime.
      let timerDisconnectWaiter: ReturnType<typeof createDeferred<unknown>> | null = null;
      const timerServer = new ControlPlaneWssServer({
        graceDisconnectMs: 25,
        onNodeDisconnected: (_nodeId, _reason, _ownerConnId, affected) => timerDisconnectWaiter?.resolve(affected),
        onBeforeHelloAck: async (_node, frame) =>
          frame.activeLeases.filter((turn) => turn.state === 'completing').map((turn) => continueTurn(turn)),
        onHelloCommitted: async (_node, frame) =>
          frame.activeLeases.filter((turn) => turn.state === 'completing').map((turn) => continueTurn(turn)),
      });
      try {
        const first = await connectNode(timerServer, nodeId);
        assert.equal(dispatch(timerServer, nodeId, 'turn-reopen-timer').ok, true);
        assert.equal(timerServer.cancelTurn('turn-reopen-timer', 'test_cancel').cancelled, true);
        timerDisconnectWaiter = createDeferred();
        first.pair.clientConn.close(1001, 'network_lost');
        await timerDisconnectWaiter.promise;
        const second = await connectNode(timerServer, nodeId, [{ turnId: 'turn-reopen-timer', leaseEpoch: 1, state: 'completing' }]);
        assert.equal(timerServer.listReopenedActiveLeases(nodeId).length, 1);
        timerDisconnectWaiter = createDeferred();
        second.pair.clientConn.close(1001, 'second_disconnect');
        await timerDisconnectWaiter.promise;
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(timerServer.listReopenedActiveLeases(nodeId).length, 0);
        assert.equal(timerServer.getTurnLease('turn-reopen-timer')?.state, 'cancelled');
      } finally {
        await timerServer.close();
      }
    });
  });
});
