import assert from 'node:assert/strict';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { startNodeDaemon, type RunningNodeDaemon } from '../../cli/src/node-daemon.ts';
import { makeFakeDriver } from '../../cli/test/helpers/stubs.ts';
import { RuntimeDriverRegistry, decodeFrame, type TurnAckFrame, type TurnAssignFrame } from '../../node/src/index.ts';
import { GatewayNodeTurnDispatcher } from '../../node/src/index.ts';
import { waitFor } from './helpers/async.ts';
import { createMockBridge, makeNode } from './helpers/bridge.ts';
import { startGatewayStack } from './helpers/stack.ts';

async function dispatchWithLoss(t: TestContext, loss: 'turn.ack' | 'turn.assign', holdResult = false) {
  const nodeId = 'remote-node';
  const token = 'reconnect-test';
  const { db, gateway, dir, wsUrl, cleanup } = await startGatewayStack({
    kernelOptions: { env: {} },
    gatewayOptions: {
      nodeTokens: { [nodeId]: token }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25, log: () => {} }, env: {},
    },
  });
  const finish = Promise.withResolvers<void>();
  let peer: RunningNodeDaemon | undefined;
  t.after(async () => {
    finish.resolve();
    try { await peer?.stop(); } finally { await cleanup(); }
  });

  // Drop a frame at the transport boundary, before the receiver processes it.
  const server = gateway.nodeBridge.wssServer;
  const attach = server.attachConnection.bind(server);
  let dropped: TurnAckFrame | TurnAssignFrame | undefined;
  t.mock.method(server, 'attachConnection', (...args: Parameters<typeof attach>) => {
    const [conn] = args;
    if (loss === 'turn.ack') {
      const listen = conn.onMessage.bind(conn);
      conn.onMessage = receive => listen(raw => {
        const frame = decodeFrame(raw);
        if (frame.type === 'turn.ack' && frame.accepted) {
          dropped = frame;
          conn.destroy!('lost_ack');
          return;
        }
        receive(raw);
      });
    } else {
      const send = conn.send.bind(conn);
      conn.send = raw => {
        const frame = decodeFrame(raw);
        if (!dropped && frame.type === 'turn.assign') {
          dropped = frame;
          return;
        }
        send(raw);
      };
    }
    attach(...args);
  }, { times: 1 });

  let calls = 0;
  const dataDir = path.join(dir, 'node');
  peer = await startNodeDaemon({
    nodeId, token, url: wsUrl, mode: 'remote-cas', dataDir, env: { HOME: dataDir },
    emitLogs: false, connectTimeoutMs: 5_000, remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([makeFakeDriver('codex', async function* () {
      calls++;
      const text = 'ANSWER-' + calls;
      if (holdResult) await finish.promise;
      yield { type: 'completed', runtimeId: 'codex', text,
        usage: { inputTokens: 2000, outputTokens: 100, costUsd: 0.12 }, latencyMs: 1, timestamp: Date.now() };
    })]),
  });
  const { client } = peer;
  // Reconnect explicitly once the simulated outage has crossed the ACK deadline.
  client.disableReconnect();
  const cancellations: string[] = [];
  client.onNotify(frame => {
    if (frame.type === 'turn.cancel') cancellations.push(frame.reason);
  });
  const now = Date.now();
  db.raw.prepare(`INSERT INTO actors (id, kind, name, status, updated_at)
    VALUES ('coord', 'root', 'Coord', 'idle', ?)`).run(now);
  db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, read_only, workspace_json, updated_at)
    VALUES ('worker', 'worker', 'Worker', 'coord', 'idle', 'codex', 1, '{"kind":"none"}', ?)`).run(now);
  db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
    VALUES ('worker', 'coord', 'delegate', ?, 'now', ?, ?)`).run(JSON.stringify({ text: 'answer once', preferredNodeId: nodeId }), now, now);
  const { turnId, leaseEpoch } = await waitFor(() => dropped, 5_000, loss);
  return { db: db.raw, gateway, client, turnId, leaseEpoch, cancellations, calls: () => calls, finish: finish.resolve };
}

function advancePastAckTimeout(t: TestContext) {
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + 32_000);
}

for (const state of ['completing', 'running'] as const) {
  it(`reconnecting while ${state} after a lost ACK delivers the answer and usage once`, async t => {
    const { db, gateway, client, turnId, leaseEpoch, cancellations, calls, finish } =
      await dispatchWithLoss(t, 'turn.ack', state === 'running');
    await waitFor(() => !client.isConnected() && calls() === 1 &&
      client.getPendingCompletionCount() === (state === 'completing' ? 1 : 0), 5_000, 'offline ' + state);
    assert.deepEqual(client.getActiveLeaseTokens(), [{ turnId, leaseEpoch, state }]);
    const lease = gateway.nodeBridge.getTurnLease(turnId);
    assert.equal(lease?.state, 'grace_disconnected');
    advancePastAckTimeout(t);
    assert.ok(lease.graceExpiresAt && Date.now() < lease.graceExpiresAt);
    const ack = await client.connect(5_000);
    assert.deepEqual(ack.reconciledLeases, [{ turnId, leaseEpoch, action: 'continue' }]);
    finish();

    const replies = db.prepare("SELECT payload FROM inbox WHERE target_actor_id='coord'");
    await waitFor(() => replies.get() && !client.getPendingCompletionCount(), 5_000, 'delivered answer');
    assert.deepEqual({
      calls: calls(), cancellations,
      answers: db.prepare("SELECT summary FROM messages_meta WHERE role='assistant'").all().map(r => r.summary),
      replies: replies.all().map(r => JSON.parse(String(r.payload)).body),
      spent: db.prepare("SELECT spent_cents FROM actors WHERE id='worker'").get()?.spent_cents,
      charged: db.prepare("SELECT accounting_id FROM api_spend WHERE actor_id='worker'").all().map(r => r.accounting_id),
      attempts: db.prepare('SELECT turn_id, status, failure_reason FROM turn_attempts').all()
        .map(r => [r.turn_id, r.status, r.failure_reason]),
    }, {
      calls: 1, cancellations: [], answers: ['ANSWER-1'], replies: ['ANSWER-1'],
      spent: 12, charged: ['remote-cas:' + turnId], attempts: [[turnId, 'completed', null]],
    });
    assert.equal(db.prepare("SELECT 1 FROM inbox WHERE target_actor_id='worker' AND drained_at IS NULL").get(), undefined);
  });
}

it('a connected node that never receives the assignment still times out and retries', async t => {
  const { db, gateway, client, turnId, cancellations, calls } = await dispatchWithLoss(t, 'turn.assign');
  assert.deepEqual(client.getActiveLeaseTokens(), []);
  assert.equal(gateway.nodeBridge.getTurnLease(turnId)?.state, 'connected');
  advancePastAckTimeout(t);
  await gateway.nodeTurnDispatcher.tickOnce();
  const completed = db.prepare("SELECT 1 FROM turn_attempts WHERE status='completed'");
  await waitFor(() => completed.get(), 5_000, 'retry');
  assert.deepEqual(cancellations, ['turn_ack_timeout']);
  assert.equal(calls(), 1);
  const first = db.prepare('SELECT status, failure_reason FROM turn_attempts WHERE turn_id=?').get(turnId);
  assert.equal(first?.status, 'interrupted');
  assert.equal(first?.failure_reason, 'turn_ack_timeout');
});

it('a replacement connection confirms only the matching epoch and preserves the turn deadline', async t => {
  let now = 10_000;
  const node = makeNode('node', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }]);
  const { bridge, leaseMachine, dispatches, cancelledTurns } = createMockBridge([node], { now: () => now });
  const dispatcher = new GatewayNodeTurnDispatcher({
    nodeBridge: bridge, env: {}, now: () => now, maxTurnDurationMs: 60_000, tickMs: 60_000, log: () => {},
    getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
    listRunnable: () => dispatches.length ? [] : ['held', 'stale'].map(actorId => ({ actorId, kind: 'worker' })),
    generateTurnId: actorId => actorId,
  });
  t.after(() => dispatcher.stop());
  dispatcher.start();
  await waitFor(() => dispatches.length === 2);
  // The old socket hasn't closed yet, so both leases still look connected.
  now += 20_000;
  const result = leaseMachine.reconcileNodeHandshake(node.nodeId, [
    { turnId: 'held', leaseEpoch: 1, state: 'running' },
    { turnId: 'stale', leaseEpoch: 2, state: 'running' },
  ]);
  assert.deepEqual(result.continuedTurnIds, ['held']);
  now += 12_000;
  await dispatcher.tickOnce();
  assert.deepEqual(cancelledTurns, [{ nodeId: 'node', turnId: 'stale', reason: 'turn_ack_timeout' }]);
  now += 28_000;
  await dispatcher.tickOnce();
  assert.deepEqual(cancelledTurns[1], { nodeId: 'node', turnId: 'held', reason: 'turn_timeout' });
});
