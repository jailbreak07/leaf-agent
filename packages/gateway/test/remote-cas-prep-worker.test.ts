import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import threads, { type WorkerOptions } from 'node:worker_threads';
import { KernelClient } from '../../kernel/src/index.ts';
import * as source from '../../node/src/index.ts';
import { PrepWorkerPool } from '../../node/src/remote-cas/prep-worker-pool.ts';
import { waitFor } from './helpers/async.ts';
import { createMockBridge, makeNode } from './helpers/bridge.ts';
import { fetchJson, postJson, readSseEvents } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

// Stop inside the real worker after it has written its blobs but before the
// dispatcher sees the reply. No timing assumptions about how long hashing takes.
function pauseReplies(t: TestContext) {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const preload = `
    import { parentPort, workerData } from 'node:worker_threads';
    const post = parentPort.postMessage.bind(parentPort);
    const gate = workerData.gate;
    parentPort.postMessage = reply => {
      if (reply.result) {
        Atomics.add(gate, 0, 1);
        if (Atomics.wait(gate, 1, 0, 15000) === 'timed-out') throw Error('stuck test gate');
      }
      post(reply);
    };
  `;
  const original = threads.Worker;
  const workers: InstanceType<typeof original>[] = [];
  const urls: string[] = [];
  let cancelled = false;
  threads.Worker = class extends original {
    constructor(url: string | URL, options?: WorkerOptions) {
      if (options?.name !== 'leaf-cas-prep') {
        super(url, options);
        return;
      }
      super(url, {
        ...options,
        workerData: { ...options.workerData, gate },
        execArgv: [...(options.execArgv ?? []), '--import=data:text/javascript,' + encodeURIComponent(preload)],
      });
      workers.push(this);
      urls.push(String(url));
      const post = this.postMessage.bind(this);
      this.postMessage = (message, transferList) => {
        if (message.cancel) cancelled = true;
        post(message, transferList);
      };
    }
  };
  syncBuiltinESMExports();
  const release = () => {
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);
  };
  t.after(() => {
    release();
    threads.Worker = original;
    syncBuiltinESMExports();
  });
  return {
    workers, urls, release,
    wait: () => waitFor(() => Atomics.load(gate, 0) > 0, 8_000, 'CAS worker reply'),
    waitForCancellation: () => waitFor(() => cancelled, 4000, 'CAS cancellation'),
  };
}

function fixture(t: TestContext, api = source) {
  const root = makeTmpDir('leaf-cas-prep-');
  const dir = path.join(root, 'work');
  fs.mkdirSync(dir);
  const excluded = path.join(dir, 'excluded.txt');
  fs.writeFileSync(excluded, 'exclude');
  fs.writeFileSync(path.join(dir, 'readme.txt'), 'original');
  const cas = new api.LocalCasBlobStore({ rootDir: path.join(root, 'cas'), defaultCodec: 'zstd' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { dir, store: { cas, excluded: [excluded] } };
}

function dispatchFixture(t: TestContext, api = source, git = false) {
  const { dir, store } = fixture(t, api);
  const node = makeNode('peer', [
    { agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' },
  ], { transportMode: 'remote-cas', features: git ? [api.GIT_SYNC_FEATURE] : [] });
  const { bridge, dispatches, leaseMachine } = createMockBridge([node]);
  const manifests: Buffer[] = [];
  const env: NodeJS.ProcessEnv = {};
  const dispatcher = new api.GatewayNodeTurnDispatcher({
    nodeBridge: bridge,
    workspaceStore: store,
    putInputManifest: async bytes => {
      manifests.push(bytes);
      return (await store.cas.put(bytes)).sha256;
    },
    getNodeDispatchPolicy: () => ({ mode: 'active' }),
    getSchedulerState: () => ({ draining: false }),
    listRunnable: () => [{
      actorId: 'worker', kind: 'worker', oldestInboxSeq: 1, remotePrompt: 'inspect', workDir: dir, preferredNodeId: node.nodeId,
    }],
    env,
    dispatchPrepareConcurrency: 1,
  });
  t.after(() => dispatcher.stop());
  return { dispatcher, dispatches, manifests, leaseMachine, store, dir, env, node };
}

it('serves HTTP, SSE heartbeats and Stop while the Gateway CAS worker is blocked', async t => {
  const gate = pauseReplies(t);
  const stack = await startGatewayStack({
    createWorkDir: true,
    gatewayOptions: {
      authDisabled: true, sseHeartbeatMs: 30, nodeTokens: { peer: 'test-peer' },
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      nodeTurnDispatcher: { tickMs: 30, syncPollMs: 20 },
    },
  });
  const { gateway, workDir, baseUrl } = stack;
  const assigned: string[] = [];
  const client = new source.LeafNodeClient({
    url: stack.wsUrl, nodeId: 'peer', authToken: 'test-peer', os: 'linux', arch: 'x64',
    placement: 'desktop', transportMode: 'remote-cas',
    runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
    onTurn: async turn => { assigned.push(turn.turnId); return { outcome: 'cancelled' }; },
  });
  t.after(async () => {
    await client.close();
    await stack.cleanup();
  });
  fs.writeFileSync(path.join(workDir, 'data.bin'), Buffer.alloc(1024 * 1024));
  await client.connect();
  await gateway.bridge.upsertActor({ id: 'coord', kind: 'root', name: 'Coordinator', status: 'idle' });
  await gateway.bridge.upsertActor({
    id: 'worker', kind: 'worker', name: 'Worker', parentId: 'coord', status: 'idle',
    model: 'codex/gpt-5', workDir, workspace: { kind: 'dir', root: workDir },
  });
  const issue = await gateway.bridge.createIssue({ title: 'Workspace', status: 'doing', assignee: 'coord' });
  await gateway.bridge.postInbox({
    targetActorId: 'worker', senderId: 'coord', kind: 'delegate', refId: issue.id, readUrgency: 'now',
    payload: { text: 'inspect', preferredNodeId: 'peer' },
  });
  await gate.wait();
  const headers = { connection: 'close' };
  const [health, pings] = await Promise.all([
    fetchJson(baseUrl + '/healthz', { headers, signal: AbortSignal.timeout(4000) }),
    readSseEvents(baseUrl + '/api/sync/stream?since=0', {
      headers, count: 2, predicate: ev => ev.event === 'ping', timeoutMs: 4000,
    }),
  ]);
  assert.equal(health.status, 200);
  assert.equal(pings.length, 2);
  const stop = await postJson(baseUrl + '/api/agents/worker/stop', {}, headers);
  assert.equal(stop.status, 200, stop.raw);
  await gate.waitForCancellation();
  const reply = once(gate.workers[0]!, 'message', { signal: AbortSignal.timeout(4000) });
  gate.release();
  await reply;
  await gateway.nodeTurnDispatcher.stop();
  assert.deepEqual(assigned, []);
  assert.equal(gateway.nodeTurnDispatcher.getMetrics().dispatchedCount, 0);
  assert.equal(stack.db.raw.prepare("SELECT 1 FROM turn_attempts WHERE actor_id = 'worker'").get(), undefined);
});

for (const action of ['cancel', 'disconnect', 'revoke', 'pause', 'stop'] as const) {
  it(`discards a pending workspace on ${action} and never assigns the stale manifest`, async t => {
    const gate = pauseReplies(t);
    const { dispatcher, dispatches, manifests, leaseMachine, dir, node, env } = dispatchFixture(t);
    const tick = dispatcher.tickOnce();
    await gate.wait();
    assert.match(gate.urls[0]!, /\/remote-cas\/prep-worker\.ts$/);
    if (action === 'cancel') {
      dispatcher.onKernelLiveEvent({ kind: 'status', actorId: 'worker', meta: { interrupt: true, inboxSeq: 1 } });
      assert.equal(dispatcher.cancelActorTurn('worker', 'stop', { expectedTurnId: 'previous' }).cancelled, false);
      assert.equal(dispatcher.cancelActorTurn('worker').cancelled, true);
    } else if (action === 'disconnect') {
      dispatcher.onNodeDisconnected(node.nodeId);
      dispatcher.onNodeRegistered(node);
    } else if (action === 'revoke') {
      dispatcher.cancelNodeTurns(node.nodeId, 'credential_revoked');
      dispatcher.onNodeRegistered(node);
    } else if (action === 'pause') {
      env.LEAF_LOCAL_INLINE_DISPATCH_HOLD = '1';
      gate.release();
    } else {
      // Even a completely unresponsive worker must be reaped.
      await dispatcher.stop();
    }
    assert.equal(await tick, 0);
    assert.equal(dispatcher.getMetrics().failedDispatchCount, 0);
    assert.equal(dispatcher.getMetrics().inFlightGuardedActors, 0);
    assert.equal(leaseMachine.listActiveLeases().length, 0);
    assert.equal(dispatches.length, 0);
    assert.equal(manifests.length, 0);
    gate.release();
    if (action !== 'stop') {
      delete env.LEAF_LOCAL_INLINE_DISPATCH_HOLD;
      fs.writeFileSync(path.join(dir, 'readme.txt'), 'new');
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches.length, 1);
      assert.equal(manifests.length, 1);
      assert.deepEqual(JSON.parse(manifests[0]!.toString()).files, [
        {
          path: 'readme.txt', sha256: source.computeSha256(Buffer.from('new')),
          ...(process.platform !== 'win32' ? { executable: false } : {}),
        },
      ]);
    }
    await dispatcher.stop();
    assert.equal(gate.workers.length, 1);
    assert.equal(gate.workers[0]!.threadId, -1);
  });
}

it('bounds active and queued jobs, replaces a crashed worker and drains on close', async t => {
  const gate = pauseReplies(t);
  const { dir, store } = fixture(t);
  const pool = new PrepWorkerPool(store, 1);
  t.after(() => pool.close());
  const run = (controller = new AbortController()) => pool.run({ kind: 'workspace', dir }, controller.signal);
  const first = assert.rejects(run(), /remote_cas_prep_worker_exit/);
  await gate.wait();
  const queued = new AbortController();
  const cancelled = assert.rejects(run(queued), /remote_cas_prep_cancelled/);
  await assert.rejects(run(), /remote_cas_prep_queue_full/);
  queued.abort();
  await cancelled;
  const next = run();
  assert.equal(gate.workers.length, 1);
  await gate.workers[0]!.terminate();
  await first;
  gate.release();
  const result = await next;
  assert.equal(gate.workers.length, 2);
  assert.equal(result.snapshot?.files.length, 1);
  assert.equal(store.cas.getSync(result.snapshot!.files[0]!.sha256)?.data.toString(), 'original');
  await Promise.all([pool.close(), pool.close()]);
  await assert.rejects(run(), /remote_cas_prep_closed/);
  assert.ok(gate.workers.every(worker => worker.threadId === -1));
});

it('keeps an injected CAS writer with its owner for deliverables', async t => {
  const { dir, store } = fixture(t);
  const { cas } = store;
  const put = cas.put.bind(cas);
  let writes = 0;
  cas.put = (...args) => {
    writes++;
    return put(...args);
  };
  const pool = new PrepWorkerPool(store, 1);
  t.after(() => pool.close());
  const { snapshot } = await pool.run({ kind: 'deliverables', dir }, new AbortController().signal);
  assert.equal(writes, 1);
  assert.deepEqual(snapshot?.files.map(file => file.path), ['readme.txt']);
});

const built = new URL('../../node/dist/index.js', import.meta.url);
it('resolves the built worker from the bundled dispatcher and writes a Git bundle to CAS', {
  skip: !fs.existsSync(built) && 'build:dist required',
}, async t => {
  const api: typeof source = await import(built.href);
  const gate = pauseReplies(t);
  const { dir, store, dispatcher, manifests } = dispatchFixture(t, api, true);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', 'readme.txt');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'snapshot');
  gate.release();
  assert.equal(await dispatcher.tickOnce(), 1, dispatcher.getMetrics().lastError ?? undefined);
  assert.match(gate.urls[0]!, /\/node\/dist\/remote-cas\/prep-worker\.js$/);
  const { gitSync } = JSON.parse(manifests[0]!.toString());
  assert.equal(gitSync.baseCommit, git('rev-parse', 'HEAD'));
  assert.ok(await store.cas.stat(gitSync.bundleSha256));
  await dispatcher.stop();
  assert.equal(gate.workers[0]!.threadId, -1);
});

it('unwinds a reserved budget and both leases when revoked during the final RPC', async t => {
  const stack = await startGatewayStack({ createWorkDir: true, gatewayOptions: { authDisabled: true } });
  const client = new KernelClient(stack.socketPath);
  let dispatcher: source.GatewayNodeTurnDispatcher;
  t.after(async () => {
    await dispatcher?.stop();
    await client.close();
    await stack.cleanup();
  });
  await client.connect();
  const node = makeNode('peer', [
    { agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' },
  ], { transportMode: 'remote-cas' });
  await client.request({
    op: 'node.register', nodeId: node.nodeId, os: node.os, arch: node.arch,
    runtimes: node.runtimes, transportMode: 'remote-cas',
  });
  const { bridge, dispatches } = createMockBridge([node]);
  const workspace = {
    kind: 'worktree' as const, id: 'worker', root: stack.workDir,
    repo: path.join(stack.dir, 'repo'), branch: 'leaf/worker', writeScope: ['.'],
  };
  await client.request({
    op: 'actor.upsert', actor: { id: 'worker', kind: 'worker', name: 'Worker', status: 'idle', workspace },
  });
  const { inboxSeq } = await client.request<{ inboxSeq: number }>({
    op: 'inbox.post',
    message: { kind: 'input', senderId: 'user', targetActorId: 'worker', payload: { body: 'inspect' } },
  });
  const cas = new source.LocalCasBlobStore({ rootDir: stack.tracesDir });
  const calls: string[] = [];
  const budget = () => stack.db.raw.prepare('SELECT 1 FROM workspace_budget_reservations').get();
  let reserved = false;
  dispatcher = new source.GatewayNodeTurnDispatcher({
    nodeBridge: bridge,
    workspaceStore: { cas, excluded: [] },
    putInputManifest: async bytes => (await cas.put(bytes)).sha256,
    getNodeDispatchPolicy: () => ({ mode: 'active' }),
    getSchedulerState: () => ({ draining: false }),
    getSettings: () => ({ dailyBudgetCents: 100 }),
    listRunnable: () => [{
      actorId: 'worker', kind: 'worker', preferredNodeId: node.nodeId, oldestInboxSeq: inboxSeq,
      workspace, workDir: stack.workDir, sandboxMode: 'read_only', remotePrompt: 'inspect',
    }],
    kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
      calls.push(req.op);
      const result = await client.request(req as Parameters<KernelClient['request']>[0]);
      if (req.op === 'workspace_budget.reserve') {
        reserved = Boolean(budget());
        dispatcher.cancelNodeTurns(node.nodeId, 'credential_revoked');
      }
      return result as T;
    },
    env: {},
  });
  assert.equal(await dispatcher.tickOnce(), 0);
  await dispatcher.stop();
  assert.equal(dispatches.length, 0);
  assert.deepEqual(calls, [
    'worktree_lease.acquire', 'turn.acquire', 'workspace_budget.reserve', 'turn.release', 'worktree_lease.release',
  ]);
  assert.ok(reserved);
  assert.equal(budget(), undefined);
  for (const table of ['turn_attempts', 'worktree_leases']) {
    const row = stack.db.raw.prepare('SELECT status FROM ' + table + " WHERE actor_id = 'worker'").get();
    assert.equal(row?.status, 'released');
  }
});
