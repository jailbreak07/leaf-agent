import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { runTurnLoop } from '../../runner/src/runner-loop.ts';
import {
  BoundaryClient,
  ReadOnlyLocalStore,
  runDelegateTurn,
  RuntimeRegistry,
} from '../../runner/src/index.ts';
import { nextBudgetResetAt } from '../../store/src/index.ts';
import { startRunnerLoop } from '../src/runner-daemon.ts';
import {
  reconcileWorkspaceBudgetWaits,
  settleRunnerTurnSummary,
  type RunnerTurnState,
} from '../src/runner-turn-outcome.ts';
import { waitFor } from './helpers/async.ts';
import { startCtxKernel } from './helpers/kernel.ts';

async function startAtMonthlyCap(t: TestContext) {
  const kernel = await startCtxKernel({
    serverOptions: { groupCommitMs: 2, idleSweepIntervalMs: 0 },
    actors: [{ id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'api:openai/gpt-5' }],
  });
  const { dir, dbPath, tracesDir, socketPath, db } = kernel;
  const settingsPath = path.join(dir, 'settings.json');
  const settings = { monthlyBudgetCents: 100 };
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  db.raw.prepare(`INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
    VALUES ('charge', 'agent1', 100000000, 100, 0, ?, '{}')`).run(Date.now());
  const client = new BoundaryClient(socketPath);
  await client.connect();
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  t.after(async () => {
    store.close();
    await client.close();
    await kernel.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const post = (targetActorId: string) => client.request({
    op: 'inbox.post', message: { targetActorId, senderId: 'user', kind: 'message', payload: { text: 'hello' } },
  });
  await post('agent1');
  const env = { HOME: dir, LEAF_DATA_DIR: dir };
  return { config: { dbPath, tracesDir, socketPath, settingsPath, env }, settings, store, client, post };
}

it('parks a denied CLI without backoff or drain and wakes on authorization alone', async t => {
  const { config, store, client, post } = await startAtMonthlyCap(t);
  // Legacy desktop save: a cleared root must ignore both old policy fallbacks.
  await client.request({ op: 'actor.patch', actorId: 'agent1', patch: { model: null } });
  fs.writeFileSync(path.join(config.env.HOME, 'policy.json'), JSON.stringify({
    schemaVersion: 1, defaultModel: 'claude-cli/default', roleModels: { root: { model: 'codex-cli/default' } },
  }));
  const save = (codingCliIds: string[]) => fs.writeFileSync(config.settingsPath, JSON.stringify({
    rootRuntime: 'agy-cli', 'desktop.imports': { codingCliIds },
  }));
  save([]);
  const events: Record<string, unknown>[] = [];
  let calls = 0;
  const runner = await startRunnerLoop({
    ...config, runnerId: 'runner-test', autoDispatch: true, pollMs: 20, emitLogs: false,
    onEvent: e => { if (e.event === 'runner.turn') events.push(e); },
    runTurn: opts => runTurnLoop({ ...opts, agyCliExecutor: async req => {
      calls++;
      assert.ok(!req.args.includes('--model'));
      // Deliver an explicit reply to the Owner so the zero-delivery guard does not enqueue a
      // stray system `delivery_hint` into agent1's inbox that would outlive the drained user batch.
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { text: 'ok' } },
      });
      req.onEvent({ type: 'result', sessionId: 'native', result: 'ok' });
      return { exitCode: 0, stdout: '', stderr: '' };
    } }),
  });
  try {
    await waitFor(() => events.length > 0, 4000, 'CLI authorization gate');
    assert.equal(events[0]!.status, 'blocked');
    assert.equal(events[0]!.backoffMs, 0);
    assert.equal(store.actors.get('agent1')?.statusLine, '[turn_failed] cli_not_authorized:agy');
    save(['cli-codex']);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(events.length, 1);
    assert.equal(calls, 0);
    assert.equal(store.inbox.peek('agent1', 10).length, 1);
    save(['cli-antigravity']);
    await waitFor(() => events.some(event => event.status === 'completed'), 4000, 'resume on grant');
    assert.deepEqual(events.map(e => e.status), ['blocked', 'completed']);
    assert.equal(calls, 1);
    assert.equal(store.actors.get('agent1')?.statusLine, null);
    const original = store.db.prepare("SELECT drained_at FROM inbox WHERE target_actor_id='agent1' AND sender_id='user'").get();
    assert.ok(original?.drained_at);

    // Replacing a denied discovery must produce a linked reason for the new
    // input. A stale status line alone would leave it "queued" indefinitely.
    save([]);
    await post('agent1');
    await waitFor(() => events.length >= 3, 4000, 'deny next batch');
    const prior = store.inbox.peek('agent1', 10).find(item => item.senderId === 'user')!.seq;
    await client.request({ op: 'inbox.drain', seqs: [prior] });
    await post('agent1');
    await waitFor(() => events.length >= 4, 2000, 'record denial for replacement batch');
    assert.deepEqual(events.slice(2).map(e => e.status), ['blocked', 'blocked']);
    assert.equal(calls, 1);
  } finally { await runner.stop('test_done'); }
});

it('releases only the subscription chat on a runtime change while the monthly cap still applies', async t => {
  const { config, settings, store, client, post } = await startAtMonthlyCap(t);
  await client.upsertActor({ id: 'paid', kind: 'worker', name: 'Paid', parentId: 'agent1', model: 'api:openai/gpt-5' });
  await post('paid');
  const state: RunnerTurnState = {
    actorCooldownUntil: new Map(), actorBudgetBlocked: new Map(), actorErrorStatusVisible: new Set(), actorFailures: new Map(),
  };
  let wakes = 0;
  const events: Record<string, unknown>[] = [];
  const opts = {
    ...config, store, client, state, runnerId: 'runner-test', now: Date.now(),
    env: { ...config.env, LEAF_MODE: 'server', OPENAI_API_KEY: 'host-only-test-key' },
    emit: (event: Record<string, unknown>) => events.push(event),
    signalWakeup: () => { wakes++; },
  };
  for (const actorId of ['agent1', 'paid']) {
    const summary = await runFixtureTurn({ ...config, actorId, sessionId: actorId, existingStore: store, existingClient: client });
    assert.equal(summary.workspaceBudgetBlocked, true);
    await settleRunnerTurnSummary({
      ...opts, summary, actorId, pollMs: 50, busySkipCooldownMs: 1000,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });
  }
  const candidates = () => store.findCandidateActors(Date.now(), new Set(state.actorCooldownUntil.keys()));
  assert.deepEqual(candidates(), []);
  await client.request({ op: 'actor.patch', actorId: 'agent1', patch: { model: 'gpt-5' } });
  assert.deepEqual(await reconcileWorkspaceBudgetWaits(opts), [], 'switching to another paid target must stay parked');
  fs.writeFileSync(config.settingsPath, JSON.stringify({ ...settings, rootRuntime: 'codex-cli' }));
  await post('agent1');
  assert.deepEqual(
    await reconcileWorkspaceBudgetWaits({ ...opts, env: { ...config.env, LEAF_MODE: 'local', OPENAI_API_KEY: 'local-billed-key' } }),
    [],
    'local API-key codex-cli remains billed and must stay parked under monthly cap',
  );
  assert.deepEqual(await reconcileWorkspaceBudgetWaits(opts), ['agent1']);
  assert.deepEqual(candidates(), ['agent1']);
  assert.deepEqual([...state.actorBudgetBlocked!.keys()], ['paid']);
  assert.equal(state.actorCooldownUntil.get('paid'), nextBudgetResetAt('monthly', opts.now));
  assert.equal(store.actors.get('agent1')?.statusLine, null);
  assert.match(store.actors.get('paid')?.statusLine ?? '', /^\[budget_exceeded\]/);
  assert.deepEqual(state.actorErrorStatusVisible, new Set(['paid']));
  assert.deepEqual(await reconcileWorkspaceBudgetWaits(opts), []);
  assert.equal(wakes, 1);
  assert.deepEqual(events.filter(e => e.event === 'runner.budget_unblocked').map(e => e.unblockedActors), [['agent1']]);

  await client.request({ op: 'actor.patch', actorId: 'paid', patch: { model: 'api:ollama/llama3.2', statusLine: 'custom' } });
  assert.deepEqual(await reconcileWorkspaceBudgetWaits({ ...opts, isLocalProvider: () => false }), [],
    'a metered provider must not repeatedly re-enter the step gate under a local model name');
  assert.deepEqual(await reconcileWorkspaceBudgetWaits(opts), ['paid']);
  assert.equal(store.actors.get('paid')?.statusLine, 'custom');
});

it('drains both pending messages on the same daemon after switching to a free local provider', async t => {
  const { config, store, client, post } = await startAtMonthlyCap(t);
  const turns: unknown[] = [];
  let local = false;
  let calls = 0;
  const runner = await startRunnerLoop({
    runTurn: runFixtureTurn,
    ...config, runnerId: 'runner-test', autoDispatch: true, pollMs: 20, emitLogs: false,
    onEvent: e => { if (e.event === 'runner.turn') turns.push(e.status); },
    provider: {
      kind: 'custom',
      get localFree() { return local; },
      async generate() {
        calls++;
        return { text: 'ok', toolCalls: [], stopReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, costCents: 0, billingMode: 'local_free' } };
      },
    },
  });
  try {
    await waitFor(() => turns.includes('blocked'), 4000, 'initial monthly budget pause');
    assert.equal(calls, 0);
    await client.request({ op: 'actor.patch', actorId: 'agent1', patch: { model: 'llama3.2' } });
    await post('agent1');
    local = true;
    await waitFor(() => turns.includes('completed'), 4000, 'resume on local model');
    assert.deepEqual(turns, ['blocked', 'completed']);
    assert.equal(calls, 1);
    const drained = store.db.prepare(`SELECT COUNT(*) AS n FROM inbox
      WHERE target_actor_id = 'agent1' AND sender_id = 'user' AND drained_at IS NOT NULL`).get();
    assert.equal(drained?.n, 2);
  } finally {
    await runner.stop('test_done');
  }
});

it('holds actor and alerts deterministically on single-actor budget_exceeded without retry spin', async t => {
  const kernel = await startCtxKernel({
    serverOptions: { groupCommitMs: 2, idleSweepIntervalMs: 0 },
    actors: [
      { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'api:openai/gpt-5', budgetCents: 5, spentCents: 10 },
      { id: 'w-budget', kind: 'worker', name: 'BudgetWorker', parentId: 'agent1', status: 'idle', model: 'api:openai/gpt-5', budgetCents: 5, spentCents: 10 },
    ],
  });
  const { dir, dbPath, tracesDir, socketPath } = kernel;
  const client = new BoundaryClient(socketPath);
  await client.connect();
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  t.after(async () => {
    store.close();
    await client.close();
    await kernel.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await client.request({
    op: 'inbox.post',
    message: { targetActorId: 'w-budget', senderId: 'agent1', kind: 'message', payload: { text: 'continue work' } },
  });
  await client.request({
    op: 'inbox.post',
    message: { targetActorId: 'agent1', senderId: 'user', kind: 'message', payload: { text: 'hello master' } },
  });

  const state: RunnerTurnState = {
    actorCooldownUntil: new Map(),
    actorBudgetBlocked: new Map(),
    actorErrorStatusVisible: new Set(),
    actorFailures: new Map(),
  };
  const events: Record<string, unknown>[] = [];
  const env = { HOME: dir, LEAF_DATA_DIR: dir };

  // 1. Worker hits single-actor budget_exceeded -> held immediately, zero consecutiveFailures, parent alerted
  const workerSummary = await runFixtureTurn({
    dbPath, tracesDir, socketPath, actorId: 'w-budget', sessionId: 's-wb-1',
    existingStore: store, existingClient: client, env, reserveCents: 1,
    provider: {
      kind: 'custom',
      async generate() { throw new Error('provider must not be called when actor budget is exceeded'); },
    },
  });
  assert.equal(workerSummary.status, 'blocked');
  assert.equal(workerSummary.reason, 'budget_exceeded');
  assert.equal(workerSummary.workspaceBudgetBlocked, undefined);

  await settleRunnerTurnSummary({
    summary: workerSummary,
    actorId: 'w-budget',
    actorName: 'BudgetWorker',
    actorKind: 'worker',
    parentId: 'agent1',
    client,
    store,
    runnerId: 'runner-i5346',
    pollMs: 50,
    busySkipCooldownMs: 1_000,
    emit: (ev) => events.push(ev),
    signalWakeup: () => {},
    state,
    flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    env,
  });

  assert.equal(store.actors.get('w-budget')?.status, 'held', 'worker must be held on budget_exceeded');
  assert.match(store.actors.get('w-budget')?.statusLine ?? '', /^\[budget_exceeded\]/);
  assert.equal(state.actorFailures.get('w-budget'), undefined, 'must not increment consecutiveFailures');
  assert.equal(events.at(-1)?.status, 'held');
  assert.equal(events.at(-1)?.reason, 'budget_exceeded');
  assert.equal(events.at(-1)?.backoffMs, 0);
  assert.equal(events.at(-1)?.circuitBroken, true);
  assert.equal(store.findCandidateActors(Date.now()).includes('w-budget'), false, 'held worker must not spin in scheduler');
  const parentAlerts = store.inbox.peek('agent1', 20).filter((m) => m.kind === 'alert' && m.payload.event === 'runner.actor.budget_held');
  assert.equal(parentAlerts.length, 1, 'parent must receive budget_held alert for worker');
  assert.equal(parentAlerts[0]!.payload.actorId, 'w-budget');

  // 2. Root hits single-actor budget_exceeded -> held immediately, Owner ('user') receives Chinese alert
  const rootSummary = await runFixtureTurn({
    dbPath, tracesDir, socketPath, actorId: 'agent1', sessionId: 's-rb-1',
    existingStore: store, existingClient: client, env, reserveCents: 1,
    provider: {
      kind: 'custom',
      async generate() { throw new Error('provider must not be called when root budget is exceeded'); },
    },
  });
  assert.equal(rootSummary.status, 'blocked');
  assert.equal(rootSummary.reason, 'budget_exceeded');

  await settleRunnerTurnSummary({
    summary: rootSummary,
    actorId: 'agent1',
    actorName: 'Master',
    actorKind: 'root',
    parentId: null,
    client,
    store,
    runnerId: 'runner-i5346',
    pollMs: 50,
    busySkipCooldownMs: 1_000,
    emit: (ev) => events.push(ev),
    signalWakeup: () => {},
    state,
    flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    env,
  });

  assert.equal(store.actors.get('agent1')?.status, 'held', 'root actor must be held on budget_exceeded');
  assert.match(store.actors.get('agent1')?.statusLine ?? '', /^\[budget_exceeded\]/);
  assert.equal(state.actorFailures.get('agent1'), undefined);
  const userAlerts = store.inbox.peek('user', 20).filter((m) => m.kind === 'alert' && m.payload.event === 'runner.actor.budget_held');
  assert.equal(userAlerts.length, 1, 'user must receive budget_held alert for root actor');
  const userBudgetAlertText = String(userAlerts[0]!.payload.text ?? '');
  assert.match(userBudgetAlertText, /【花费已达预算上限，任务已暂停】/);
  assert.match(userBudgetAlertText, /设置 → 额度与花费/);
  assert.doesNotMatch(userBudgetAlertText, /\bActor\b|\bheld\b|agent1|单 Actor/);
});

it('re-checks live workspace budget after turn acquisition and before CLI failover retry', async t => {
  const kernel = await startCtxKernel({
    serverOptions: { groupCommitMs: 2, idleSweepIntervalMs: 0 },
    actors: [
      { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'delegate:custom' },
      { id: 'w-start', kind: 'worker', name: 'StartWorker', parentId: 'agent1', status: 'idle', model: 'delegate:custom' },
      { id: 'w-failover', kind: 'worker', name: 'FailoverWorker', parentId: 'agent1', status: 'idle', model: 'delegate:custom' },
    ],
  });
  const { dir, dbPath, tracesDir, socketPath, db } = kernel;
  const settingsPath = path.join(dir, 'settings.json');
  const writeBudget = (dailyBudgetCents: number) =>
    fs.writeFileSync(settingsPath, JSON.stringify({ dailyBudgetCents }));
  writeBudget(100);
  // Existing workspace spend: 50c (under initial 100c cap)
  db.raw.prepare(`INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
    VALUES ('pre-spend', 'agent1', 50000000, 50, 0, ?, '{}')`).run(Date.now());

  const client = new BoundaryClient(socketPath);
  await client.connect();
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  t.after(async () => {
    store.close();
    await client.close();
    await kernel.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Part A: A lower cap after lease acquisition must prevent the initial launch.
  await client.request({
    op: 'inbox.post',
    message: { targetActorId: 'w-start', senderId: 'agent1', kind: 'message', payload: { text: 'pending task' } },
  });
  const acqStart = await client.acquireTurn('w-start', 't-start-budget');
  assert.equal(acqStart.ok, true);
  if (!acqStart.ok) throw new Error('acquire start failed');
  writeBudget(25);
  let startSummary;
  try {
    startSummary = await runDelegateTurn({
      store,
      client,
      actor: store.actors.get('w-start')!,
      peekedInbox: store.inbox.peek('w-start', 10),
      tracesDir,
      dbPath,
      settingsPath,
      sessionId: 's-start-budget',
      turnId: 't-start-budget',
      leaseEpoch: acqStart.leaseEpoch,
      reserveCents: 0,
      committedSeq: 0,
      sealedCalls: 0,
      readTraceBodies: {},
      env: { HOME: dir, LEAF_DATA_DIR: dir },
      turnAbort: new AbortController(),
      getInterrupted: () => ({ interrupted: false }),
      delegateExecutor: {
        async delegateRun() {
          assert.fail('the CLI must not launch when the workspace budget is exhausted');
        },
      },
    });
  } finally {
    await client.releaseTurn('w-start', 't-start-budget', acqStart.leaseEpoch);
  }
  assert.equal(startSummary.status, 'blocked');
  assert.equal(startSummary.workspaceBudgetBlocked, true);
  assert.equal(store.inbox.peek('w-start', 10).length, 1, 'inbox message must be preserved when blocked by workspace budget');

  // Part B: Cross-slot auth failover loop (slot-1 401 -> slot-2 blocked by mid-turn budget exhaustion)
  writeBudget(100);
  await client.request({
    op: 'inbox.post',
    message: { targetActorId: 'w-failover', senderId: 'agent1', kind: 'message', payload: { text: 'failover task' } },
  });
  const registry = new RuntimeRegistry({
    profiles: [
      { id: 'slot-1', agentType: 'custom', enabled: true, maxConcurrent: 1, priority: 10 },
      { id: 'slot-2', agentType: 'custom', enabled: true, maxConcurrent: 1, priority: 20 },
    ],
  });
  const acqFo = await client.acquireTurn('w-failover', 't-fo-budget');
  assert.equal(acqFo.ok, true);
  if (!acqFo.ok) throw new Error('acquire fo failed');
  let foCalls = 0;
  let foSummary;
  try {
    foSummary = await runDelegateTurn({
      store,
      client,
      actor: store.actors.get('w-failover')!,
      peekedInbox: store.inbox.peek('w-failover', 10),
      tracesDir,
      dbPath,
      settingsPath,
      sessionId: 's-fo-budget',
      turnId: 't-fo-budget',
      leaseEpoch: acqFo.leaseEpoch,
      reserveCents: 0,
      committedSeq: 0,
      sealedCalls: 0,
      readTraceBodies: {},
      runtimeRegistry: registry,
      env: { HOME: dir, LEAF_DATA_DIR: dir },
      turnAbort: new AbortController(),
      getInterrupted: () => ({ interrupted: false }),
      delegateExecutor: {
        async delegateRun() {
          foCalls += 1;
          // Exhaust workspace budget before failover to slot-2
          writeBudget(25);
          return {
            exitCode: 1,
            text: '',
            stderr: 'HTTP 401 Unauthorized: token expired',
            endedByCtxPost: false,
          };
        },
      },
    });
  } finally {
    await client.releaseTurn('w-failover', 't-fo-budget', acqFo.leaseEpoch);
  }
  assert.equal(foCalls, 1, 'slot-2 must NOT be dispatched after slot-1 401 once live workspace budget is exhausted');
  assert.equal(foSummary.status, 'blocked');
  assert.equal(foSummary.workspaceBudgetBlocked, true);
  assert.equal(store.inbox.peek('w-failover', 10).length, 1, 'inbox message must be preserved when failover is budget-blocked');
});
