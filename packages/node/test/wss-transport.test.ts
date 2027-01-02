import { openNode24WebSocket, Rfc6455ServerConnection } from '../src/rfc6455.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GatewayServer } from '../../gateway/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { runNodeCli } from '../src/cli.ts';
import {
  ControlPlaneWssServer,
  GatewayNodeWssBridge,
  LeafNodeClient,
  LeafSigNonceCache,
  PROTOCOL_VERSION,
  classifyAuthFailure,
  createCombinedNodeAuthenticator,
  generateNodeEd25519Keypair,
  isRecoverableAuthFailureReason,
  isTransientAuthFailureReason,
  signLeafSigRequest,
  encodeFrame,
  type ControlHelloAckFrame,
  type LeaseReconcileDirective,
  type TurnAckFrame,
  type AuthResult,
  type TransportConnection,
  type TurnCompleteFrame,
  type TurnLeaseRecord,
} from '../src/index.ts';
import { createDeferred, waitFor, waitUntil } from './helpers/async.ts';
import { createFakeConn, createTcpProxy, makeScope, rawHttpUpgrade } from './helpers/wss.ts';

function makeMockConn() {
  const fake = createFakeConn();
  return {
    conn: fake.conn,
    sent: fake.sent,
    emitMessage: fake.receive,
    getCloseCode: () => fake.closedEvents[0]?.code,
    getCloseReason: () => fake.closedEvents[0]?.reason ?? '',
  };
}


/** Real-TCP fault-injection proxy for deterministic network-drop & lid-close tests (zero production hooks). */
describe('@leaf/node real-TCP WSS reverse-connect, anti-double-run, and CLI', () => {
  it('sends a runtime change that lands between hello and ACK at the same config revision', async () => {
    const nodeId = 'desktop-scan';
    const server = new ControlPlaneWssServer({
      onBeforeHelloAck: async () => {
        client.updateCapabilities({ capabilities: [], capabilityManifest: { turnCapabilities: {} } });
      },
    });
    const { url } = await server.listen();
    const client = new LeafNodeClient({
      nodeId, url, manifestRev: 4, capabilities: ['cli:codex'],
      capabilityManifest: { turnCapabilities: { codex: ['cli:codex'] } },
      onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      await client.connect();
      await waitFor(() => server.getNode(nodeId)?.capabilities?.length === 0, 1_000);
      assert.deepEqual(server.getNode(nodeId)?.capabilityManifest?.turnCapabilities, {});
      assert.equal(server.getNode(nodeId)?.manifestRev, 4);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('only updates runtime features and retains the build and policy constraints from hello', async () => {
    const nodeId = 'desktop-dynamic';
    const server = new ControlPlaneWssServer();
    const { url } = await server.listen();
    const fixed = ['desktop-build:disabled:desktop-builtin', 'remote-turn-policy'];
    let features = [...fixed, 'sandbox:codex:full_access'];
    const client = new LeafNodeClient({
      nodeId, url, os: 'darwin', arch: 'arm64', placement: 'desktop', transportMode: 'remote-cas',
      getFeatures: () => features,
      onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      await client.connect();
      features = ['desktop-build:ready:aarch64-apple-darwin', 'git-sync:v1', 'sandbox:ollama:read_only'];
      assert.ok(await client.sendCapabilityHeartbeat({ capabilities: ['desktop.build'] }));
      const updated = server.getNode(nodeId)!;
      assert.deepEqual(updated.features, [...fixed, 'git-sync:v1', 'sandbox:ollama:read_only']);
      assert.ok(!updated.capabilities?.includes('desktop.build'));
      features = [];
      assert.ok(await client.sendHeartbeatNow());
      assert.deepEqual(server.getNode(nodeId)?.features, fixed);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('reconnects after a silent TCP stall with no heartbeat ACKs', { timeout: 5000 }, async () => {
    const server = new ControlPlaneWssServer({ heartbeatIntervalMs: 100, idleTimeoutMs: 4000 });
    const proxy = await createTcpProxy((await server.listen()).port);
    const disconnected = createDeferred<string>();
    const reconnected = createDeferred();
    let connects = 0;
    const client = new LeafNodeClient({
      nodeId: 'silent-link', url: proxy.url, reconnectBaseMs: 20, reconnectMaxMs: 50,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onConnected: () => { if (++connects === 2) reconnected.resolve(); },
      onDisconnected: reason => disconnected.resolve(reason),
      onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      await client.connect();
      proxy.pauseExisting();
      assert.equal(await disconnected.promise, 'heartbeat_timeout');
      await reconnected.promise;
      assert.equal(await client.sendHeartbeatNow(), true);
    } finally {
      client.close();
      await proxy.close();
      await server.close();
    }
  });

  it('survives mid-turn real-TCP network drop and reconnects with authToken without duplicate execution', async () => {
    const disconnectDeferred = createDeferred<void>();
    const completionDeferred = createDeferred<TurnCompleteFrame>();
    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 5_000,
      graceDisconnectMs: 90_000,
      nodeTokens: { 'node-loopback-01': 'secret-node-1' },
      onNodeDisconnected: () => disconnectDeferred.resolve(),
      onTurnComplete: (f) => completionDeferred.resolve(f),
    });
    const addr = await server.listen();
    const proxy = await createTcpProxy(addr.port);

    const turnStarted = createDeferred<void>();
    const releaseTurn = createDeferred<void>();
    const reconnectAck = createDeferred<ControlHelloAckFrame>();
    let connectCount = 0;
    let executionCount = 0;
    const directives: LeaseReconcileDirective[] = [];

    const client = new LeafNodeClient({
      nodeId: 'node-loopback-01',
      url: proxy.url,
      authToken: 'secret-node-1',
      reconnectBaseMs: 25,
      reconnectMaxMs: 80,
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onConnected: (ack) => { connectCount += 1; if (connectCount === 2) reconnectAck.resolve(ack); },
      onReconcileDirective: (d) => directives.push(d),
      onTurn: async (_turn, signal) => {
        executionCount += 1;
        assert.equal(signal.aborted, false);
        turnStarted.resolve();
        await releaseTurn.promise;
        return {
          outcome: 'ok', outputSha256: 'c'.repeat(64),
          telemetry: { queueMs: 5, ttftMs: 40, toolMs: 120, exitAttribution: 'ok' },
        };
      },
    });

    try {
      const ack1 = await client.ensureConnected();
      assert.equal(ack1.nodeId, 'node-loopback-01');
      // ensureConnected is idempotent while connected
      assert.equal((await client.ensureConnected()).sessionId, ack1.sessionId);

      const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
      const dispatched = server.dispatchTurn({
        turnId: 'turn-drop-1', nodeId: 'node-loopback-01', agentType: 'default',
        actionScope: makeScope('verify drop and reconnect'), traceparent, telemetry: { queueMs: 5 },
      });
      assert.equal(dispatched.ok, true);
      await turnStarted.promise;
      assert.equal(executionCount, 1);

      // Abrupt real-TCP drop mid-turn (pause reconnect briefly so grace_disconnected assertions are deterministic)
      proxy.setAllowed(false);
      proxy.dropAll();
      await disconnectDeferred.promise;

      const disconnected = server.connections.snapshot();
      assert.equal(disconnected.active, 0);
      assert.equal(disconnected.totalDisconnects, 1);
      assert.equal(disconnected.lastDisconnect?.reason, 'socket_error');
      const leaseDuringDrop = server.getTurnLease('turn-drop-1')!;
      assert.equal(leaseDuringDrop.state, 'grace_disconnected');
      assert.equal(leaseDuringDrop.outcome, undefined);

      // Control Plane refuses duplicate dispatch while grace_disconnected
      const dupDuringDrop = server.dispatchTurn({
        turnId: 'turn-drop-1', nodeId: 'node-loopback-01', agentType: 'default', actionScope: makeScope('dup'),
      });
      assert.equal(dupDuringDrop.ok, false);
      if (!dupDuringDrop.ok) assert.equal(dupDuringDrop.reason, 'already_active');

      // Restore network: client auto-reconnects carrying active (turnId, leaseEpoch)
      proxy.setAllowed(true);
      const ack2 = await reconnectAck.promise;
      const recovered = server.connections.snapshot();
      assert.equal(recovered.active, 1);
      assert.equal(recovered.reconnectGaps.silent_under_5s + recovered.reconnectGaps.visible_over_5s, 1);
      assert.deepEqual(ack2.reconciledLeases, [{ turnId: 'turn-drop-1', leaseEpoch: 1, action: 'continue' }]);
      assert.equal(server.getTurnLease('turn-drop-1')?.state, 'connected');
      assert.equal(directives.some((d) => d.turnId === 'turn-drop-1' && d.action === 'continue'), true);

      // Subscribe via runner-facing onNotify to observe turn.complete_ack
      const completeAckSeen = createDeferred<void>();
      const unsub = client.onNotify((f) => {
        if (f.type === 'turn.complete_ack' && f.turnId === 'turn-drop-1') completeAckSeen.resolve();
      });

      releaseTurn.resolve();
      const complete = await completionDeferred.promise;
      await completeAckSeen.promise;
      unsub();

      assert.equal(executionCount, 1);
      assert.equal(complete.outcome, 'ok');
      assert.equal(complete.outputSha256, 'c'.repeat(64));
      assert.equal(complete.traceparent, traceparent);
      assert.equal(client.getActiveLeaseTokens().length, 0);
      assert.equal(server.getTurnLease('turn-drop-1')?.state, 'completed');
    } finally {
      await client.close();
      await proxy.close();
      await server.close();
    }
  });

  it('buffers local completion across real-TCP waiting_node prolonged offline and flushes on wake', async () => {
    const completionDeferred = createDeferred<TurnCompleteFrame>();
    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 5_000,
      graceDisconnectMs: 40,
      onTurnComplete: (f) => completionDeferred.resolve(f),
    });
    const addr = await server.listen();
    const proxy = await createTcpProxy(addr.port);

    const turnStarted = createDeferred<void>();
    const releaseTurn = createDeferred<void>();
    const turnBodyDone = createDeferred<void>();
    const waitingReached = createDeferred<void>();
    server.leaseMachine.onTransition((ev) => {
      if (ev.turnId === 'turn-offline-1' && ev.to === 'waiting_node') waitingReached.resolve();
    });

    const client = new LeafNodeClient({
      nodeId: 'node-laptop-offline',
      url: proxy.url,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => {
        turnStarted.resolve();
        await releaseTurn.promise;
        queueMicrotask(() => turnBodyDone.resolve());
        return { outcome: 'ok', telemetry: { exitAttribution: 'finished_offline' } };
      },
    });

    try {
      await client.connect();
      assert.equal(server.dispatchTurn({
        turnId: 'turn-offline-1', nodeId: 'node-laptop-offline', agentType: 'default',
        actionScope: makeScope('finish offline then flush'),
      }).ok, true);
      await turnStarted.promise;

      // Simulate lid close: refuse new TCP connections and kill active TCP socket
      proxy.setAllowed(false);
      proxy.dropAll();

      await waitingReached.promise;
      assert.equal(server.getTurnLease('turn-offline-1')?.state, 'waiting_node');
      assert.equal(server.getTurnLease('turn-offline-1')?.outcome, undefined);

      // Finish locally while offline; deterministic microtask wait until buffered as completing
      releaseTurn.resolve();
      await turnBodyDone.promise;
      await Promise.resolve();
      assert.deepEqual(client.getActiveLeaseTokens(), [{ turnId: 'turn-offline-1', leaseEpoch: 1, state: 'completing' }]);

      // Wake laptop: client reconnects, advertises completing lease, flushes turn.complete & gets turn.complete_ack
      const completeAckSeen = createDeferred<void>();
      client.onNotify((f) => { if (f.type === 'turn.complete_ack') completeAckSeen.resolve(); });
      proxy.setAllowed(true);

      const done = await completionDeferred.promise;
      await completeAckSeen.promise;
      assert.equal(done.outcome, 'ok');
      assert.equal(done.telemetry?.exitAttribution, 'finished_offline');
      assert.equal(server.getTurnLease('turn-offline-1')?.state, 'completed');
      assert.equal(client.getActiveLeaseTokens().length, 0);
    } finally {
      await client.close();
      await proxy.close();
      await server.close();
    }
  });

  it('uses the v1 capacity NACK for busy on a legacy gateway and confirms the lease without a second settlement', async () => {
    const acks: TurnAckFrame[] = [];
    const completed: TurnCompleteFrame[] = [];
    const server = new ControlPlaneWssServer({
      onTurnAck: frame => acks.push(frame),
      onTurnComplete: frame => completed.push(frame),
    });
    const { url } = await server.listen();
    const client = new LeafNodeClient({
      nodeId: 'legacy-peer', url, transportMode: 'local-fs',
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async turn => turn.leaseEpoch === 1 ? { outcome: 'busy' } : { outcome: 'error', error: 'driver_failed' },
    });
    const receipts: number[] = [];
    client.onNotify(frame => {
      if (frame.type === 'turn.complete_ack' && frame.accepted !== false) receipts.push(frame.leaseEpoch!);
    });
    const input = { turnId: 'queued', actorId: 'worker', nodeId: client.nodeId, agentType: 'default', actionScope: makeScope('queued') };
    try {
      await client.connect();
      assert.ok(server.dispatchTurn(input).ok);
      await waitFor(() => receipts.length === 1);
      assert.deepEqual(acks.map(a => [a.accepted, a.reason]), [[true, undefined], [false, 'no_capacity']]);
      assert.equal(server.getTurnLease('queued')?.cancelReason, 'node_nack:no_capacity');
      assert.equal(completed.length, 0);
      assert.equal(client.getPendingCompletionCount(), 0);
      // The first receipt precedes the retry floor. A new turn ID for the
      // same actor gets a plain NACK, while another actor can run immediately.
      assert.ok(server.dispatchTurn({ ...input, turnId: 'retry' }).ok);
      await waitFor(() => acks.length >= 3);
      assert.deepEqual(acks.slice(2).map(a => [a.accepted, a.reason]), [[false, 'no_capacity']]);
      assert.ok(server.dispatchTurn({ ...input, actorId: 'root' }).ok);
      await waitFor(() => receipts.length === 2);
      assert.deepEqual(receipts, [1, 2]);
      assert.deepEqual(completed.map(f => [f.outcome, f.error]), [['error', 'driver_failed']]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('releases server lease on turn.ack(accepted: false) so turnId is never stuck already_active', async () => {
    const nackSeen = createDeferred<TurnAckFrame>();
    const complete1 = createDeferred<TurnCompleteFrame>();
    const complete2 = createDeferred<TurnCompleteFrame>();
    const server = new ControlPlaneWssServer({
      onTurnAck: (f) => { if (!f.accepted) nackSeen.resolve(f); },
      onTurnComplete: (f) => {
        if (f.turnId === 'turn-cap-1') complete1.resolve(f);
        if (f.turnId === 'turn-cap-2') complete2.resolve(f);
      },
    });
    const addr = await server.listen();
    const t1Started = createDeferred<void>();
    const t1Release = createDeferred<void>();

    const client = new LeafNodeClient({
      nodeId: 'node-cap',
      url: addr.url,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async (turn) => {
        if (turn.turnId === 'turn-cap-1') {
          t1Started.resolve();
          await t1Release.promise;
        }
        return { outcome: 'ok' };
      },
    });

    try {
      await client.connect();
      assert.equal(server.dispatchTurn({ turnId: 'turn-cap-1', nodeId: 'node-cap', agentType: 'default', actionScope: makeScope('first') }).ok, true);
      await t1Started.promise;

      // Second turn exceeds maxConcurrency=1 -> client NACKs with no_capacity
      assert.equal(server.dispatchTurn({ turnId: 'turn-cap-2', nodeId: 'node-cap', agentType: 'default', actionScope: makeScope('second') }).ok, true);
      const nack = await nackSeen.promise;
      assert.equal(nack.reason, 'no_capacity');
      assert.equal(server.getTurnLease('turn-cap-2')?.state, 'cancelled');

      // Free slot, then re-dispatch turn-cap-2 cleanly with leaseEpoch = 2!
      t1Release.resolve();
      await complete1.promise;
      const retry = server.dispatchTurn({ turnId: 'turn-cap-2', nodeId: 'node-cap', agentType: 'default', actionScope: makeScope('second retry') });
      assert.equal(retry.ok, true);
      if (retry.ok) assert.equal(retry.lease.leaseEpoch, 2);
      const done2 = await complete2.promise;
      assert.equal(done2.leaseEpoch, 2);
      assert.equal(done2.outcome, 'ok');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('prevents client epoch-bump double-run and leaks zero concurrency slots', async () => {
    const nacks: TurnAckFrame[] = [];
    const nackDeferred = createDeferred<TurnAckFrame>();
    const server = new ControlPlaneWssServer({
      onTurnAck: (f) => { if (!f.accepted) { nacks.push(f); nackDeferred.resolve(f); } },
    });
    const addr = await server.listen();

    let concurrent = 0;
    let maxConcurrent = 0;
    const epoch1Started = createDeferred<void>();
    const epoch1Aborted = createDeferred<void>();
    const epoch1Done = createDeferred<void>();

    const client = new LeafNodeClient({
      nodeId: 'node-epoch-bump',
      url: addr.url,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async (_turn, signal) => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        epoch1Started.resolve();
        await new Promise<void>((res) => signal.addEventListener('abort', () => { epoch1Aborted.resolve(); res(); }));
        concurrent -= 1;
        queueMicrotask(() => epoch1Done.resolve());
        return { outcome: 'cancelled' };
      },
    });

    try {
      await client.connect();
      assert.equal(server.dispatchTurn({
        turnId: 'turn-bump', nodeId: 'node-epoch-bump', agentType: 'default', actionScope: makeScope('epoch 1'),
      }).ok, true);
      await epoch1Started.promise;
      assert.equal(client.getRuntimes()[0]!.availableConcurrency, 0);

      // Cancel server-side & re-dispatch epoch 2 while epoch 1 is still running on client!
      // Inject epoch 2 turn.assign directly over active connection to simulate race
      server.leaseMachine.cancelTurn('turn-bump', 'sim_race', 1);
      const d2 = server.dispatchTurn({
        turnId: 'turn-bump', nodeId: 'node-epoch-bump', agentType: 'default', actionScope: makeScope('epoch 2'),
      });
      assert.equal(d2.ok, true);
      if (d2.ok) assert.equal(d2.lease.leaseEpoch, 2);

      const nack = await nackDeferred.promise;
      assert.equal(nack.turnId, 'turn-bump');
      assert.equal(nack.leaseEpoch, 2);
      assert.equal(nack.reason, 'already_running_draining');
      await epoch1Aborted.promise;
      await epoch1Done.promise;
      assert.equal(maxConcurrent, 1);
      assert.equal(client.getRuntimes()[0]!.availableConcurrency, 1);
      assert.equal(server.getTurnLease('turn-bump')?.state, 'cancelled');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('recovers stranded leases via missingTurnIds when a crashed node reconnects with activeLeases: []', async () => {
    const missingSeen = createDeferred<{ nodeId: string; missing: string[] }>();
    const server = new ControlPlaneWssServer({
      onMissingTurns: (nodeId, missing) => missingSeen.resolve({ nodeId, missing }),
    });
    const addr = await server.listen();

    const started = createDeferred<void>();
    const client1 = new LeafNodeClient({
      nodeId: 'node-crash',
      url: addr.url,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async (_turn, signal) => {
        started.resolve();
        await new Promise<void>((res) => signal.addEventListener('abort', () => res()));
        return { outcome: 'cancelled' };
      },
    });
    const client2 = new LeafNodeClient({
      nodeId: 'node-crash',
      url: addr.url,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
    });

    try {
      await client1.connect();
      assert.equal(server.dispatchTurn({
        turnId: 'turn-crashed', nodeId: 'node-crash', agentType: 'default', actionScope: makeScope('will crash'),
      }).ok, true);
      await started.promise;

      // Node process crashes & restarts fresh (activeLeases: [])
      await client1.close();
      await client2.connect();

      const missing = await missingSeen.promise;
      assert.equal(missing.nodeId, 'node-crash');
      assert.deepEqual(missing.missing, ['turn-crashed']);
      assert.equal(server.getTurnLease('turn-crashed')?.state, 'cancelled');

      // Stranded turn can now be cleanly re-dispatched with leaseEpoch = 2
      const redispatched = server.dispatchTurn({
        turnId: 'turn-crashed', nodeId: 'node-crash', agentType: 'default', actionScope: makeScope('recovered run'),
      });
      assert.equal(redispatched.ok, true);
      if (redispatched.ok) assert.equal(redispatched.lease.leaseEpoch, 2);
    } finally {
      await client1.close();
      await client2.close();
      await server.close();
    }
  });

  it('aborts stale turn on reconnect when cancelled while disconnected, and cleans up connectWaiters on close()', async () => {
    const server = new ControlPlaneWssServer({ heartbeatIntervalMs: 5_000, graceDisconnectMs: 90_000 });
    const addr = await server.listen();
    const proxy = await createTcpProxy(addr.port);

    const turnStarted = createDeferred<void>();
    const turnAborted = createDeferred<void>();
    const disconnected = createDeferred<void>();
    const secondAck = createDeferred<ControlHelloAckFrame>();
    let connects = 0;

    const client = new LeafNodeClient({
      nodeId: 'node-stale-abort',
      url: proxy.url,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onConnected: (ack) => { connects += 1; if (connects === 2) secondAck.resolve(ack); },
      onDisconnected: () => disconnected.resolve(),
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
      assert.equal(server.dispatchTurn({
        turnId: 'turn-stale-1', nodeId: 'node-stale-abort', agentType: 'default',
        actionScope: makeScope('cancel while disconnected'),
      }).ok, true);
      await turnStarted.promise;

      proxy.setAllowed(false);
      proxy.dropAll();
      await disconnected.promise;

      assert.equal(server.cancelTurn('turn-stale-1', 'cancelled_during_outage').cancelled, true);
      proxy.setAllowed(true);

      const ack = await secondAck.promise;
      assert.equal(ack.reconciledLeases[0]?.action, 'cancel_stale');
      await turnAborted.promise;

      // Verify close() rejects pending connect() waiters immediately
      const deadClient = new LeafNodeClient({
        nodeId: 'node-dead', url: 'ws://127.0.0.1:1/ws/node', reconnectBaseMs: 1_000,
        runtimes: [], onTurn: async () => ({ outcome: 'ok' }),
      });
      const pending = deadClient.connect(10_000);
      await deadClient.close();
      await assert.rejects(() => pending, /LeafNodeClient closed/);
    } finally {
      await client.close();
      await proxy.close();
      await server.close();
    }
  });

  it('validates `leaf node` CLI: info JSON hygiene, strict unknown flag rejection, and fail-fast connect', async () => {
    const capture = async (args: string[]) => {
      let stdout = '';
      let stderr = '';
      const code = await runNodeCli(args, {
        env: {},
        stdout: chunk => { stdout += chunk; },
        stderr: chunk => { stderr += chunk; },
      });
      return { code, stdout, stderr };
    };

    const info = await capture(['info', '--node-id', 'node-cli-test', '--agent', 'codex:3', '--json']);
    assert.equal(info.code, 0);
    const parsed = JSON.parse(info.stdout.trim()) as Record<string, unknown>;
    assert.equal(parsed.nodeId, 'node-cli-test');
    assert.equal('hostId' in parsed, false);
    assert.equal('accountId' in parsed, false);

    // Unknown forbidden flag `--host-id` rejected cleanly with exit code 2
    const unknownFlag = await capture(['info', '--host-id', 'h1']);
    assert.equal(unknownFlag.code, 2);
    assert.match(unknownFlag.stderr, /--host-id|Unknown option/i);

    // `leaf node connect` fails fast with exit code 2 instead of silently ACKing fake turns
    const connectRes = await capture(['connect', '--url', 'ws://127.0.0.1:9999/ws/node']);
    assert.equal(connectRes.code, 2);
    assert.match(connectRes.stderr, /execution runtime|onTurn/i);

    // Unused encodeFrame sanity check to satisfy unused import lint if any
    assert.ok(encodeFrame({ type: 'control.heartbeat_ack', nodeId: 'n', ts: 1 }).includes('control.heartbeat_ack'));
  });
});

it('surfaces closed WebSocket sends and rolls back dispatch on a socket write error', async () => {
  const server = new ControlPlaneWssServer({ nodeTokens: { node1: 'secret', node2: 'other' } });
  const { url } = await server.listen();
  const clients = ['node1', 'node2'].map(nodeId => new LeafNodeClient({
    nodeId, url, authToken: nodeId === 'node1' ? 'secret' : 'other', reconnectBaseMs: 60_000,
    runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
    onTurn: async () => ({ outcome: 'ok' }),
  }));
  try {
    const ws = await openNode24WebSocket(url, { authToken: 'secret' });
    ws.close();
    assert.throws(() => ws.send('test'), /not open/);
    await Promise.all(clients.map(client => client.connect(5000)));
    const conn = server['activeConns'].get('node1');
    assert.ok(conn instanceof Rfc6455ServerConnection);
    conn['socket'].write = () => { throw new Error('EPIPE'); };
    const req = { turnId: 'turn-write', agentType: 'default', actionScope: makeScope('retry') };
    assert.throws(() => server.dispatchTurn({ ...req, nodeId: 'node1' }), /EPIPE/);
    assert.throws(() => conn.send('test'), /not open/);
    assert.equal(server.getTurnLease(req.turnId)?.state, 'cancelled');
    assert.equal(server.dispatchTurn({ ...req, nodeId: 'node2' }).ok, true);
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await server.close();
  }
});

it('releases the slot and reconnects when the WebSocket closes before turn.ack', { timeout: 5000 }, async () => {
  const server = new ControlPlaneWssServer();
  const { url } = await server.listen();
  const disconnected = createDeferred<string>();
  const reconnected = createDeferred();
  let connects = 0;
  let executions = 0;
  const client = new LeafNodeClient({
    nodeId: 'node-ack', url, reconnectBaseMs: 20, reconnectMaxMs: 50,
    runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
    onConnected: () => { if (++connects === 2) reconnected.resolve(); },
    onDisconnected: reason => disconnected.resolve(reason),
    onTurn: async () => { executions++; return { outcome: 'ok' }; },
  });
  client.onNotify(frame => {
    if (frame.type === 'turn.assign') client['conn']?.close(1000, 'before_ack');
  });
  try {
    await client.connect();
    assert.ok(server.dispatchTurn({
      nodeId: 'node-ack', turnId: 'turn-ack', agentType: 'default', actionScope: makeScope('ack failure'),
    }).ok);
    assert.equal(await disconnected.promise, 'turn_ack_send_error');
    await reconnected.promise;
    assert.equal(client.getRuntimes()[0]?.availableConcurrency, 1);
    assert.deepEqual(client.getActiveLeaseTokens(), []);
    assert.equal(executions, 0);
  } finally {
    await client.close();
    await server.close();
  }
});

it('rolls back heartbeat sequence when the connection closes during send', async () => {
  const server = new ControlPlaneWssServer();
  const { url } = await server.listen();
  const client = new LeafNodeClient({ nodeId: 'node-heartbeat', url, runtimes: [], onTurn: async () => ({ outcome: 'ok' }) });
  try {
    await client.connect();
    const conn = client['conn']!;
    const send = conn.send.bind(conn);
    conn.send = payload => {
      conn.close(1000, 'before_heartbeat');
      send(payload);
    };
    const pending = client.sendHeartbeatNow();
    assert.equal(client['heartbeat']['heartbeatsSent'], 0);
    assert.equal(await pending, false);
  } finally {
    await client.close();
    await server.close();
  }
});

function makeEpipeError(msg = 'write EPIPE'): NodeJS.ErrnoException {
  const err = new Error(msg) as NodeJS.ErrnoException;
  err.code = 'EPIPE';
  return err;
}


interface WssServerInternals {
  activeConns: Map<string, TransportConnection>;
  connsByNode: Map<string, Set<TransportConnection>>;
  allConns: Set<TransportConnection>;
  connByOwnerId: Map<string, TransportConnection>;
  activeOwnerConnByNode: Map<string, string>;
  closeSchedulerByConn: Map<TransportConnection, (reason: string) => void>;
}

interface Rfc6455Internals {
  socket: { write: (chunk: unknown) => boolean };
}

function injectHalfOpenEpipe(server: ControlPlaneWssServer, nodeId: string): Rfc6455ServerConnection {
  const internals = server as unknown as WssServerInternals;
  const conn = internals.activeConns.get(nodeId);
  assert.ok(conn instanceof Rfc6455ServerConnection, `expected Rfc6455ServerConnection for ${nodeId}`);
  const rfcInternals = conn as unknown as Rfc6455Internals;
  rfcInternals.socket.write = () => {
    throw makeEpipeError();
  };
  return conn;
}

function createMockHalfOpenConn(opts: { closeThrows?: boolean; emitCloseOnClose?: boolean } = {}) {
  let open = true;
  let throwOnNextSend = false;
  let msgHandler: ((raw: string) => void) | null = null;
  let closeHandler: ((code: number, reason: string) => void) | null = null;
  const sent: string[] = [];
  const closedEvents: Array<{ code: number; reason: string }> = [];

  const conn: TransportConnection = {
    isOpen: () => open,
    send: (raw: string) => {
      if (!open) throw new Error('WebSocket is not open');
      if (throwOnNextSend) throw makeEpipeError();
      sent.push(raw);
    },
    close: (code = 1000, reason = '') => {
      closedEvents.push({ code, reason });
      if (opts.closeThrows) {
        const err = new Error('close ECONNRESET') as NodeJS.ErrnoException;
        err.code = 'ECONNRESET';
        throw err;
      }
      if (!open) return;
      open = false;
      if (opts.emitCloseOnClose !== false) {
        closeHandler?.(code, reason);
      }
    },
    onError: () => {},
    onMessage: (cb) => {
      msgHandler = cb;
    },
    onClose: (cb) => {
      closeHandler = cb;
    },
  };

  return {
    conn,
    sent,
    closedEvents,
    isOpen: () => open,
    failSends: () => {
      throwOnNextSend = true;
    },
    receive: (raw: string) => msgHandler?.(raw),
  };
}

describe('ControlPlaneWssServer.cancelTurn half-open write failure handling', () => {
  it('1) catches EPIPE on real Rfc6455ServerConnection without throwing, cleans up server state and transitions sibling turns', async () => {
    const reportedErrors: Array<{ context: string; err: unknown }> = [];
    const disconnects: Array<{ nodeId: string; reason: string; affectedTurnIds: string[] }> = [];
    const server = new ControlPlaneWssServer({
      nodeTokens: { 'node-half-open': 'tok-1' },
      onError: (context, err) => reportedErrors.push({ context, err }),
      onNodeDisconnected: (nodeId, reason, _ownerConnId, affected: TurnLeaseRecord[]) => {
        disconnects.push({ nodeId, reason, affectedTurnIds: affected.map((l) => l.turnId) });
      },
    });
    const { url } = await server.listen();
    const client = new LeafNodeClient({
      nodeId: 'node-half-open',
      url,
      authToken: 'tok-1',
      reconnectBaseMs: 60_000,
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async (_turn, signal) => {
        await new Promise<void>((res) => {
          if (signal.aborted) { res(); return; }
          signal.addEventListener('abort', () => res(), { once: true });
        });
        return { outcome: 'cancelled' };
      },
    });

    try {
      await client.connect(5_000);
      assert.equal(
        server.dispatchTurn({
          turnId: 'turn-epipe-1',
          nodeId: 'node-half-open',
          agentType: 'default',
          actionScope: makeScope('turn 1'),
        }).ok,
        true,
      );
      assert.equal(
        server.dispatchTurn({
          turnId: 'turn-sibling-2',
          nodeId: 'node-half-open',
          agentType: 'default',
          actionScope: makeScope('turn 2'),
        }).ok,
        true,
      );

      const conn = injectHalfOpenEpipe(server, 'node-half-open');
      assert.equal(conn.isOpen(), true, 'socket must still appear open before write');

      // cancelTurn must catch EPIPE, return cancelled result, and run disconnect cleanup cleanly
      const cancelRes = server.cancelTurn('turn-epipe-1', 'credential_revoked');
      assert.equal(cancelRes.cancelled, true);
      assert.equal(cancelRes.lease.state, 'cancelled');
      assert.equal(cancelRes.lease.cancelReason, 'credential_revoked');

      assert.equal(reportedErrors.length, 1);
      assert.equal(reportedErrors[0]?.context, 'cancelTurn:node-half-open:turn-epipe-1');
      assert.equal((reportedErrors[0]?.err as NodeJS.ErrnoException).code, 'EPIPE');

      assert.equal(conn.isOpen(), false);
      assert.deepEqual(server.connectedNodeIds(), []);
      assert.equal(server.getLiveNode('node-half-open'), null);
      assert.equal(server.getActiveOwnerConnId('node-half-open'), null);
      assert.equal(server.getNode('node-half-open')?.connected, false);
      assert.equal(server.getNode('node-half-open')?.status, 'offline');

      // Sibling active turn transitioned via disconnect cleanup; cancelled turn was NOT reverted
      assert.equal(server.getTurnLease('turn-epipe-1')?.state, 'cancelled');
      assert.equal(server.getTurnLease('turn-sibling-2')?.state, 'grace_disconnected');
      assert.equal(disconnects.length, 1);
      assert.equal(disconnects[0]?.nodeId, 'node-half-open');
      assert.equal(disconnects[0]?.reason, 'write_error');
      assert.deepEqual(disconnects[0]?.affectedTurnIds, ['turn-sibling-2']);

      // Internal connection maps must have zero leaks
      const internals = server as unknown as WssServerInternals;
      assert.equal(internals.activeConns.size, 0);
      assert.equal(internals.connsByNode.size, 0);
      assert.equal(internals.allConns.size, 0);
      assert.equal(internals.connByOwnerId.size, 0);
      assert.equal(internals.activeOwnerConnByNode.size, 0);
      assert.equal(internals.closeSchedulerByConn.size, 0);

      // Cancelling remaining sibling turn and revoking/disconnecting node succeed cleanly
      const siblingCancel = server.cancelTurn('turn-sibling-2', 'credential_revoked');
      assert.equal(siblingCancel.cancelled, true);
      assert.equal(server.getTurnLease('turn-sibling-2')?.state, 'cancelled');
      assert.equal(server.disconnectNode('node-half-open', 'credential_revoked'), false);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('2) tears down custom TransportConnections whose send() throws without closing (even if close() also throws)', async () => {
    for (const closeThrows of [false, true]) {
      const reportedErrors: Array<{ context: string; err: unknown }> = [];
      const disconnects: Array<{ nodeId: string; reason: string; affectedTurnIds: string[] }> = [];
      const server = new ControlPlaneWssServer({
        onError: (context, err) => reportedErrors.push({ context, err }),
        onNodeDisconnected: (nodeId, reason, _ownerConnId, affected) => {
          disconnects.push({ nodeId, reason, affectedTurnIds: affected.map((l) => l.turnId) });
        },
      });
      const mock = createMockHalfOpenConn({ closeThrows });

      try {
        server.attachConnection(mock.conn);
        mock.receive(
          encodeFrame({
            type: 'node.hello',
            protocolVersion: 1,
            nodeId: 'node-custom',
            os: 'linux',
            arch: 'x64',
            runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
            activeLeases: [],
            status: 'online',
            ts: Date.now(),
          }),
        );
        await waitFor(() => server.connectedNodeIds().includes('node-custom'));

        assert.equal(
          server.dispatchTurn({
            turnId: 'turn-custom-1',
            nodeId: 'node-custom',
            agentType: 'default',
            actionScope: makeScope('custom 1'),
          }).ok,
          true,
        );
        assert.equal(
          server.dispatchTurn({
            turnId: 'turn-custom-2',
            nodeId: 'node-custom',
            agentType: 'default',
            actionScope: makeScope('custom 2'),
          }).ok,
          true,
        );

        mock.failSends();
        const res = server.cancelTurn('turn-custom-1', 'operator_cancel');
        assert.equal(res.cancelled, true);
        assert.equal(res.lease.state, 'cancelled');
        assert.equal(mock.closedEvents.length, 1);
        assert.equal(mock.closedEvents[0]?.code, 1011);
        assert.equal(mock.closedEvents[0]?.reason, 'cancel_send_failed');

        assert.equal(disconnects.length, 1);
        assert.equal(disconnects[0]?.nodeId, 'node-custom');
        assert.equal(disconnects[0]?.reason, 'cancel_send_failed');
        assert.deepEqual(disconnects[0]?.affectedTurnIds, ['turn-custom-2']);

        assert.deepEqual(server.connectedNodeIds(), []);
        assert.equal(server.getLiveNode('node-custom'), null);
        assert.equal(server.getNode('node-custom')?.connected, false);
        assert.equal(server.getNode('node-custom')?.status, 'offline');
        assert.equal(server.getTurnLease('turn-custom-2')?.state, 'grace_disconnected');

        const internals = server as unknown as WssServerInternals;
        assert.equal(internals.activeConns.size, 0);
        assert.equal(internals.connsByNode.size, 0);
        assert.equal(internals.allConns.size, 0);
        assert.equal(internals.connByOwnerId.size, 0);
        assert.equal(internals.closeSchedulerByConn.size, 0);
        assert.ok(reportedErrors.some((e) => e.context === 'cancelTurn:node-custom:turn-custom-1'));
        if (closeThrows) {
          assert.ok(reportedErrors.some((e) => e.context === 'teardownConn.close:node-custom'));
        }
      } finally {
        await server.close();
      }
    }
  });

  it('3) handles half-open EPIPE in GatewayNodeWssBridge (async hooks) so cancelTurn + disconnectNode + Kernel node.disconnect all succeed', async () => {
    const rpcOps: Array<Record<string, unknown>> = [];
    const bridgeErrors: Array<{ context: string; err: unknown }> = [];
    const bridge = new GatewayNodeWssBridge({
      nodeTokens: { 'node-bridge-epipe': 'tok-bridge' },
      onError: (context, err) => bridgeErrors.push({ context, err }),
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        rpcOps.push(req);
        if (req.op === 'worktree_lease.reconcile_node') {
          return { ok: true, continuedTurnIds: [], missingTurnIds: [], cancelTurnIds: [], directives: [] } as T;
        }
        return { ok: true } as T;
      },
    });
    const { url } = await bridge.wssServer.listen();
    const client = new LeafNodeClient({
      nodeId: 'node-bridge-epipe',
      url,
      authToken: 'tok-bridge',
      reconnectBaseMs: 60_000,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async (_turn, signal) => {
        await new Promise<void>((res) => {
          if (signal.aborted) { res(); return; }
          signal.addEventListener('abort', () => res(), { once: true });
        });
        return { outcome: 'cancelled' };
      },
    });

    try {
      await client.connect(5_000);
      assert.equal(
        bridge.dispatchTurn('node-bridge-epipe', {
          turnId: 'turn-bridge-1',
          agentType: 'default',
          actionScope: makeScope('bridge cancel'),
        }).ok,
        true,
      );

      injectHalfOpenEpipe(bridge.wssServer, 'node-bridge-epipe');

      // Synchronous sequence performed by revocation path: cancelTurn -> disconnectNode
      const cancelRes = bridge.cancelTurn('node-bridge-epipe', 'turn-bridge-1', 'credential_revoked');
      assert.equal(cancelRes.cancelled, true);
      assert.deepEqual(bridge.connectedNodeIds(), []);
      assert.equal(bridge.wssServer.getLiveNode('node-bridge-epipe'), null);
      assert.equal(bridge.getTurnLease('turn-bridge-1')?.state, 'cancelled');

      assert.doesNotThrow(() => bridge.disconnectNode('node-bridge-epipe', 'credential_revoked'));

      await waitFor(() => rpcOps.some((r) => r.op === 'node.disconnect' && r.nodeId === 'node-bridge-epipe'));
      await bridge.whenIdle('node-bridge-epipe');

      assert.equal(bridge.getNode('node-bridge-epipe')?.connected, false);
      assert.equal(bridge.getNode('node-bridge-epipe')?.status, 'offline');
      assert.ok(bridgeErrors.some((e) => e.context === 'cancelTurn:node-bridge-epipe:turn-bridge-1'));

      const internals = bridge.wssServer as unknown as WssServerInternals;
      assert.equal(internals.activeConns.size, 0);
      assert.equal(internals.connsByNode.size, 0);
      assert.equal(internals.allConns.size, 0);
      assert.equal(internals.closeSchedulerByConn.size, 0);
    } finally {
      await client.close();
      await bridge.close();
    }
  });

  it('4) POST /api/nodes/:id/revoke returns 200 on half-open EPIPE, executes disconnectNode, and cleans up dispatchedByActor + worktree lease heartbeat', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4017-revoke-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const wtDir = path.join(tmpDir, 'xwt', 'leaf-vnext', 'worker-i4017');
    fs.mkdirSync(wtDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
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
      policyFilePath: path.join(tmpDir, 'policy.json'),
      env: {},
      requireAuth: false,
      autoDiscoverPlugins: false,
      ssePollMs: 50,
      sseHeartbeatMs: 5_000,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      nodeTurnDispatcher: {
        tickMs: 25,
        syncPollMs: 25,
        worktreeLeaseTtlMs: 3_000,
        worktreeLeaseHeartbeatMs: 30,
      },
    });
    const addr = await gateway.start();
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;

    let client: LeafNodeClient | null = null;
    try {
      // Pair a LeafSig node so /api/nodes/:id/revoke has a real active credential
      const startRes = await fetch(`${addr.url}/api/nodes/pair/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceLabel: 'I4017-HalfOpen-Node', ttlMs: 120_000 }),
      });
      assert.equal(startRes.status, 200);
      const startBody = (await startRes.json()) as { ok: boolean; code: string };
      assert.equal(startBody.ok, true);

      const kp = generateNodeEd25519Keypair();
      const exchRes = await fetch(`${addr.url}/api/nodes/pair/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: startBody.code,
          publicKeyPem: kp.publicKeyPem,
          os: 'linux',
          arch: 'x64',
        }),
      });
      assert.equal(exchRes.status, 200);
      const { nodeId } = (await exchRes.json()) as { ok: boolean; nodeId: string };

      const turnStarted = createDeferred<string>();
      client = new LeafNodeClient({
        nodeId,
        url: wsUrl,
        privateKeyPem: kp.privateKeyPem,
        reconnectBaseMs: 60_000,
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async (turn, signal) => {
          turnStarted.resolve(turn.turnId);
          await new Promise<void>((res) => {
            if (signal.aborted) { res(); return; }
            signal.addEventListener('abort', () => res(), { once: true });
          });
          return { outcome: 'cancelled' };
        },
      });
      await client.connect(5_000);
      await waitFor(() => gateway.nodeBridge.connectedNodeIds().includes(nodeId));

      // Create a real worker actor with worktree workspace and enqueue a message so GatewayServer's
      // real nodeTurnDispatcher acquires a Kernel worktree_lease, arms its heartbeat timer, and dispatches.
      await kernelClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-i4017',
          kind: 'worker',
          name: 'Worker I4017',
          status: 'idle',
          workDir: wtDir,
          workspace: {
            kind: 'worktree',
            id: 'worker-i4017',
            root: wtDir,
            repo: path.join(tmpDir, 'repo'),
            branch: 'leaf/worker-i4017',
            writeScope: ['.'],
          },
        },
      });
      await kernelClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-i4017',
          senderId: 'user',
          kind: 'user_msg',
          readUrgency: 'now',
          payload: { text: 'run turn before half-open revoke' },
        },
      });

      const turnId = await turnStarted.promise;
      const dispInternals = gateway.nodeTurnDispatcher['runtime'];
      await waitFor(() => dispInternals.dispatchedByActor.size === 1 && dispInternals.leaseHeartbeatTimers.size === 1);
      assert.equal(dispInternals.actorByTurnId.get(turnId), 'worker-i4017');

      // Verify Kernel holds an active worktree_lease before revoke
      const leaseRowBefore = db.raw
        .prepare(`SELECT status, heartbeat_at FROM worktree_leases WHERE turn_id = ?`)
        .get(turnId) as { status: string; heartbeat_at: number } | undefined;
      assert.equal(leaseRowBefore?.status, 'active');

      // Simulate half-open TCP socket (write throws EPIPE while connection still appears open)
      injectHalfOpenEpipe(gateway.nodeBridge.wssServer, nodeId);

      // POST /api/nodes/:id/revoke must succeed with 200 (never 500), run disconnectNode, and clean up dispatcher + lease heartbeat
      const revokeRes = await fetch(`${addr.url}/api/nodes/${encodeURIComponent(nodeId)}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'half_open_revoke_regression' }),
      });
      assert.equal(revokeRes.status, 200, `expected 200 OK on revoke, got ${revokeRes.status}`);
      const revokeBody = (await revokeRes.json()) as {
        ok: boolean;
        revoked: boolean;
        cancelledTurns: number;
        disconnected: boolean;
        credential: { status: string };
      };
      assert.equal(revokeBody.ok, true);
      assert.equal(revokeBody.revoked, true);
      assert.equal(revokeBody.cancelledTurns, 1);
      assert.equal(revokeBody.disconnected, true);
      assert.equal(revokeBody.credential.status, 'revoked');

      // Dispatcher maps and worktree lease heartbeat timer must be completely cleared (zero leak!)
      assert.equal(dispInternals.dispatchedByActor.size, 0);
      assert.equal(dispInternals.actorByTurnId.size, 0);
      assert.equal(dispInternals.leaseHeartbeatTimers.size, 0);

      // Kernel worktree_lease must be released and stop receiving heartbeats
      await waitFor(() => {
        const row = db.raw
          .prepare(`SELECT status FROM worktree_leases WHERE turn_id = ?`)
          .get(turnId) as { status: string } | undefined;
        return row?.status === 'released';
      });
      const releasedHbAt = (
        db.raw
          .prepare(`SELECT heartbeat_at FROM worktree_leases WHERE turn_id = ?`)
          .get(turnId) as { heartbeat_at: number }
      ).heartbeat_at;
      await new Promise((r) => setTimeout(r, 100));
      const laterHbAt = (
        db.raw
          .prepare(`SELECT heartbeat_at FROM worktree_leases WHERE turn_id = ?`)
          .get(turnId) as { heartbeat_at: number }
      ).heartbeat_at;
      assert.equal(laterHbAt, releasedHbAt, 'worktree lease heartbeat must not keep firing after revoke');

      // WSS server and bridge must have fully disconnected the node
      await gateway.nodeBridge.whenIdle(nodeId);
      assert.deepEqual(gateway.nodeBridge.connectedNodeIds(), []);
      assert.equal(gateway.nodeBridge.getTurnLease(turnId)?.state, 'cancelled');
      assert.equal(gateway.nodeBridge.getNode(nodeId)?.connected, false);
    } finally {
      if (client) await client.close();
      await gateway.close();
      await kernelClient.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('transient WSS auth errors map to HTTP 503 instead of 401', () => {
  it('classifyAuthFailure maps transient infrastructure errors to 503 and credential errors to 401/403', () => {
    for (const reason of [
      'lookup_error',
      'nonce_cache_full',
      'service_unavailable',
      'backend_unavailable',
      'upstream_unavailable',
      'transient_error',
    ]) {
      assert.equal(isTransientAuthFailureReason(reason), true, reason);
      const res = classifyAuthFailure({ ok: false, reason });
      assert.equal(res.statusCode, 503, reason);
      assert.equal(res.statusText, 'Service Unavailable', reason);
      assert.equal(res.retryable, true, reason);
      assert.equal(res.headers['Retry-After'], '1', reason);
      assert.equal(res.headers['X-Leaf-Auth-Reason'], reason, reason);
    }

    // Explicit retryable / httpStatus: 503 + bounded Retry-After + CRLF-unsafe reason stripped from header
    const customRetryable = classifyAuthFailure({
      ok: false,
      reason: 'kernel_restarting',
      retryable: true,
      retryAfterSeconds: 3,
    });
    assert.equal(customRetryable.statusCode, 503);
    assert.equal(customRetryable.headers['Retry-After'], '3');
    assert.equal(customRetryable.headers['X-Leaf-Auth-Reason'], 'kernel_restarting');

    const unsafeReason = classifyAuthFailure({
      ok: false,
      reason: 'bad\r\nInjected: yes',
      retryable: true,
      retryAfterSeconds: 999,
    });
    assert.equal(unsafeReason.statusCode, 503);
    assert.equal(unsafeReason.headers['Retry-After'], '60');
    assert.equal(unsafeReason.headers['X-Leaf-Auth-Reason'], undefined);

    // Genuinely invalid / revoked credentials -> uniform bare 401 Unauthorized (never expose credential_revoked on unauthenticated 401)
    for (const reason of [
      'credential_revoked',
      'revoked',
      'node_revoked',
      'invalid_node_token',
      'credential_not_found',
      'unknown_node',
      'signature_mismatch',
      'invalid_signature',
      'bad_token',
      'missing_header',
      'malformed_header',
      'nonce_replayed',
      'invalid_public_key',
      'leaf_sig_unavailable',
    ]) {
      assert.equal(isTransientAuthFailureReason(reason), false, reason);
      const res = classifyAuthFailure({ ok: false, reason });
      assert.equal(res.statusCode, 401, reason);
      assert.equal(res.statusText, 'Unauthorized', reason);
      assert.equal(res.retryable, false, reason);
      assert.deepEqual(res.headers, {}, reason);
    }

    // Recoverable clock skew -> 401 Unauthorized with X-Leaf-Auth-Reason header so clients retry instead of permanent revocation
    assert.equal(isTransientAuthFailureReason('clock_skew_exceeded'), false);
    assert.equal(isRecoverableAuthFailureReason('clock_skew_exceeded'), true);
    const skewRes = classifyAuthFailure({ ok: false, reason: 'clock_skew_exceeded' });
    assert.equal(skewRes.statusCode, 401);
    assert.equal(skewRes.statusText, 'Unauthorized');
    assert.equal(skewRes.retryable, true);
    assert.deepEqual(skewRes.headers, { 'X-Leaf-Auth-Reason': 'clock_skew_exceeded' });

    assert.equal(classifyAuthFailure(false).statusCode, 401);
    assert.equal(classifyAuthFailure({ ok: false }).statusCode, 401);
    // Invalid httpStatus (e.g. 200) must fail closed to 401
    assert.equal(classifyAuthFailure({ ok: false, httpStatus: 200 }).statusCode, 401);

    // 403 Forbidden mapping emits X-Leaf-Auth-Reason so clients distinguish Leaf revocation from proxy/WAF 403s
    const forbiddenByReason = classifyAuthFailure({ ok: false, reason: 'forbidden' });
    assert.equal(forbiddenByReason.statusCode, 403);
    assert.equal(forbiddenByReason.statusText, 'Forbidden');
    assert.equal(forbiddenByReason.retryable, false);
    assert.deepEqual(forbiddenByReason.headers, { 'X-Leaf-Auth-Reason': 'forbidden' });

    const forbiddenByStatus = classifyAuthFailure({ ok: false, httpStatus: 403, reason: 'credential_revoked' });
    assert.equal(forbiddenByStatus.statusCode, 403);
    assert.equal(forbiddenByStatus.statusText, 'Forbidden');
    assert.equal(forbiddenByStatus.retryable, false);
    assert.deepEqual(forbiddenByStatus.headers, { 'X-Leaf-Auth-Reason': 'credential_revoked' });
  });

  it('GatewayNodeWssBridge returns 503 on Kernel lookup_error and nonce_cache_full, and 401 on revoked/unknown/invalid creds', async () => {
    const kp = generateNodeEd25519Keypair();
    const wrongKp = generateNodeEd25519Keypair();
    let mode: 'ok' | 'throw' | 'rpc_false' | 'revoked' | 'not_found' = 'throw';
    let fakeNow = 1_700_000_000_000;
    const nonceCache = new LeafSigNonceCache({ maxEntries: 1, maxPerNodeEntries: 1, ttlMs: 60_000 });

    const bridge = new GatewayNodeWssBridge({
      nodeTokens: { 'bearer-node': 'valid-bearer-secret' },
      leafSigNonceCache: nonceCache,
      now: () => fakeNow,
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'node_credential.get') {
          if (mode === 'throw') throw new Error('connect ENOENT /run/leaf/kernel.sock');
          if (mode === 'rpc_false') return { ok: false, error: 'kernel_restarting' } as T;
          if (mode === 'not_found') return { ok: true, credential: null } as T;
          return {
            ok: true,
            credential: {
              publicKeyPem: kp.publicKeyPem,
              status: mode === 'revoked' ? 'revoked' : 'active',
              credentialId: 'cred-i4224',
            },
          } as T;
        }
        return { ok: true } as T;
      },
    });

    const httpServer = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    bridge.attachToHttpServer(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === 'object');

    const signedAuth = (nodeId: string, privPem: string) =>
      signLeafSigRequest({
        method: 'GET',
        path: '/ws/node',
        nodeId,
        privateKeyPem: privPem,
        ts: fakeNow,
      }).authorization;

    try {
      // 1. Kernel UDS exception -> lookup_error -> HTTP 503 Service Unavailable with Retry-After
      mode = 'throw';
      const rThrow = await rawHttpUpgrade(addr.port, '/ws/node', {
        Authorization: signedAuth('node-1', kp.privateKeyPem),
      });
      assert.equal(rThrow.statusCode, 503, rThrow.raw);
      assert.match(rThrow.statusLine, /^HTTP\/1\.1 503 Service Unavailable$/);
      assert.equal(rThrow.headers['retry-after'], '1');
      assert.equal(rThrow.headers['x-leaf-auth-reason'], 'lookup_error');

      // 2. Kernel RPC returns { ok: false } -> lookup_error -> HTTP 503 Service Unavailable
      mode = 'rpc_false';
      const rRpcFalse = await rawHttpUpgrade(addr.port, '/ws/node', {
        Authorization: signedAuth('node-1', kp.privateKeyPem),
      });
      assert.equal(rRpcFalse.statusCode, 503, rRpcFalse.raw);
      assert.equal(rRpcFalse.headers['retry-after'], '1');
      assert.equal(rRpcFalse.headers['x-leaf-auth-reason'], 'lookup_error');

      // 3. Nonce cache full -> nonce_cache_full -> HTTP 503 Service Unavailable with Retry-After
      mode = 'ok';
      assert.deepEqual(nonceCache.checkAndRecord('other-node', '0123456789abcdef', fakeNow), { ok: true });
      const rCacheFull = await rawHttpUpgrade(addr.port, '/ws/node', {
        Authorization: signedAuth('node-1', kp.privateKeyPem),
      });
      assert.equal(rCacheFull.statusCode, 503, rCacheFull.raw);
      assert.match(rCacheFull.statusLine, /^HTTP\/1\.1 503 Service Unavailable$/);
      assert.equal(rCacheFull.headers['retry-after'], '1');
      assert.equal(rCacheFull.headers['x-leaf-auth-reason'], 'nonce_cache_full');
      nonceCache.clear();

      // 4. Revoked credential -> HTTP 401 Unauthorized
      mode = 'revoked';
      const rRevoked = await rawHttpUpgrade(addr.port, '/ws/node', {
        Authorization: signedAuth('node-1', kp.privateKeyPem),
      });
      assert.equal(rRevoked.statusCode, 401, rRevoked.raw);
      assert.match(rRevoked.statusLine, /^HTTP\/1\.1 401 Unauthorized$/);

      // 5. Unknown node (credential_not_found) -> HTTP 401 Unauthorized
      mode = 'not_found';
      const rUnknown = await rawHttpUpgrade(addr.port, '/ws/node', {
        Authorization: signedAuth('node-1', kp.privateKeyPem),
      });
      assert.equal(rUnknown.statusCode, 401, rUnknown.raw);
      assert.match(rUnknown.statusLine, /^HTTP\/1\.1 401 Unauthorized$/);

      // 6. Invalid Ed25519 signature -> HTTP 401 Unauthorized
      mode = 'ok';
      const rBadSig = await rawHttpUpgrade(addr.port, '/ws/node', {
        Authorization: signedAuth('node-1', wrongKp.privateKeyPem),
      });
      assert.equal(rBadSig.statusCode, 401, rBadSig.raw);
      assert.match(rBadSig.statusLine, /^HTTP\/1\.1 401 Unauthorized$/);

      // 7. Invalid Bearer token -> HTTP 401 Unauthorized
      const rBadToken = await rawHttpUpgrade(addr.port, '/ws/node', {
        Authorization: 'Bearer wrong-secret',
      });
      assert.equal(rBadToken.statusCode, 401, rBadToken.raw);
      assert.match(rBadToken.statusLine, /^HTTP\/1\.1 401 Unauthorized$/);
    } finally {
      await bridge.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('ControlPlaneWssServer maps custom authenticate 403/503/401 AuthResults accurately', async () => {
    let nextResult: AuthResult = { ok: false, reason: 'lookup_error' };
    const server = new ControlPlaneWssServer({
      host: '127.0.0.1',
      port: 0,
      authenticate: async () => nextResult,
    });
    const { port } = await server.listen();
    try {
      nextResult = { ok: false, reason: 'lookup_error' };
      const r503 = await rawHttpUpgrade(port, '/ws/node');
      assert.equal(r503.statusCode, 503);
      assert.equal(r503.headers['retry-after'], '1');
      assert.equal(r503.headers['x-leaf-auth-reason'], 'lookup_error');

      nextResult = { ok: false, httpStatus: 403, reason: 'forbidden' };
      const r403 = await rawHttpUpgrade(port, '/ws/node');
      assert.equal(r403.statusCode, 403);
      assert.match(r403.statusLine, /^HTTP\/1\.1 403 Forbidden$/);

      nextResult = { ok: false, reason: 'revoked' };
      const r401 = await rawHttpUpgrade(port, '/ws/node');
      assert.equal(r401.statusCode, 401);
      assert.match(r401.statusLine, /^HTTP\/1\.1 401 Unauthorized$/);
    } finally {
      await server.close();
    }
  });

  it('GatewayNodeWssBridge verifyNodeActive treats transient Kernel UDS errors as 1011 handshake_failed rather than 1008 credential_revoked', async () => {
    const kp = generateNodeEd25519Keypair();
    let getMode: 'throw' | 'revoked' = 'throw';
    const bridge = new GatewayNodeWssBridge({
      onError: () => {},
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'node_credential.get') {
          if (getMode === 'throw') throw new Error('Kernel UDS socket closed');
          return {
            ok: true,
            credential: { publicKeyPem: kp.publicKeyPem, status: 'revoked', credentialId: 'cred-1' },
          } as T;
        }
        if (req.op === 'worktree_lease.reconcile_node') return { ok: true, directives: [] } as T;
        return { ok: true } as T;
      },
    });

    try {
      // Transient UDS failure during verifyNodeActive -> 1011 handshake_failed (NOT credential_revoked)
      getMode = 'throw';
      const transientMock = makeMockConn();
      bridge.wssServer.attachConnection(transientMock.conn, { allowedNodeId: 'node-transient', authScheme: 'leafsig' });
      transientMock.emitMessage(encodeFrame({
        type: 'node.hello',
        protocolVersion: PROTOCOL_VERSION,
        nodeId: 'node-transient',
        os: 'linux',
        arch: 'x64',
        runtimes: [],
        activeLeases: [],
        ts: Date.now(),
      }));
      await waitUntil(() => !transientMock.conn.isOpen());
      assert.equal(transientMock.getCloseCode(), 1011);
      assert.equal(transientMock.getCloseReason(), 'handshake_failed');
      assert.equal(transientMock.sent.some((f) => f.includes('control.hello_ack')), false);

      // Genuinely revoked credential during verifyNodeActive -> 1008 credential_revoked
      getMode = 'revoked';
      const revokedMock = makeMockConn();
      bridge.wssServer.attachConnection(revokedMock.conn, { allowedNodeId: 'node-revoked', authScheme: 'leafsig' });
      revokedMock.emitMessage(encodeFrame({
        type: 'node.hello',
        protocolVersion: PROTOCOL_VERSION,
        nodeId: 'node-revoked',
        os: 'linux',
        arch: 'x64',
        runtimes: [],
        activeLeases: [],
        ts: Date.now(),
      }));
      await waitUntil(() => !revokedMock.conn.isOpen());
      assert.equal(revokedMock.getCloseCode(), 1008);
      assert.equal(revokedMock.getCloseReason(), 'credential_revoked');
      assert.equal(revokedMock.sent.some((f) => f.includes('control.hello_ack')), false);
    } finally {
      await bridge.close();
    }
  });

  it('LeafNodeClient continues backoff reconnect on HTTP 503 (lookup_error & nonce_cache_full) and recovers cleanly without firing credential_revoked', async () => {
    const kp = generateNodeEd25519Keypair();
    let lookupCalls = 0;
    let failRemaining = 4;
    let credStatus: 'active' | 'revoked' = 'active';
    const nonceCache = new LeafSigNonceCache({ maxEntries: 64, maxPerNodeEntries: 64, ttlMs: 60_000 });

    const combined = createCombinedNodeAuthenticator({
      nonceCache,
      resolveCredential: async (nodeId) => {
        if (nodeId !== 'remote-mac-1') return null;
        lookupCalls += 1;
        if (failRemaining > 0) {
          failRemaining -= 1;
          throw new Error('Kernel RPC "node_credential.get" timed out');
        }
        return { publicKeyPem: kp.publicKeyPem, status: credStatus, credentialId: 'cred-mac-1' };
      },
    });

    const server = new ControlPlaneWssServer({
      host: '127.0.0.1',
      port: 0,
      heartbeatIntervalMs: 5_000,
      authenticate: combined.authenticateUpgrade,
    });
    const { url } = await server.listen();

    const disconnectReasons: string[] = [];
    let connectedCount = 0;
    const client = new LeafNodeClient({
      nodeId: 'remote-mac-1',
      url,
      privateKeyPem: kp.privateKeyPem,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      runtimes: [{ agentType: 'pi', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
      onConnected: () => { connectedCount += 1; },
      onDisconnected: (reason) => { disconnectReasons.push(reason); },
    });

    try {
      // Phase 1: Initial connect sees HTTP 503 (lookup_error) multiple times, retries, then succeeds
      const ack = await client.connect(5_000);
      assert.equal(ack.nodeId, 'remote-mac-1');
      assert.equal(client.isConnected(), true);
      assert.ok(lookupCalls >= 5, `expected multiple retries across 503s, saw ${lookupCalls}`);
      assert.equal(
        disconnectReasons.some((r) => r.startsWith('credential_revoked')),
        false,
        `unexpected credential_revoked during lookup_error 503: ${JSON.stringify(disconnectReasons)}`,
      );

      // Phase 2: Established node disconnects during Kernel restart (more 503 lookup_errors),
      // then recovers automatically once Kernel UDS is back
      const connectedBefore = connectedCount;
      failRemaining = 4;
      const activeOwner = server.getActiveOwnerConnId('remote-mac-1');
      assert.ok(activeOwner);
      server.disconnectNodeConn('remote-mac-1', activeOwner, 'kernel_restart', 1012);

      await waitUntil(() => connectedCount > connectedBefore && client.isConnected(), 5_000);
      assert.equal(
        disconnectReasons.some((r) => r.startsWith('credential_revoked')),
        false,
        `unexpected credential_revoked during reconnect lookup_error 503: ${JSON.stringify(disconnectReasons)}`,
      );

      // Phase 3: Nonce cache saturation causes 503 nonce_cache_full; client keeps retrying
      // until cache clears, never emitting credential_revoked
      const connectedBeforeFull = connectedCount;
      for (let i = 0; i < 64; i += 1) {
        nonceCache.checkAndRecord(`filler-${i}`, `0000000000000000${i.toString(16).padStart(4, '0')}`);
      }
      const ownerBeforeFull = server.getActiveOwnerConnId('remote-mac-1');
      assert.ok(ownerBeforeFull);
      server.disconnectNodeConn('remote-mac-1', ownerBeforeFull, 'transient_drop', 1012);

      // Let client hit at least one 503 nonce_cache_full before clearing the cache
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(client.isConnected(), false);
      assert.equal(
        disconnectReasons.some((r) => r.startsWith('credential_revoked')),
        false,
        `unexpected credential_revoked during nonce_cache_full 503: ${JSON.stringify(disconnectReasons)}`,
      );

      nonceCache.clear();
      await waitUntil(() => connectedCount > connectedBeforeFull && client.isConnected(), 5_000);
      assert.equal(
        disconnectReasons.some((r) => r.startsWith('credential_revoked')),
        false,
        `unexpected credential_revoked after nonce_cache_full recovery: ${JSON.stringify(disconnectReasons)}`,
      );

      // Phase 4: Genuine revocation -> HTTP 401 -> client fires credential_revoked:http_401 and halts reconnect
      credStatus = 'revoked';
      const callsBeforeRevoke = lookupCalls;
      server.disconnectNode('remote-mac-1', 'credential_revoked');

      await waitUntil(() => disconnectReasons.includes('credential_revoked:http_401'), 5_000);
      const callsAfterHalt = lookupCalls;
      assert.ok(callsAfterHalt > callsBeforeRevoke);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(
        lookupCalls,
        callsAfterHalt,
        'Client must stop reconnecting once HTTP 401 credential_revoked is observed',
      );
      assert.equal(client.isConnected(), false);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('LeafNodeClient halts reconnect on HTTP 403', async () => {
    const kp = generateNodeEd25519Keypair();
    const authResult: AuthResult = { ok: false, httpStatus: 403, reason: 'forbidden' };
    let upgradeHits = 0;

    const server = new ControlPlaneWssServer({
      host: '127.0.0.1',
      port: 0,
      authenticate: async () => {
        upgradeHits += 1;
        return authResult;
      },
    });
    const { url } = await server.listen();

    const disconnectReasons: string[] = [];
    const client = new LeafNodeClient({
      nodeId: 'forbidden-node',
      url,
      privateKeyPem: kp.privateKeyPem,
      reconnectBaseMs: 25,
      reconnectMaxMs: 40,
      runtimes: [],
      onTurn: async () => ({ outcome: 'ok' }),
      onDisconnected: (r) => disconnectReasons.push(r),
    });

    try {
      await assert.rejects(
        () => client.connect(2_000),
        (err: unknown) => err instanceof Error && err.message.includes('403') && err.message.includes('credential_revoked'),
      );
      const hitsAfterHalt = upgradeHits;
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(upgradeHits, hitsAfterHalt, 'Client must stop reconnecting after HTTP 403');
      assert.deepEqual(disconnectReasons, ['credential_revoked:http_403']);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('R90: LeafNodeClient distinguishes signature_mismatch and proxy WWW-Authenticate 401 from credential_revoked and keeps retrying', async () => {
    const kp = generateNodeEd25519Keypair();
    const nodeId = 'r90-401-classify-node';
    const combined = createCombinedNodeAuthenticator({
      resolveCredential: (id) => (id === nodeId ? { publicKeyPem: kp.publicKeyPem, status: 'active' } : null),
    });
    const wssServer = new ControlPlaneWssServer({
      heartbeatIntervalMs: 5_000,
      authenticate: combined.authenticateUpgrade,
    });

    let phase: 'signature_mismatch' | 'proxy_basic' | 'allow' | 'revoked_header' = 'signature_mismatch';
    let attempts = 0;
    const httpServer = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    httpServer.on('upgrade', (req, socket, head) => {
      attempts += 1;
      if (phase === 'signature_mismatch') {
        socket.end(
          'HTTP/1.1 401 Unauthorized\r\nX-Leaf-Auth-Reason: signature_mismatch\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
        return;
      }
      if (phase === 'proxy_basic') {
        socket.end(
          'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="ReverseProxy"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
        return;
      }
      if (phase === 'revoked_header') {
        socket.end(
          'HTTP/1.1 401 Unauthorized\r\nX-Leaf-Auth-Reason: credential_revoked\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
        return;
      }
      wssServer.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `ws://127.0.0.1:${addr.port}/ws/node`;

    const disconnectReasons: string[] = [];
    const client = new LeafNodeClient({
      nodeId,
      url,
      privateKeyPem: kp.privateKeyPem,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
      runtimes: [],
      onTurn: async () => ({ outcome: 'ok' }),
      onDisconnected: (r) => disconnectReasons.push(r),
    });

    try {
      const connectPromise = client.connect(5_000);
      await waitUntil(() => disconnectReasons.includes('signature_mismatch:http_401'), 3_000);
      assert.equal(disconnectReasons.some((r) => r.startsWith('credential_revoked')), false);

      phase = 'proxy_basic';
      await waitUntil(() => disconnectReasons.includes('proxy_auth_required:http_401'), 3_000);
      assert.equal(disconnectReasons.some((r) => r.startsWith('credential_revoked')), false);

      phase = 'allow';
      const ack = await connectPromise;
      assert.equal(ack.nodeId, nodeId);
      assert.equal(client.isConnected(), true);
      assert.ok(attempts >= 3);

      // Genuine X-Leaf-Auth-Reason: credential_revoked MUST halt reconnect
      phase = 'revoked_header';
      wssServer.disconnectNode(nodeId, 'server_restart');
      await waitUntil(() => disconnectReasons.includes('credential_revoked:http_401'), 3_000);
      const attemptsAfterRevoke = attempts;
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(attempts, attemptsAfterRevoke, 'Client must stop reconnecting on explicit credential_revoked');
    } finally {
      await client.close();
      await wssServer.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('R90: LeafNodeClient.connect(Infinity) retries with exponential backoff until control plane starts, while still failing fast on credential_revoked', async () => {
    const kp = generateNodeEd25519Keypair();
    const nodeId = 'r90-late-start-node';
    // Reserve an ephemeral port, then close so initial connect hits ECONNREFUSED
    const probeServer = http.createServer();
    await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
    const reservedPort = (probeServer.address() as { port: number }).port;
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));

    const url = `ws://127.0.0.1:${reservedPort}/ws/node`;
    const failures: string[] = [];
    const client = new LeafNodeClient({
      onConnectError: reason => failures.push(reason),
      nodeId,
      url,
      privateKeyPem: kp.privateKeyPem,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      runtimes: [],
      onTurn: async () => ({ outcome: 'ok' }),
    });

    const combined = createCombinedNodeAuthenticator({
      resolveCredential: (id) => (id === nodeId ? { publicKeyPem: kp.publicKeyPem, status: 'active' } : null),
    });
    const lateServer = new ControlPlaneWssServer({
      host: '127.0.0.1',
      port: reservedPort,
      heartbeatIntervalMs: 5_000,
      authenticate: combined.authenticateUpgrade,
    });

    try {
      const connectPromise = client.connect(Number.POSITIVE_INFINITY);
      await waitUntil(() => failures.length >= 2, 2_000);
      assert.ok(failures.every(reason => reason === 'ECONNREFUSED'));
      assert.equal(client.isConnected(), false);

      await lateServer.listen();
      const ack = await Promise.race([
        connectPromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('connect(Infinity) did not recover')), 5_000)),
      ]);
      assert.equal(ack.nodeId, nodeId);
      assert.equal(client.isConnected(), true);
    } finally {
      await client.close();
      await lateServer.close();
    }

    // Now verify connect(Infinity) still fails fast on deterministic credential_revoked (HTTP 401)
    const revokedServer = new ControlPlaneWssServer({
      host: '127.0.0.1',
      port: 0,
      authenticate: () => ({ ok: false, reason: 'credential_revoked' }),
    });
    const revokedAddr = await revokedServer.listen();
    const revokedClient = new LeafNodeClient({
      nodeId,
      url: revokedAddr.url,
      privateKeyPem: kp.privateKeyPem,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
      runtimes: [],
      onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      await assert.rejects(
        () => revokedClient.connect(Number.POSITIVE_INFINITY),
        /credential_revoked \(HTTP 401\)/,
      );
    } finally {
      await revokedClient.close();
      await revokedServer.close();
    }
  });

  it('keeps reconnecting on transient proxy/WAF HTML or bare 403/401/502/503 and only halts on explicit Leaf revocation header, JSON error code, or dedicated WS close code', async () => {
    const kp = generateNodeEd25519Keypair();
    const nodeId = 'proxy-403-resilient-node';
    const combined = createCombinedNodeAuthenticator({
      resolveCredential: (id) => (id === nodeId ? { publicKeyPem: kp.publicKeyPem, status: 'active' } : null),
    });
    const wssServer = new ControlPlaneWssServer({
      heartbeatIntervalMs: 5_000,
      authenticate: combined.authenticateUpgrade,
    });

    type Phase =
      | 'html_403'
      | 'bare_403'
      | 'proxy_json_403'
      | 'html_401'
      | 'http_502'
      | 'http_503'
      | 'allow'
      | 'json_403_node_revoked'
      | 'json_401_invalid_token';
    let phase: Phase = 'html_403';
    let attempts = 0;

    const httpServer = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    httpServer.on('upgrade', (req, socket, head) => {
      attempts += 1;
      if (phase === 'html_403') {
        const html = '<html><body><h1>403 Forbidden</h1><p>Cloudflare WAF maintenance</p></body></html>';
        socket.end(
          `HTTP/1.1 403 Forbidden\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(html)}\r\n\r\n${html}`,
        );
        return;
      }
      if (phase === 'bare_403') {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      if (phase === 'proxy_json_403') {
        const body = JSON.stringify({ error: 'waf_rate_limited', message: 'try again' });
        socket.end(
          `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
        return;
      }
      if (phase === 'html_401') {
        const html = '<html><body>Cloudflare Access Login</body></html>';
        socket.end(
          `HTTP/1.1 401 Unauthorized\r\nContent-Type: text/html\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(html)}\r\n\r\n${html}`,
        );
        return;
      }
      if (phase === 'http_502') {
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      if (phase === 'http_503') {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      if (phase === 'json_403_node_revoked') {
        const body = JSON.stringify({ ok: false, error: { code: 'node_revoked', message: 'Node revoked' } });
        socket.end(
          `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
        return;
      }
      if (phase === 'json_401_invalid_token') {
        const body = JSON.stringify({ code: 'invalid_node_token' });
        socket.end(
          `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
        return;
      }
      wssServer.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `ws://127.0.0.1:${addr.port}/ws/node`;

    const disconnectReasons: string[] = [];
    const connectErrors: string[] = [];
    const client = new LeafNodeClient({
      nodeId,
      url,
      privateKeyPem: kp.privateKeyPem,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      runtimes: [],
      onTurn: async () => ({ outcome: 'ok' }),
      onDisconnected: (r) => disconnectReasons.push(r),
      onConnectError: (c) => connectErrors.push(c),
    });

    try {
      const connectPromise = client.connect(8_000);
      await waitUntil(() => disconnectReasons.includes('proxy_forbidden:http_403'), 3_000);
      assert.equal(disconnectReasons.some((r) => r.startsWith('credential_revoked')), false);

      phase = 'bare_403';
      const countBeforeBare = disconnectReasons.filter((r) => r === 'proxy_forbidden:http_403').length;
      await waitUntil(() => disconnectReasons.filter((r) => r === 'proxy_forbidden:http_403').length > countBeforeBare, 3_000);

      phase = 'proxy_json_403';
      await waitUntil(() => disconnectReasons.includes('waf_rate_limited:http_403'), 3_000);

      phase = 'html_401';
      await waitUntil(() => disconnectReasons.includes('proxy_auth_required:http_401'), 3_000);

      phase = 'http_502';
      await waitUntil(() => connectErrors.includes('http_502'), 3_000);

      phase = 'http_503';
      await waitUntil(() => connectErrors.includes('http_503'), 3_000);

      assert.equal(disconnectReasons.some((r) => r.startsWith('credential_revoked')), false);

      // Once proxy recovers, the node connects cleanly without manual restart
      phase = 'allow';
      const ack = await connectPromise;
      assert.equal(ack.nodeId, nodeId);
      assert.equal(client.isConnected(), true);
      assert.ok(attempts >= 7);

      // Explicit Leaf JSON 403 (`node_revoked`) latches permanent revocation and halts reconnect
      phase = 'json_403_node_revoked';
      wssServer.disconnectNode(nodeId, 'server_restart');
      await waitUntil(() => disconnectReasons.includes('credential_revoked:http_403'), 3_000);
      const attemptsAfterJson403 = attempts;
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(attempts, attemptsAfterJson403, 'Client must stop reconnecting on explicit JSON node_revoked 403');

      // Explicit Leaf JSON 401 (`invalid_node_token`) also latches permanent revocation
      phase = 'json_401_invalid_token';
      await assert.rejects(() => client.connect(2_000), /credential_revoked \(HTTP 401\)/);

      // Dedicated WS revocation close code (4001) halts reconnect immediately
      phase = 'allow';
      await client.connect(3_000);
      assert.equal(client.isConnected(), true);
      const attemptsBeforeWsClose = attempts;
      const owner = wssServer.getActiveOwnerConnId(nodeId);
      assert.ok(owner);
      wssServer.disconnectNodeConn(nodeId, owner, 'node_revoked', 4001);
      await waitUntil(() => disconnectReasons.includes('credential_revoked'), 3_000);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(attempts, attemptsBeforeWsClose, 'Client must stop reconnecting on WS close code 4001 node_revoked');
    } finally {
      await client.close();
      await wssServer.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('does not leak X-Leaf-Auth-Reason: credential_revoked on unauthenticated /ws/node handshake rejections', async () => {
    const kpRevoked = generateNodeEd25519Keypair();
    const kpForged = generateNodeEd25519Keypair();
    const combined = createCombinedNodeAuthenticator({
      resolveCredential: (id) =>
        id === 'revoked-probe-node'
          ? { publicKeyPem: kpRevoked.publicKeyPem, status: 'revoked' }
          : null,
    });
    const server = new ControlPlaneWssServer({
      host: '127.0.0.1',
      port: 0,
      authenticate: combined.authenticateUpgrade,
    });
    const { url } = await server.listen();
    const parsed = new URL(url);

    const probeUpgrade = (nodeId: string) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const sig = signLeafSigRequest({
          method: 'GET',
          path: '/ws/node',
          nodeId,
          privateKeyPem: kpForged.privateKeyPem,
        });
        const req = http.request({
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: '/ws/node',
          method: 'GET',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
            'Sec-WebSocket-Version': '13',
            Authorization: sig.authorization,
          },
        });
        req.on('response', (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0, headers: res.headers });
        });
        req.on('error', reject);
        req.end();
      });

    try {
      const revokedRes = await probeUpgrade('revoked-probe-node');
      const unknownRes = await probeUpgrade('nonexistent-probe-node');
      assert.equal(revokedRes.status, 401);
      assert.equal(unknownRes.status, 401);
      assert.equal(revokedRes.headers['x-leaf-auth-reason'], undefined);
      assert.equal(unknownRes.headers['x-leaf-auth-reason'], undefined);
    } finally {
      await server.close();
    }
  });
});
