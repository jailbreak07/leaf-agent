import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { describe, it } from 'node:test';
import {
  ControlPlaneWssServer,
  GatewayNodeTurnDispatcher,
  PROTOCOL_VERSION,
  encodeFrame,
} from '../src/index.ts';
import { createFakeConn } from './helpers/wss.ts';

describe('control-plane WSS server & turn dispatcher bounded state maps', () => {
  it('caps disconnected node tombstones at 256 LRU while keeping connected nodes, and bounds helloSeq/revocation maps', async (t) => {
    const server = new ControlPlaneWssServer();
    t.after(async () => { await server.close(); });

    // Connect one persistent live node that must never be evicted
    const live = createFakeConn();
    server.attachConnection(live.conn);
    live.receive(
      encodeFrame({
        type: 'node.hello',
        protocolVersion: PROTOCOL_VERSION,
        nodeId: 'node-live-anchor',
        os: 'linux',
        arch: 'x64',
        runtimes: [],
        activeLeases: [],
        ts: Date.now(),
      }),
    );
    await new Promise((r) => setImmediate(r));

    // Churn 300 ephemeral nodes connecting and disconnecting
    for (let i = 0; i < 300; i += 1) {
      const nodeId = `node-ephemeral-${i}`;
      const fake = createFakeConn();
      server.attachConnection(fake.conn);
      fake.receive(
        encodeFrame({
          type: 'node.hello',
          protocolVersion: PROTOCOL_VERSION,
          nodeId,
          os: 'linux',
          arch: 'x64',
          runtimes: [],
          activeLeases: [],
          ts: Date.now(),
        }),
      );
      await new Promise((r) => setImmediate(r));
      fake.conn.close(1000, 'done');
    }
    await new Promise((r) => setImmediate(r));

    const nodes = server.listNodes();
    const connected = nodes.filter((n) => n.connected);
    const disconnected = nodes.filter((n) => !n.connected);
    assert.equal(connected.length, 1);
    assert.equal(connected[0]?.nodeId, 'node-live-anchor');
    assert.equal(disconnected.length, 256, 'disconnected tombstones must be capped at 256 LRU');
    assert.equal(server.getNode('node-ephemeral-0'), null, 'oldest disconnected tombstone should be evicted');
    assert.ok(server.getNode('node-ephemeral-299'), 'most recent disconnected tombstone should be kept');

    // Churn 1,200 revocations for non-existent nodes and verify revocationEpochByNode is bounded <= 1024
    for (let i = 0; i < 1200; i += 1) {
      server.disconnectNode(`revoked-${i}`, 'revoked');
    }
    const internal = server as unknown as {
      helloSeqByNode: Map<string, number>;
      revocationEpochByNode: Map<string, number>;
    };
    assert.ok(internal.helloSeqByNode.size <= 1, 'disconnected nodes should be pruned from helloSeqByNode');
    assert.ok(internal.revocationEpochByNode.size <= 1024, `expected <= 1024 revocation epochs, got ${internal.revocationEpochByNode.size}`);
  });

  it('bounds and clears reconciledNodeWakeEpoch, reopenedCancelledTurnIds, and budgetBlockedNotified on GatewayNodeTurnDispatcher', async () => {
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: {
        listNodes: () => [],
        getLiveNode: () => null,
        connectedNodeIds: () => [],
        dispatchTurn: () => ({ ok: false, reason: 'offline' }),
        cancelTurn: () => false,
        onLeaseTransition: () => () => {},
      } as unknown as ConstructorParameters<typeof GatewayNodeTurnDispatcher>[0]['nodeBridge'],
      rpc: async () => ({ ok: true }),
    });

    const internal = dispatcher as unknown as {
      reconciledNodeWakeEpoch: Map<string, number>;
      reopenedCancelledTurnIds: Set<string>;
      budgetBlockedNotified: Map<string, string>;
      notifyBudgetBlocked: (
        detail: { reason: string; period: string; resetAt: number },
        actorId: string,
        issueId: string | undefined,
        now: number,
      ) => void;
    };

    // Trigger wakeEpoch > 0 and register 1,200 nodes
    dispatcher.notifySystemWake(10_000, 1_700_000_000_000);
    for (let i = 0; i < 1200; i += 1) {
      dispatcher.onNodeRegistered({ nodeId: `n-${i}` } as Parameters<typeof dispatcher.onNodeRegistered>[0]);
    }
    assert.equal(internal.reconciledNodeWakeEpoch.size, 1024);

    // Another system wake clears stale prior-epoch entries immediately
    dispatcher.notifySystemWake(10_000, 1_700_000_020_000);
    assert.equal(internal.reconciledNodeWakeEpoch.size, 0);

    // Budget blocked notifications are bounded at 1,024 LRU and cleaned on forgetActor
    for (let i = 0; i < 1200; i += 1) {
      internal.notifyBudgetBlocked(
        { reason: 'daily limit', period: 'daily', resetAt: 1_700_086_400_000 },
        `actor-${i}`,
        undefined,
        1_700_000_020_000,
      );
    }
    assert.equal(internal.budgetBlockedNotified.size, 1024);
    assert.equal(internal.budgetBlockedNotified.has('actor-1199'), true);
    dispatcher.forgetActor('actor-1199');
    assert.equal(internal.budgetBlockedNotified.has('actor-1199'), false);

    // stop() clears all three maps/sets
    internal.reopenedCancelledTurnIds.add('turn-reopen-1');
    dispatcher.onNodeRegistered({ nodeId: 'n-keep' } as Parameters<typeof dispatcher.onNodeRegistered>[0]);
    await dispatcher.stop();
    assert.equal(internal.reopenedCancelledTurnIds.size, 0);
    assert.equal(internal.reconciledNodeWakeEpoch.size, 0);
    assert.equal(internal.budgetBlockedNotified.size, 0);
  });

  it('does not apply the remote no-progress lease timeout to a quiet local-fs turn', async () => {
    let cancelCalls = 0;
    const now = 1_200_001;
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: {
        listNodes: () => [],
        getLiveNode: () => null,
        connectedNodeIds: () => [],
        getTurnLease: () => ({
          turnId: 'turn-local-quiet', nodeId: 'node-local', leaseEpoch: 1, state: 'connected',
          createdAt: 0, updatedAt: 0, disconnectedAt: null, graceExpiresAt: null, completedAt: null,
        }),
        dispatchTurn: () => ({ ok: false, reason: 'offline' }),
        cancelTurn: () => { cancelCalls += 1; return true; },
        onLeaseTransition: () => () => {},
      } as unknown as ConstructorParameters<typeof GatewayNodeTurnDispatcher>[0]['nodeBridge'],
      remoteNoProgressTimeoutMs: 1_200_000,
      now: () => now,
      rpc: async () => ({ ok: true }),
    });
    const internal = dispatcher as unknown as {
      dispatchedByActor: Map<string, {
        turnId: string; nodeId: string; agentType: string; dispatchedAt: number; nodeLastSeenAt: number;
        oldestInboxSeq: number | null; ackedAt: number | null; transportMode: 'local-fs' | 'remote-cas';
        effort?: 'high' | 'persistent'; maxDurationMs?: number;
      }>;
      pruneDispatchedGuards: (ts: number) => boolean;
      resolveNoProgressTimeoutMs: (rec: {
        transportMode: 'local-fs' | 'remote-cas';
        effort?: 'high' | 'persistent';
        maxDurationMs?: number;
      }) => number;
    };
    const rec = {
      turnId: 'turn-local-quiet', nodeId: 'node-local', agentType: 'default',
      dispatchedAt: 0, nodeLastSeenAt: 0, oldestInboxSeq: null, ackedAt: 0, transportMode: 'local-fs' as const,
    };
    internal.dispatchedByActor.set('actor-local-quiet', rec);

    assert.equal(internal.resolveNoProgressTimeoutMs(rec), 0);
    assert.equal(internal.resolveNoProgressTimeoutMs({ transportMode: 'remote-cas', effort: 'high' }), 20 * 60_000);
    assert.equal(internal.resolveNoProgressTimeoutMs({ transportMode: 'remote-cas', effort: 'persistent' }), 40 * 60_000);
    assert.equal(
      internal.resolveNoProgressTimeoutMs({ transportMode: 'remote-cas', effort: 'persistent', maxDurationMs: 30 * 60_000 }),
      30 * 60_000,
    );
    internal.pruneDispatchedGuards(now);
    assert.equal(cancelCalls, 0, 'a quiet local-fs turn must not be cancelled by the remote lease watchdog');
    assert.equal(internal.dispatchedByActor.get('actor-local-quiet'), rec);
    await dispatcher.stop();
  });

  it('rate-limits invalid-auth /ws/node upgrades per peer (respecting trustProxy) and enforces maxConnections cap', async (t) => {
    const rawUpgrade = (
      port: number,
      extraHeaders: Record<string, string> = {},
      keepOpen = false,
    ): Promise<{ status: number; headers: Record<string, string>; socket?: net.Socket }> =>
      new Promise((resolve, reject) => {
        const key = crypto.randomBytes(16).toString('base64');
        const sock = net.createConnection({ host: '127.0.0.1', port });
        let buf = '';
        let settled = false;
        const finish = (res: { status: number; headers: Record<string, string>; socket?: net.Socket }) => {
          if (settled) return;
          settled = true;
          sock.off('data', onData);
          sock.off('error', onError);
          if (!keepOpen || res.status !== 101) sock.destroy();
          resolve(res);
        };
        const onData = (chunk: Buffer) => {
          buf += chunk.toString('latin1');
          const endIdx = buf.indexOf('\r\n\r\n');
          if (endIdx === -1) return;
          const lines = buf.slice(0, endIdx).split('\r\n');
          const status = Number.parseInt(lines[0]?.split(' ')[1] ?? '0', 10);
          const headers: Record<string, string> = {};
          for (const line of lines.slice(1)) {
            const sep = line.indexOf(':');
            if (sep > 0) headers[line.slice(0, sep).trim().toLowerCase()] = line.slice(sep + 1).trim();
          }
          finish({ status, headers, ...(keepOpen && status === 101 ? { socket: sock } : {}) });
        };
        const onError = (err: Error) => {
          if (!settled) { settled = true; reject(err); }
        };
        sock.on('data', onData);
        sock.on('error', onError);
        sock.on('connect', () => {
          const lines = [
            'GET /ws/node HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${key}`,
            'Sec-WebSocket-Version: 13',
            ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
            '',
            '',
          ];
          sock.write(lines.join('\r\n'));
        });
      });

    // 1. Default per-peer invalid-auth burst (30 attempts): first 20 -> 401, next 10 -> 429 with Retry-After.
    const defaultServer = new ControlPlaneWssServer({ nodeTokens: { n1: 'valid-secret' } });
    const defaultAddr = await defaultServer.listen();
    t.after(async () => { await defaultServer.close(); });

    const statuses: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const res = await rawUpgrade(defaultAddr.port, { Authorization: 'Bearer wrong-token' });
      statuses.push(res.status);
      if (res.status === 429) {
        assert.ok(Number(res.headers['retry-after']) >= 1, '429 response must include positive Retry-After');
      }
    }
    assert.equal(statuses.filter((s) => s === 401).length, 20);
    assert.equal(statuses.filter((s) => s === 429).length, 10);

    // 2. Spoofed X-Forwarded-For is ignored when trustProxy is false, but respected when trustProxy is 'loopback'.
    const untrustedProxyServer = new ControlPlaneWssServer({
      nodeTokens: { n1: 'valid-secret' },
      authFailRateLimitMax: 2,
      trustProxy: false,
    });
    const untrustedAddr = await untrustedProxyServer.listen();
    t.after(async () => { await untrustedProxyServer.close(); });

    assert.equal((await rawUpgrade(untrustedAddr.port, { Authorization: 'Bearer bad', 'X-Forwarded-For': '203.0.113.10' })).status, 401);
    assert.equal((await rawUpgrade(untrustedAddr.port, { Authorization: 'Bearer bad', 'X-Forwarded-For': '203.0.113.11' })).status, 401);
    assert.equal(
      (await rawUpgrade(untrustedAddr.port, { Authorization: 'Bearer bad', 'X-Forwarded-For': '203.0.113.12' })).status,
      429,
      'spoofed X-Forwarded-For must not bypass rate limiting when trustProxy is false',
    );

    const trustedProxyServer = new ControlPlaneWssServer({
      nodeTokens: { n1: 'valid-secret' },
      authFailRateLimitMax: 2,
      trustProxy: 'loopback',
    });
    const trustedAddr = await trustedProxyServer.listen();
    t.after(async () => { await trustedProxyServer.close(); });

    assert.equal((await rawUpgrade(trustedAddr.port, { Authorization: 'Bearer bad', 'X-Forwarded-For': '203.0.113.20' })).status, 401);
    assert.equal((await rawUpgrade(trustedAddr.port, { Authorization: 'Bearer bad', 'X-Forwarded-For': '203.0.113.20' })).status, 401);
    assert.equal((await rawUpgrade(trustedAddr.port, { Authorization: 'Bearer bad', 'X-Forwarded-For': '203.0.113.20' })).status, 429);
    assert.equal(
      (await rawUpgrade(trustedAddr.port, { Authorization: 'Bearer bad', 'X-Forwarded-For': '203.0.113.21' })).status,
      401,
      'distinct forwarded client IP must get its own rate-limit bucket under trustProxy=loopback',
    );

    // 3. maxConnections cap rejects excess concurrent /ws/node sockets with 503 and recovers after close.
    const cappedServer = new ControlPlaneWssServer({
      nodeTokens: { n1: 'valid-secret' },
      maxConnections: 2,
    });
    const cappedAddr = await cappedServer.listen();
    t.after(async () => { await cappedServer.close(); });

    const c1 = await rawUpgrade(cappedAddr.port, { Authorization: 'Bearer valid-secret' }, true);
    const c2 = await rawUpgrade(cappedAddr.port, { Authorization: 'Bearer valid-secret' }, true);
    t.after(() => { c1.socket?.destroy(); c2.socket?.destroy(); });
    assert.equal(c1.status, 101);
    assert.equal(c2.status, 101);

    const overflow = await rawUpgrade(cappedAddr.port, { Authorization: 'Bearer valid-secret' });
    assert.equal(overflow.status, 503);
    assert.equal(overflow.headers['retry-after'], '1');

    // Closing one active socket frees capacity for the next connection.
    c1.socket?.destroy();
    await new Promise((r) => setTimeout(r, 40));
    const c3 = await rawUpgrade(cappedAddr.port, { Authorization: 'Bearer valid-secret' }, true);
    t.after(() => { c3.socket?.destroy(); });
    assert.equal(c3.status, 101);
  });
});
