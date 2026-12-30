import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { GatewayNodeTurnDispatcher } from '../../node/src/index.ts';
import { waitFor } from '../../gateway/test/helpers/async.ts';
import { createMockBridge, makeNode } from '../../gateway/test/helpers/bridge.ts';
import { startGatewayStack, type StartGatewayStackOptions } from '../../gateway/test/helpers/stack.ts';
import { computeSha256, LeafNodeClient } from '../../node/src/index.ts';
import {
  budgetLimits,
  getWorkspaceBudgetInFlightCents,
  workspaceBudget,
  type WorkspaceBudgetReserveResult,
} from '../../store/src/index.ts';
import { BoundaryClient } from '../src/boundary-client.ts';
import type { ModelProvider, ModelResponse } from '../src/pi-core/provider-adapter.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { type TurnSummary } from '../src/runner-loop.ts';

const reply = (rawCostCents = 0): ModelResponse => ({
  text: 'done',
  toolCalls: [],
  stopReason: 'stop',
  usage: { inputTokens: 10, outputTokens: 5, costCents: Math.round(rawCostCents), rawCostCents, billingMode: 'billed' },
});

async function setup(
  t: TestContext,
  settings: { dailyBudgetCents?: number; monthlyBudgetCents?: number },
  gatewayOptions?: StartGatewayStackOptions['gatewayOptions'],
) {
  const stack = await startGatewayStack({ prefix: 'inflight-budget-', gatewayOptions });
  const { dbPath, tracesDir, socketPath, settingsPath, dir, baseUrl } = stack;
  const client = new BoundaryClient(socketPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  t.after(async () => {
    db.close();
    await client.close();
    await stack.cleanup();
  });
  await client.connect();
  const write = await fetch(baseUrl + '/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ settings }),
  });
  assert.equal(write.status, 200, await write.text());
  const monitor = async () => {
    const response = await fetch(baseUrl + '/api/monitor/spend');
    assert.equal(response.status, 200);
    return (await response.json()).budget as ReturnType<typeof workspaceBudget>;
  };
  async function seed(actorId: string, model = 'openai/gpt-5') {
    await client.upsertActor({ id: actorId, kind: 'worker', name: actorId, model, budgetCents: 10000, workDir: dir });
    const { inboxSeq } = await client.postInbox({
      targetActorId: actorId,
      senderId: 'user',
      kind: 'user_message',
      payload: { text: 'hello' },
    });
    return { actorId, kind: 'worker' as const, model, oldestInboxSeq: inboxSeq, oldestInboxCreatedAt: Date.now() };
  }
  const config = { dbPath, tracesDir, socketPath, settingsPath, env: { HOME: dir, LEAF_HOME: dir } };
  function run(
    actorId: string,
    generate: ModelProvider['generate'],
    options: {
      turnId?: string;
      externalSignal?: AbortSignal;
      localFree?: boolean;
    } = {},
  ) {
    return runFixtureTurn({
      ...config,
      actorId,
      sessionId: 'session-' + actorId,
      turnId: options.turnId,
      externalSignal: options.externalSignal,
      runtimeMode: 'api',
      provider: { kind: 'openai', generate, localFree: options.localFree },
    });
  }
  return {
    db,
    client,
    baseUrl,
    wsUrl: stack.wsUrl,
    settings,
    config,
    monitor,
    seed,
    run,
    inFlight: () => getWorkspaceBudgetInFlightCents(db),
  };
}

describe('multi-process workspace in-flight budget reservations and reclamation', () => {
  it('shares Gateway holds with the monitor and an independent Runner and hands off a full cap once', async (t) => {
    const w = await setup(t, { dailyBudgetCents: 50 });
    const candidates = [await w.seed('one'), await w.seed('two')];
    await w.seed('child');
    await w.seed('free');
    const mock = createMockBridge([
      makeNode('local', [{ agentType: 'default', health: 'healthy', maxConcurrency: 4, availableConcurrency: 4 }]),
    ]);
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: mock.bridge,
      store: { db: w.db },
      kernelSocketPath: w.config.socketPath,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSettings: () => w.settings,
      getSchedulerState: () => ({ activeTurnActorIds: [], quarantinedActorIds: [], haltedEngines: [], openProviderCircuits: [] }),
      listRunnable: () => candidates,
      generateTurnId: (actorId) => 'dispatch-' + actorId,
    });
    try {
      assert.equal((await w.monitor()).daily.inFlightCents, 0); // warm the response cache
      assert.equal(await dispatcher.tickOnce(), 2);
      const { daily } = await w.monitor();
      assert.equal(daily.inFlightCents, 50);
      assert.equal(daily.exceeded, true);
      // New process, read-only Runner connection and the real settings file.
      const { dbPath, socketPath, tracesDir, env } = w.config;
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          '--conditions=@leaf/source',
          '--input-type=module',
          '-e',
          `
      import { readFileSync } from 'node:fs';
      import { ReadOnlyLocalStore } from '${new URL('../src/store-ro.ts', import.meta.url).href}';
      import { runTurnLoop } from '${new URL('../src/runner-loop.ts', import.meta.url).href}';
      import { workspaceBudget, budgetLimits, budgetBlock } from '${new URL('../../store/src/index.ts', import.meta.url).href}';
      const config = ${JSON.stringify(w.config)};
      const store = new ReadOnlyLocalStore(config);
      const settings = JSON.parse(readFileSync(config.settingsPath, 'utf8'));
      const { daily } = workspaceBudget(store.db, budgetLimits(settings));
      const reason = budgetBlock(store.db, settings, 'billed');
      const result = await runTurnLoop({ ...config, actorId: 'child', sessionId: 'child', runtimeMode: 'api',
        provider: { kind: 'openai', async generate() { throw Error('must be blocked before dispatch'); } } });
      store.close();
      console.log(JSON.stringify({ pid: process.pid, daily, reason, status: result.status, blocked: result.workspaceBudgetBlocked }));
    `,
        ],
        {
          timeout: 10_000,
          env: {
            ...env,
            LEAF_STATE_DB: dbPath,
            LEAF_DATA_DIR: env.HOME,
            LEAF_TRACES_DIR: tracesDir,
            LEAF_KERNEL_SOCK: socketPath,
            LEAF_KERNEL_SOCKET: socketPath,
          },
        },
      );
      const child = JSON.parse(stdout);
      assert.notEqual(child.pid, process.pid);
      assert.deepEqual(child.daily, daily);
      assert.match(child.reason, /在途/);
      assert.equal(child.status, 'blocked');
      assert.equal(child.blocked, true);
      assert.equal(w.db.prepare("SELECT 1 FROM turn_attempts WHERE actor_id = 'child'").get(), undefined);
      const free = await w.run(
        'free',
        async () => {
          assert.equal(w.inFlight(), 50);
          const response = reply();
          response.usage.billingMode = 'local_free';
          return response;
        },
        { localFree: true },
      );
      assert.equal(free.status, 'completed', free.reason);
      const { actorId, turnId } = mock.dispatches[0]!.frame;
      assert.ok(actorId);
      const result = await w.run(
        actorId,
        async () => {
          assert.equal(w.inFlight(), 50);
          // A delayed cancellation of the original handoff cannot release the running turn.
          const res = await w.client.request({ op: 'workspace_budget.release', actorId, turnId });
          assert.deepEqual(res, { released: false });
          assert.equal(w.inFlight(), 50);
          return reply(1);
        },
        { turnId },
      );
      assert.equal(result.status, 'completed', result.reason);
      assert.equal(w.inFlight(), 25);
    } finally {
      await dispatcher.stop();
    }
    assert.equal((await w.monitor()).daily.inFlightCents, 0);
  });

  it('ties a remote-cas Gateway dispatch to its Kernel lease until spend commits', async (t) => {
    const nodeId = 'remote',
      authToken = 'test-node';
    const w = await setup(
      t,
      { dailyBudgetCents: 25 },
      {
        nodeTokens: { [nodeId]: authToken },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25 },
      },
    );
    await w.client.upsertActor({ id: 'root', kind: 'root', name: 'root' });
    await w.client.request({ op: 'issue.create', issue: { id: 'I42', title: 'test', createdBy: 'root' } });
    await w.client.upsertActor({
      id: 'remote-worker',
      kind: 'worker',
      name: 'remote-worker',
      model: 'default',
      parentId: 'root',
      workspace: { kind: 'none' },
    });
    const gate = Promise.withResolvers<void>();
    let started = false;
    const node = new LeafNodeClient({
      url: w.wsUrl,
      nodeId,
      authToken,
      transportMode: 'remote-cas',
      runtimes: [{ agentType: 'default', health: 'healthy', maxConcurrency: 1, availableConcurrency: 1 }],
      async onTurn(turn) {
        started = true;
        await gate.promise;
        const body = Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            turnId: turn.turnId,
            actorId: turn.actorId,
            nodeId,
            runtimeId: 'http-api',
            inputBlobRefs: [turn.inputManifestSha256],
            artifacts: [],
            text: 'done',
            usage: { inputTokens: 20, outputTokens: 3, costUsd: 0.07 },
          }),
        );
        const sha = computeSha256(body);
        const response = await fetch(w.baseUrl + '/api/node/cas/' + sha, {
          method: 'PUT',
          headers: { Authorization: 'Bearer ' + authToken, 'Content-Type': 'application/octet-stream' },
          body,
        });
        assert.equal(response.status, 200);
        return { outcome: 'ok', outputSha256: sha };
      },
    });
    try {
      await node.connect();
      await w.client.postInbox({
        targetActorId: 'remote-worker',
        senderId: 'root',
        kind: 'delegate',
        refId: 'I42',
        payload: { issueId: 'I42', text: 'task', preferredNodeId: nodeId },
      });
      await waitFor(() => started, 5000);
      assert.equal((await w.monitor()).daily.inFlightCents, 25);
      assert.ok(
        w.db
          .prepare(`SELECT 1 FROM workspace_budget_reservations r JOIN turn_attempts t
      ON t.actor_id = r.actor_id AND t.lease_epoch = r.lease_epoch WHERE t.status = 'running'`)
          .get(),
      );
      gate.resolve();
      await waitFor(() => w.inFlight() === 0, 5000);
      assert.equal((await w.monitor()).daily.spentCents, 7);
    } finally {
      gate.resolve();
      await node.close();
    }
  });

  it('admits one of four concurrent paid runTurnLoop calls under 35 cents, retaining the other inboxes', async (t) => {
    const w = await setup(t, { dailyBudgetCents: 35 });
    const actors = ['w1', 'w2', 'w3', 'w4'];
    for (const id of actors) await w.seed(id);
    const gate = Promise.withResolvers<void>();
    const finished: TurnSummary[] = [];
    let entered = 0;
    const turns = actors.map((id) =>
      w
        .run(id, async () => {
          entered++;
          await gate.promise;
          return reply(30.0075);
        })
        .then((result) => finished.push(result)),
    );
    try {
      await waitFor(() => entered + finished.length === 4, 5000);
      assert.equal(entered, 1, JSON.stringify(finished));
      assert.equal(finished.filter((r) => r.status === 'blocked' && r.workspaceBudgetBlocked).length, 3);
      for (const r of finished) {
        assert.match(r.reason!, /在途/);
        assert.deepEqual(r.drainedInboxSeqs, []);
        assert.ok(w.db.prepare('SELECT 1 FROM inbox WHERE target_actor_id = ? AND drained_at IS NULL').get(r.actorId));
      }
      const { daily } = await w.monitor();
      assert.equal(daily.spentCents, 0);
      assert.equal(daily.inFlightCents, 25);
      assert.equal(daily.effectiveCents, 25);
    } finally {
      gate.resolve();
      await Promise.all(turns);
    }
    assert.equal(finished.filter((r) => r.status === 'completed').length, 1);
    const { daily } = await w.monitor();
    assert.equal(daily.inFlightCents, 0);
    assert.equal(daily.spentCents, 30.0075);
    assert.equal(daily.exceeded, false);
  });

  it('releases the clamped monthly hold on provider failure, abort and CLI completion', async (t) => {
    const w = await setup(t, { monthlyBudgetCents: 10 });
    for (const id of ['failure', 'abort']) {
      await w.seed(id);
      const controller = new AbortController();
      let seen = 0;
      const result = await w.run(
        id,
        async () => {
          seen = (await w.monitor()).monthly.inFlightCents;
          if (id === 'abort') controller.abort('turn_cancelled');
          throw new Error(id === 'abort' ? 'aborted' : 'simulated provider failure');
        },
        { externalSignal: controller.signal },
      );
      assert.equal(seen, 10);
      assert.equal(result.status, id === 'abort' ? 'interrupted' : 'failed', result.reason);
      assert.equal((await w.monitor()).monthly.inFlightCents, 0);
      assert.equal((await w.monitor()).monthly.spentCents, 0, id);
    }
    for (const [model, expected] of [
      ['delegate:test-cli', 10],
      ['delegate:codex', 0],
    ] as const) {
      const actorId = model.split(':')[1]!;
      await w.seed(actorId, model);
      let seen: number | undefined;
      const result = await runTurnLoop({
        ...w.config,
        actorId,
        sessionId: actorId,
        requireSandboxedDelegate: true,
        delegateExecutor: {
          async runDelegate() {
            seen = w.inFlight();
            return {
              exitCode: 0,
              text: 'done',
              ...(expected
                ? {
                    usage: { inputTokens: 1000, outputTokens: 250, costCents: 7 },
                  }
                : {}),
            };
          },
        },
      });
      assert.equal(seen, expected, result.reason);
      assert.equal(result.status, 'completed', result.reason);
      assert.equal(w.inFlight(), 0);
      assert.equal((await w.monitor()).monthly.spentCents, 7);
    }
  });

  it('reclaims abandoned holds on disconnect, real lease expiry and unclaimed dispatch timeout', async (t) => {
    const w = await setup(t, { dailyBudgetCents: 25 });
    const limits = budgetLimits(w.settings);
    for (const actorId of ['disconnect', 'expiry']) {
      await w.seed(actorId);
      const owner = new BoundaryClient(w.config.socketPath);
      const turnId = 'orphan';
      await owner.connect();
      try {
        if (actorId === 'disconnect') {
          // Crash during setup, before the Runner makes its own reserve call.
          const pending = await w.client.request<WorkspaceBudgetReserveResult>({
            op: 'workspace_budget.reserve',
            actorId,
            turnId,
            ttlMs: 30_000,
            ...limits,
          });
          assert.ok(pending.ok);
        }
        const lease = await owner.request<{ ok: boolean; leaseEpoch: number }>({
          op: 'turn.acquire',
          actorId,
          turnId,
          leaseTtlMs: actorId === 'expiry' ? 500 : 30_000,
        });
        assert.ok(lease.ok);
        const request = { op: 'workspace_budget.reserve' as const, actorId, turnId, leaseEpoch: lease.leaseEpoch, ...limits };
        await assert.rejects(w.client.request(request), { code: 'TURN_NOT_OWNED' });
        if (actorId === 'expiry') assert.ok((await owner.request<WorkspaceBudgetReserveResult>(request)).ok);
        assert.equal(w.inFlight(), 25);
        // A renewable attempt is never pruned by a fixed reservation TTL.
        assert.equal(getWorkspaceBudgetInFlightCents(w.db, Date.now() + 3_600_000), 25);
        if (actorId === 'disconnect') await owner.close();
        await waitFor(() => w.inFlight() === 0, 4000);
        const attempt = w.db.prepare('SELECT status, recovery_source FROM turn_attempts WHERE actor_id = ?').get(actorId);
        assert.equal(attempt?.status, 'interrupted');
        assert.equal(attempt?.recovery_source, actorId === 'expiry' ? 'turn_lease_expired' : 'runner_disconnect');
        if (actorId === 'expiry') await assert.rejects(owner.request(request), { code: 'TURN_NOT_OWNED' });
      } finally {
        await owner.close();
      }
    }
    const pending = await w.client.request<WorkspaceBudgetReserveResult>({
      op: 'workspace_budget.reserve',
      actorId: 'expiry',
      turnId: 'unclaimed',
      ttlMs: 200,
      ...limits,
    });
    assert.ok(pending.ok);
    assert.equal((await w.monitor()).daily.inFlightCents, 25);
    await waitFor(() => w.inFlight() === 0);
    assert.equal((await w.monitor()).daily.inFlightCents, 0);
  });
});
