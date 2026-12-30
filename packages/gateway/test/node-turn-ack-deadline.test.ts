import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { startNodeDaemon, type RunningNodeDaemon } from '../../cli/src/node-daemon.ts';
import { makeFakeDriver } from '../../cli/test/helpers/stubs.ts';
import {
  LocalCasBlobStore,
  RuntimeDriverRegistry,
  decodeFrame,
  type TurnAssignFrame,
} from '../../node/src/index.ts';
import {
  DEFAULT_NODE_TURN_ACK_TIMEOUT_MS,
  GatewayNodeTurnDispatcher,
  type PersistedDispatchedTurnMeta,
} from '../../node/src/index.ts';
import { sleep, waitFor } from './helpers/async.ts';
import { createMockBridge, makeNode } from './helpers/bridge.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function seedRemoteWorkerTask(
  rawDb: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } },
  nodeId: string,
  promptText: string,
  now = Date.now(),
): void {
  rawDb
    .prepare(
      `INSERT INTO actors (id, kind, name, status, updated_at)
       VALUES ('coord', 'root', 'Coord', 'idle', ?)`,
    )
    .run(now);
  rawDb
    .prepare(
      `INSERT INTO actors (id, kind, name, parent_id, status, model, read_only, workspace_json, updated_at)
       VALUES ('worker', 'worker', 'Worker', 'coord', 'idle', 'codex', 1, '{"kind":"none"}', ?)`,
    )
    .run(now);
  rawDb
    .prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
       VALUES ('worker', 'coord', 'delegate', ?, 'now', ?, ?)`,
    )
    .run(JSON.stringify({ text: promptText, preferredNodeId: nodeId }), now, now);
}

describe('node turn ACK deadline starts at actual WebSocket dispatch send (excluding host input preparation)', () => {
  it('completes on the first dispatch with 0 false turn_ack_timeout cancellations when putInputManifest exceeds ackTimeoutMs', async (t: TestContext) => {
    const nodeId = 'i5246-remote-node';
    const token = 'i5246-token';
    const ackTimeoutMs = 200;
    const manifestDelayMs = 320;

    const { db, gateway, dir, wsUrl, cleanup } = await startGatewayStack({
      kernelOptions: { env: {} },
      gatewayOptions: {
        nodeTokens: { [nodeId]: token },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        nodeTurnDispatcher: {
          ackTimeoutMs,
          tickMs: 30,
          syncPollMs: 20,
          log: () => {},
        },
        env: {},
      },
    });

    let peer: RunningNodeDaemon | undefined;
    t.after(async () => {
      try {
        await peer?.stop();
      } finally {
        await cleanup();
      }
    });

    // Wrap putInputManifest on the live dispatcher so every input manifest write
    // takes longer than ackTimeoutMs while a mid-preparation wake queues reschedulePending.
    const dispatcherInternal = gateway.nodeTurnDispatcher['runtime'] as unknown as {
      putInputManifest: (data: Buffer) => Promise<string>;
    };
    const origPutInputManifest = dispatcherInternal.putInputManifest.bind(dispatcherInternal);
    let manifestPreparations = 0;
    dispatcherInternal.putInputManifest = async (data: Buffer): Promise<string> => {
      manifestPreparations += 1;
      await sleep(Math.floor(manifestDelayMs / 2));
      gateway.nodeTurnDispatcher.wake();
      await sleep(manifestDelayMs - Math.floor(manifestDelayMs / 2));
      return origPutInputManifest(data);
    };

    const assignedFrames: Array<{ frame: TurnAssignFrame; sentAt: number }> = [];
    const server = gateway.nodeBridge.wssServer;
    const origAttach = server.attachConnection.bind(server);
    t.mock.method(server, 'attachConnection', (...args: Parameters<typeof origAttach>) => {
      const [conn] = args;
      const origSend = conn.send.bind(conn);
      conn.send = (raw: string) => {
        const frame = decodeFrame(raw);
        if (frame.type === 'turn.assign') {
          assignedFrames.push({ frame, sentAt: Date.now() });
        }
        origSend(raw);
      };
      origAttach(...args);
    });

    let driverCalls = 0;
    const nodeDataDir = path.join(dir, 'node');
    peer = await startNodeDaemon({
      nodeId,
      token,
      url: wsUrl,
      mode: 'remote-cas',
      dataDir: nodeDataDir,
      env: { HOME: nodeDataDir },
      emitLogs: false,
      connectTimeoutMs: 5_000,
      remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([
        makeFakeDriver('codex', async function* () {
          driverCalls += 1;
          yield {
            type: 'completed',
            runtimeId: 'codex',
            text: `I5246-OK-${driverCalls}`,
            usage: { inputTokens: 100, outputTokens: 25, costUsd: 0.01 },
            latencyMs: 5,
            timestamp: Date.now(),
          };
        }),
      ]),
    });

    const cancellations: string[] = [];
    peer.client.onNotify((frame) => {
      if (frame.type === 'turn.cancel') cancellations.push(frame.reason);
    });

    seedRemoteWorkerTask(db.raw, nodeId, 'verify slow manifest packaging does not eat ack window');

    const coordReplies = db.raw.prepare("SELECT payload FROM inbox WHERE target_actor_id='coord'");
    await waitFor(() => Boolean(coordReplies.get()), 5_000, 'completed turn reply');

    assert.equal(manifestPreparations, 1, 'input manifest should be packaged once without retry loop');
    assert.equal(assignedFrames.length, 1, 'turn.assign should be sent once without duplicate re-dispatch');
    assert.deepEqual(cancellations, [], 'must not emit false turn_ack_timeout cancellation after slow packaging');
    assert.equal(driverCalls, 1, 'remote model driver must execute once');

    const attempts = (
      db.raw
        .prepare('SELECT turn_id, status, failure_reason FROM turn_attempts ORDER BY lease_epoch ASC')
        .all() as Array<{ turn_id: string; status: string; failure_reason: string | null }>
    ).map((r) => [r.turn_id, r.status, r.failure_reason]);
    assert.deepEqual(attempts, [[assignedFrames[0]!.frame.turnId, 'completed', null]]);
    assert.equal(
      db.raw.prepare("SELECT 1 FROM inbox WHERE target_actor_id='worker' AND drained_at IS NULL").get(),
      undefined,
    );
  });

  it('still fires turn_ack_timeout on schedule measured from actual WebSocket send when the node never ACKs', async (t: TestContext) => {
    const nodeId = 'i5246-timeout-node';
    const token = 'i5246-timeout-token';
    const ackTimeoutMs = 240;
    const manifestDelayMs = 340;

    const { db, gateway, dir, wsUrl, cleanup } = await startGatewayStack({
      kernelOptions: { env: {} },
      gatewayOptions: {
        nodeTokens: { [nodeId]: token },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        nodeTurnDispatcher: {
          ackTimeoutMs,
          tickMs: 30,
          syncPollMs: 20,
          log: () => {},
        },
        env: {},
      },
    });

    let peer: RunningNodeDaemon | undefined;
    t.after(async () => {
      try {
        await peer?.stop();
      } finally {
        await cleanup();
      }
    });

    const dispatcherInternal = gateway.nodeTurnDispatcher['runtime'] as unknown as {
      putInputManifest: (data: Buffer) => Promise<string>;
    };
    const origPutInputManifest = dispatcherInternal.putInputManifest.bind(dispatcherInternal);
    let manifestCallCount = 0;
    dispatcherInternal.putInputManifest = async (data: Buffer): Promise<string> => {
      manifestCallCount += 1;
      if (manifestCallCount === 1) {
        await sleep(manifestDelayMs);
      }
      return origPutInputManifest(data);
    };

    let droppedAssignSentAt = 0;
    let droppedTurnId = '';
    let firstCancelSentAt = 0;
    const server = gateway.nodeBridge.wssServer;
    const origAttach = server.attachConnection.bind(server);
    t.mock.method(server, 'attachConnection', (...args: Parameters<typeof origAttach>) => {
      const [conn] = args;
      const origSend = conn.send.bind(conn);
      conn.send = (raw: string) => {
        const frame = decodeFrame(raw);
        if (frame.type === 'turn.assign' && !droppedTurnId) {
          droppedTurnId = frame.turnId;
          droppedAssignSentAt = Date.now();
          // Drop first turn.assign on the wire so the connected node never sends turn.ack for it.
          return;
        }
        if (frame.type === 'turn.cancel' && frame.turnId === droppedTurnId && !firstCancelSentAt) {
          firstCancelSentAt = Date.now();
        }
        origSend(raw);
      };
      origAttach(...args);
    });

    let driverCalls = 0;
    const nodeDataDir = path.join(dir, 'node');
    peer = await startNodeDaemon({
      nodeId,
      token,
      url: wsUrl,
      mode: 'remote-cas',
      dataDir: nodeDataDir,
      env: { HOME: nodeDataDir },
      emitLogs: false,
      connectTimeoutMs: 5_000,
      remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([
        makeFakeDriver('codex', async function* () {
          driverCalls += 1;
          yield {
            type: 'completed',
            runtimeId: 'codex',
            text: `RECOVERED-${driverCalls}`,
            latencyMs: 2,
            timestamp: Date.now(),
          };
        }),
      ]),
    });

    const cancellations: Array<{ turnId: string; reason: string }> = [];
    peer.client.onNotify((frame) => {
      if (frame.type === 'turn.cancel') {
        cancellations.push({ turnId: frame.turnId, reason: frame.reason });
      }
    });

    seedRemoteWorkerTask(db.raw, nodeId, 'verify genuine unacked turn still times out after ackTimeoutMs');

    await waitFor(() => Boolean(droppedTurnId), 5_000, 'first turn.assign send');
    // Immediately after send (even though manifestDelayMs > ackTimeoutMs already elapsed),
    // the turn MUST still be active and not prematurely cancelled.
    assert.equal(firstCancelSentAt, 0, 'turn_ack_timeout must not fire immediately upon send');

    const coordReplies = db.raw.prepare("SELECT payload FROM inbox WHERE target_actor_id='coord'");
    await waitFor(() => Boolean(coordReplies.get()), 5_000, 'retry turn completion');

    assert.ok(firstCancelSentAt > 0, 'turn_ack_timeout cancel must be sent once ACK window expires');
    const waitedSinceSendMs = firstCancelSentAt - droppedAssignSentAt;
    assert.ok(
      waitedSinceSendMs >= ackTimeoutMs - 15,
      `expected turn_ack_timeout to wait ~${ackTimeoutMs}ms from actual send, got ${waitedSinceSendMs}ms`,
    );
    assert.deepEqual(cancellations, [{ turnId: droppedTurnId, reason: 'turn_ack_timeout' }]);
    assert.equal(driverCalls, 1);

    const firstAttempt = db.raw
      .prepare('SELECT status, failure_reason FROM turn_attempts WHERE turn_id = ?')
      .get(droppedTurnId) as { status?: string; failure_reason?: string } | undefined;
    assert.equal(firstAttempt?.status, 'interrupted');
    assert.equal(firstAttempt?.failure_reason, 'turn_ack_timeout');
  });

  it('aligns dispatchedAt, persisted metadata, and nodeLastSeenAt concurrency guards across >30s preparation and mid-packaging heartbeats', async (t: TestContext) => {
    const tmp = makeTmpDir('leaf-i5246-clock-');
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'file.txt'), 'payload');
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    let nowMs = 1_000;
    const { bridge, nodes, dispatches, cancelledTurns } = createMockBridge(
      [
        makeNode(
          'node-1',
          [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          { transportMode: 'remote-cas', lastSeenAt: 900 },
        ),
      ],
      { now: () => nowMs },
    );

    const savedTurns = new Map<string, PersistedDispatchedTurnMeta>();
    let runnableActors = [
      {
        actorId: 'worker-1',
        kind: 'worker',
        workDir: wsDir,
        remotePrompt: 'first slow package',
        preferredNodeId: 'node-1',
        oldestInboxSeq: 1,
      },
    ];

    let dispatcher!: GatewayNodeTurnDispatcher;
    dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      workspaceStore: { cas, excluded: [] },
      putInputManifest: async (bytes) => {
        // Simulate 30.5s input packaging (> DEFAULT_NODE_TURN_ACK_TIMEOUT_MS = 30s)
        // with two periodic node heartbeats arriving before turn.assign is ever sent.
        nowMs += 15_000;
        nodes.get('node-1')!.lastSeenAt = nowMs;
        dispatcher.onNodeHeartbeat(bridge.getNode!('node-1')!);

        nowMs += 15_500;
        nodes.get('node-1')!.lastSeenAt = nowMs - 500; // last heartbeat at t = 31_000
        dispatcher.onNodeHeartbeat(bridge.getNode!('node-1')!);

        return (await cas.put(bytes)).sha256;
      },
      turnResultStore: {
        get: () => null,
        set: () => {},
        saveDispatchedTurn: (meta) => {
          savedTurns.set(meta.turnId, meta);
        },
        getDispatchedTurn: (turnId) => savedTurns.get(turnId) ?? null,
        deleteDispatchedTurn: (turnId) => {
          savedTurns.delete(turnId);
        },
      },
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => runnableActors,
      now: () => nowMs,
      tickMs: 60_000,
      log: () => {},
      env: {},
    });
    t.after(() => dispatcher.stop());

    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches.length, 1);
    const turnId = dispatches[0]!.frame.turnId;
    const expectedDispatchedAt = 31_500;

    // Metrics & persisted dispatch metadata must record actual send time (31_500), never pass start (1_000).
    assert.equal(dispatcher.getMetrics().lastDispatchedAt, expectedDispatchedAt);
    assert.equal(savedTurns.get(turnId)?.dispatchedAt, expectedDispatchedAt);

    // Immediate post-dispatch tick (5ms after send) must NOT cancel for turn_ack_timeout,
    // AND must NOT treat the pre-dispatch t=31_000 heartbeat as reflecting worker-1's slot on the 1-slot node.
    nowMs = expectedDispatchedAt + 60; // > unackedMarginMs (50ms), still no post-dispatch heartbeat
    runnableActors = [
      ...runnableActors,
      {
        actorId: 'worker-2',
        kind: 'worker',
        workDir: wsDir,
        remotePrompt: 'second task waiting for capacity',
        preferredNodeId: 'node-1',
        oldestInboxSeq: 2,
      },
    ];
    assert.equal(await dispatcher.tickOnce(), 0, '1-slot node must not be over-assigned from pre-dispatch heartbeat');
    assert.equal(cancelledTurns.length, 0);

    // 1ms before the 30s post-send ACK deadline: still waiting for ACK.
    nowMs = expectedDispatchedAt + DEFAULT_NODE_TURN_ACK_TIMEOUT_MS - 1;
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(cancelledTurns.length, 0);

    // Exact 30s post-send ACK deadline without ACK: now cancelled with turn_ack_timeout.
    nowMs = expectedDispatchedAt + DEFAULT_NODE_TURN_ACK_TIMEOUT_MS;
    await dispatcher.tickOnce();
    assert.deepEqual(cancelledTurns, [{ nodeId: 'node-1', turnId, reason: 'turn_ack_timeout' }]);
  });

  it('tracks independent per-turn ACK deadlines when fast and >30s slow packaging run concurrently in the same pass', async (t: TestContext) => {
    const tmp = makeTmpDir('leaf-i5246-batch-');
    const wsFast = path.join(tmp, 'ws-fast');
    const wsSlow = path.join(tmp, 'ws-slow');
    fs.mkdirSync(wsFast, { recursive: true });
    fs.mkdirSync(wsSlow, { recursive: true });
    fs.writeFileSync(path.join(wsFast, 'a.txt'), 'fast');
    fs.writeFileSync(path.join(wsSlow, 'b.txt'), 'slow');
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    let nowMs = 1_000;
    const { bridge, dispatches, cancelledTurns } = createMockBridge(
      [
        makeNode('node-fast', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], {
          transportMode: 'remote-cas',
        }),
        makeNode('node-slow', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], {
          transportMode: 'remote-cas',
        }),
      ],
      { now: () => nowMs },
    );

    const slowRelease = Promise.withResolvers<void>();
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      workspaceStore: { cas, excluded: [] },
      putInputManifest: async (bytes) => {
        const parsed = JSON.parse(bytes.toString('utf8')) as { prompt?: string };
        if (parsed.prompt === 'fast') {
          nowMs = 1_010;
          return (await cas.put(bytes)).sha256;
        }
        await slowRelease.promise;
        nowMs = 31_500;
        return (await cas.put(bytes)).sha256;
      },
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () =>
        dispatches.length > 0
          ? []
          : [
              {
                actorId: 'actor-fast',
                kind: 'worker',
                workDir: wsFast,
                remotePrompt: 'fast',
                preferredNodeId: 'node-fast',
                oldestInboxSeq: 1,
              },
              {
                actorId: 'actor-slow',
                kind: 'worker',
                workDir: wsSlow,
                remotePrompt: 'slow',
                preferredNodeId: 'node-slow',
                oldestInboxSeq: 2,
              },
            ],
      dispatchPrepareConcurrency: 4,
      now: () => nowMs,
      log: () => {},
      env: {},
    });
    t.after(() => dispatcher.stop());

    const passPromise = dispatcher.tickOnce();
    await waitFor(() => dispatches.some((d) => d.frame.actorId === 'actor-fast'), 2_000);
    slowRelease.resolve();
    assert.equal(await passPromise, 2);

    const fastTurnId = dispatches.find((d) => d.frame.actorId === 'actor-fast')!.frame.turnId;
    const slowTurnId = dispatches.find((d) => d.frame.actorId === 'actor-slow')!.frame.turnId;

    // At t = 31_510, actor-fast (dispatched at 1_010, unacked for 30_500ms >= 30_000ms) times out,
    // while actor-slow (dispatched at 31_500, unacked for 10ms < 30_000ms) stays alive and can ACK.
    nowMs = 31_510;
    await dispatcher.tickOnce();
    assert.deepEqual(cancelledTurns, [{ nodeId: 'node-fast', turnId: fastTurnId, reason: 'turn_ack_timeout' }]);

    dispatcher.onTurnAck(slowTurnId, true);
    nowMs = 70_000;
    await dispatcher.tickOnce();
    assert.equal(cancelledTurns.length, 1, 'acked slow turn must remain active past ACK deadline');
  });
});
