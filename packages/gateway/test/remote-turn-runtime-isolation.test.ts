import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { computeSha256, LeafNodeClient, LocalCasBlobStore, NodeTurnResultStoreDb, type GatewayNodeTurnDispatcherOptions } from '../../node/src/index.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { startGateway } from '../src/server.ts';
import { openGatewayTurnRuntime } from '../src/turn-runtime-factory.ts';
import { waitFor } from './helpers/async.ts';
import { createMockBridge, makeNode } from './helpers/bridge.ts';
import { pausePrepReplies } from './helpers/cas-prep.ts';
import { makeTmpEnv } from './helpers/tmp.ts';

const runtimes = [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }] as const;

function fixture(t: TestContext, remote = false, overrides: Partial<GatewayNodeTurnDispatcherOptions> = {}) {
  const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-turn-');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir);
  fs.writeFileSync(path.join(workDir, 'input.txt'), 'initial');
  let now = 10_000;
  const env: NodeJS.ProcessEnv = {};
  const node = makeNode('peer', [...runtimes], { transportMode: remote ? 'remote-cas' : 'local-fs' });
  const mock = createMockBridge([node], { now: () => now });
  const host = openGatewayTurnRuntime({
    config: {
      stateDbPath: dbPath, tracesDir, settingsPath: path.join(dir, 'settings.json'),
      attachmentsDir: path.join(dir, 'attachments'), uploadsDir: path.join(dir, 'uploads'),
    },
    imStateDbPath: ':memory:', resultDbPath: path.join(dir, 'results.db'),
    channelVault: { vaultDir: path.join(dir, 'vault'), filePath: path.join(dir, 'vault', 'channels.json') },
    env,
    dispatcher: {
      nodeBridge: mock.bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => mock.dispatches.length ? [] : [{
        actorId: 'worker', kind: 'worker', oldestInboxSeq: 1, preferredNodeId: node.nodeId,
        ...(remote ? { workDir, remotePrompt: 'inspect' } : {}),
      }],
      generateTurnId: () => 'job', log: () => {}, now: () => now,
      ackTimeoutMs: 50, tickMs: 60_000, baseBackoffMs: 100,
      ...overrides,
    },
  });
  t.after(async () => {
    await host.runtime.stop();
    host.closeStorage();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { ...mock, ...host, env, node, tracesDir, workDir, advance: (ms: number) => { now += ms; } };
}

it('binds an ACK delivered before dispatchTurn returns to the confirmed lease', async t => {
  const { runtime, bridge, advance, cancelledTurns } = fixture(t);
  const send = bridge.dispatchTurn;
  bridge.dispatchTurn = (nodeId, frame) => {
    const response = send(nodeId, frame);
    runtime.onTurnAck(frame.turnId, true);
    return response;
  };
  assert.equal(await runtime.tickOnce(), 1);
  advance(100);
  await runtime.tickOnce();
  assert.deepEqual(cancelledTurns, []);
  assert.deepEqual(runtime.getDispatchedTurnOwnership('job'), { nodeId: 'peer', leaseEpoch: 1 });
  assert.equal(runtime.cancelActorTurn('worker', 'stop', { expectedTurnId: 'older' }).cancelled, false);
  assert.equal(runtime.cancelActorTurn('worker', 'stop', { expectedTurnId: 'job' }).cancelled, true);
  assert.equal(runtime.getActiveActorTurn('worker'), null);
});

it('settles an inline completion once, even when the lease transition also precedes the send response', async t => {
  const settled: string[] = [];
  const { runtime, bridge, leaseMachine, resultStore } = fixture(t, false, {
    onTurnResult: result => settled.push(result.turnId),
  });
  const send = bridge.dispatchTurn;
  bridge.dispatchTurn = (nodeId, frame) => {
    const response = send(nodeId, frame);
    if (response.ok) {
      const { turnId, leaseEpoch } = response.lease;
      runtime.onTurnAck(turnId, true);
      leaseMachine.completeTurn(turnId, nodeId, leaseEpoch, 'ok');
      runtime.onTurnComplete(turnId, 'ok', { nodeId, leaseEpoch });
    }
    return response;
  };
  runtime.start();
  await waitFor(() => runtime.getMetrics().dispatchedCount === 1);
  assert.deepEqual(settled, ['job']);
  assert.equal(runtime.getActiveActorTurn('worker'), null);
  assert.equal(resultStore.getDispatchedTurn('job'), null);
  assert.equal(runtime.getTurnResult('job')?.actorId, 'worker');
  assert.equal(resultStore.get('job')?.outcome, 'ok');
});

it('reconciles only the current lease after reconnect and isolates an older result for the same turn ID', async t => {
  const { leaseMachine, runtime, node, resultStore } = fixture(t);
  leaseMachine.assignTurn('job', node.nodeId);
  leaseMachine.cancelTurn('job', 'superseded', 1);
  assert.equal(await runtime.tickOnce(), 1);
  leaseMachine.onNodeDisconnected(node.nodeId);
  runtime.onNodeDisconnected(node.nodeId);
  assert.deepEqual(runtime.getDispatchedTurnOwnership('job'), { nodeId: node.nodeId, leaseEpoch: 2 });
  const reconnect = (leaseEpoch: number) =>
    leaseMachine.reconcileNodeHandshake(node.nodeId, [{ turnId: 'job', leaseEpoch, state: 'running' }]);
  assert.deepEqual(reconnect(1).staleTurnIds, ['job']);
  assert.deepEqual(reconnect(2).continuedTurnIds, ['job']);
  runtime.onNodeRegistered({ ...node, sessionId: 'replacement' });
  runtime.onTurnComplete('job', 'error', { nodeId: node.nodeId, leaseEpoch: 1, error: 'old' });
  runtime.onTurnComplete('job', 'error', { nodeId: 'other', leaseEpoch: 2, error: 'wrong node' });
  assert.equal(runtime.getTurnResult('job'), null);
  assert.equal(resultStore.get('job'), null);
  assert.equal(runtime.getActiveActorTurn('worker')?.turnId, 'job');
  runtime.onTurnComplete('job', 'ok', { nodeId: node.nodeId, leaseEpoch: 2 });
  assert.equal(runtime.getActiveActorTurn('worker'), null);
  assert.deepEqual(runtime.listTurnResults().map(r => [r.outcome, r.leaseEpoch]), [['ok', 2]]);
});

it('observes an inline pause during the last budget RPC and releases the claim before resuming', async t => {
  const calls: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const { runtime, env, dispatches } = fixture(t, true, {
    getSettings: () => ({ dailyBudgetCents: 100 }),
    kernelRequest: async <T>(req: { op: string }): Promise<T> => {
      calls.push(req.op);
      if (req.op === 'workspace_budget.reserve' && calls.length === 2) env.LEAF_LOCAL_INLINE_DISPATCH_HOLD = '1';
      return { ok: true, leaseEpoch: 7 } as T;
    },
  });
  assert.equal(await runtime.tickOnce(), 0);
  await waitFor(() => calls.includes('turn.release'));
  assert.deepEqual(calls, ['turn.acquire', 'workspace_budget.reserve', 'turn.release']);
  assert.equal(dispatches.length, 0);
  assert.equal(await runtime.tickOnce(), 0);
  delete env.LEAF_LOCAL_INLINE_DISPATCH_HOLD;
  assert.equal(await runtime.tickOnce(), 1);
  assert.equal(dispatches.length, 1);
});

for (const interruption of ['worker exit', 'workspace epoch change'] as const) {
  it(`discards the old snapshot on ${interruption} and dispatches only the rebuilt input`, async t => {
    const gate = pausePrepReplies(t);
    const { runtime, dispatches, resultStore, workDir, advance, tracesDir } = fixture(t, true);
    const tick = runtime.tickOnce();
    await gate.wait();
    if (interruption === 'worker exit') {
      await gate.workers[0]!.terminate();
    } else {
      runtime.onWorkspaceEpochChange!('restored', { wake: false });
      await gate.waitForCancellation();
    }
    gate.release();
    assert.equal(await tick, 0);
    assert.equal(runtime.getMetrics().inFlightGuardedActors, 0);
    assert.equal(dispatches.length, 0);
    assert.deepEqual(runtime.listTurnResults(), []);
    assert.equal(resultStore.getDispatchedTurn('job'), null);

    fs.writeFileSync(path.join(workDir, 'input.txt'), 'replacement');
    advance(1_000);
    assert.equal(await runtime.tickOnce(), 1, runtime.getMetrics().lastError ?? undefined);
    if (interruption === 'worker exit') assert.equal(gate.workers.length, 2);
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const manifest = cas.getSync(dispatches[0]!.frame.inputManifestSha256!)!;
    const files = JSON.parse(manifest.data.toString()).files;
    assert.equal(cas.getSync(files[0].sha256)?.data.toString(), 'replacement');
    assert.equal(dispatches.length, 1);
    await runtime.stop();
    assert.ok(gate.workers.every(worker => worker.threadId === -1));
  });
}

it('keeps an injected result store and completed writeback intact while the gateway closes mid-boundary', async t => {
  const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-turn-close-');
  const socketPath = path.join(dir, 'kernel.sock');
  const workDir = dir;
  const appPath = path.join(workDir, 'app.txt');
  const initial = Buffer.from('initial host content\n');
  const replacement = Buffer.from('replacement host content\n');
  fs.writeFileSync(appPath, initial);
  const initialSha = computeSha256(initial);
  const replacementSha = computeSha256(replacement);
  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
  const nodeId = 'close-node';
  const token = 'close-token';
  const resultDbPath = path.join(dir, 'custom-results.db');
  const injectedStore = new NodeTurnResultStoreDb(resultDbPath);
  let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
  let reopenedGateway: Awaited<ReturnType<typeof startGateway>> | undefined;
  let client: LeafNodeClient | undefined;
  let reopenedClient: LeafNodeClient | undefined;
  const calls: string[] = [];
  const boundaryEntered = Promise.withResolvers<void>();
  const releaseBoundary = Promise.withResolvers<void>();
  let boundaryTurnId: string | undefined;
  let inputManifestSha: string | undefined;

  t.after(async () => {
    releaseBoundary.resolve();
    await client?.close().catch(() => {});
    await reopenedClient?.close().catch(() => {});
    await gateway?.close().catch(() => {});
    await reopenedGateway?.close().catch(() => {});
    await kernel.close().catch(() => {});
    try { db.close(); } catch { /* ignore double-close */ }
    injectedStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await kernel.start();
  const handleRequest = kernel.handleRequest.bind(kernel);
  t.mock.method(kernel, 'handleRequest', async (...args: Parameters<typeof handleRequest>) => {
    const request = args[0] as { op?: string; boundary?: { turnId?: string } };
    if (request.op === 'boundary.commit') {
      boundaryTurnId = request.boundary?.turnId;
      assert.deepEqual(fs.readFileSync(appPath), replacement);
      boundaryEntered.resolve();
      await releaseBoundary.promise;
    }
    return handleRequest(...args);
  });

  const seedNow = Date.now();
  db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
    VALUES ('root', 'root', 'Root', 'idle', 'default', ?, ?)`).run(workDir, seedNow);
  db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, read_only, work_dir, workspace_json, updated_at)
    VALUES ('worker-close', 'worker', 'Worker', 'root', 'idle', 'default', 0, ?, ?, ?)`).run(
    workDir, JSON.stringify({ kind: 'dir', root: workDir }), seedNow,
  );
  db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
    VALUES ('worker-close', 'root', 'delegate', ?, 'now', ?, ?)`).run(
    JSON.stringify({ text: 'update app.txt', preferredNodeId: nodeId }), seedNow, seedNow,
  );

  gateway = await startGateway({
    host: '127.0.0.1', port: 0, stateDbPath: dbPath, socketPath, tracesDir,
    nodeTokens: { [nodeId]: token }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
    nodeTurnDispatcher: {
      tickMs: 20, syncPollMs: 20, turnResultStore: injectedStore,
      log: () => {},
    },
    autoDiscoverPlugins: false, env: {},
  });
  const { url } = gateway.address();
  client = new LeafNodeClient({
    url: url.replace(/^http/, 'ws') + '/ws/node', nodeId, authToken: token, transportMode: 'remote-cas',
    runtimes: [...runtimes],
    onTurn: async turn => {
      calls.push(turn.turnId);
      inputManifestSha = turn.inputManifestSha256;
      const output = Buffer.from(JSON.stringify({
        schemaVersion: 1, turnId: turn.turnId, actorId: turn.actorId, nodeId,
        inputBlobRefs: [turn.inputManifestSha256], artifacts: [{
          path: 'app.txt', action: 'modified', baseSha256: initialSha,
          sha256: replacementSha, sizeBytes: replacement.byteLength,
        }], text: 'updated app', usage: { inputTokens: 10, outputTokens: 4, costUsd: 0 },
      }));
      const casHeaders = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' };
      for (const [sha, body] of [[replacementSha, replacement], [computeSha256(output), output]] as const) {
        const response = await fetch(url + '/api/node/cas/' + sha, { method: 'PUT', headers: casHeaders, body });
        assert.equal(response.status, 200);
      }
      return { outcome: 'ok', outputSha256: computeSha256(output) };
    },
  });
  await client.connect();
  await waitFor(() => boundaryTurnId !== undefined, 5_000, 'boundary commit');
  assert.equal(calls.length, 1);
  assert.equal(boundaryTurnId, calls[0]);
  assert.equal(fs.readFileSync(appPath, 'utf8'), replacement.toString('utf8'));
  assert.equal(injectedStore.pendingDrains().length, 1);
  assert.equal(gateway.getNodeTurnResult(calls[0]!)?.outcome, 'ok');
  assert.ok(inputManifestSha);
  const manifest = new LocalCasBlobStore({ rootDir: tracesDir }).getSync(inputManifestSha!);
  assert.ok(manifest);
  const files = (JSON.parse(manifest!.data.toString('utf8')) as { files?: Array<{ path: string }> }).files ?? [];
  assert.equal(files.some(file => file.path === path.basename(resultDbPath)), false);

  const closePromise = gateway.close({ drainTimeoutMs: 100 });
  let closedEarly = false;
  void closePromise.then(() => { closedEarly = true; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(closedEarly, false, 'gateway close must wait for the in-flight boundary');
  assert.equal(injectedStore.isClosed(), false, 'injected result store remains caller-owned during close');
  releaseBoundary.resolve();
  await closePromise;
  assert.equal(injectedStore.isClosed(), false, 'gateway must not close an injected result store');
  assert.equal(fs.readFileSync(appPath, 'utf8'), replacement.toString('utf8'));

  reopenedGateway = await startGateway({
    host: '127.0.0.1', port: 0, stateDbPath: dbPath, socketPath, tracesDir,
    nodeTokens: { [nodeId]: token }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
    nodeTurnDispatcher: { tickMs: 20, syncPollMs: 20, turnResultStore: injectedStore, log: () => {} },
    autoDiscoverPlugins: false, env: {},
  });
  const reopenedUrl = reopenedGateway.address().url;
  reopenedClient = new LeafNodeClient({
    url: reopenedUrl.replace(/^http/, 'ws') + '/ws/node', nodeId, authToken: token, transportMode: 'remote-cas',
    runtimes: [...runtimes], onTurn: async turn => {
      calls.push(turn.turnId);
      return { outcome: 'error', error: 'unexpected duplicate dispatch' };
    },
  });
  await reopenedClient.connect();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(calls, [boundaryTurnId]);
  assert.equal(reopenedGateway.listNodeTurnResults({ actorId: 'worker-close' })[0]?.outcome, 'ok');
  assert.equal(injectedStore.pendingDrains().length, 0);
});
