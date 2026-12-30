import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startNodeDaemon, type RunningNodeDaemon } from '../../cli/src/node-daemon.ts';
import { makeFakeDriver } from '../../cli/test/helpers/stubs.ts';
import { KernelClient, KernelServer, NodeRegistry, openKernelDb } from '../../kernel/src/index.ts';
import {
  BlobIntegrityError,
  DELIVERABLE_CHUNK_BYTES,
  DELIVERABLE_MAX_CHUNKS,
  DELIVERABLE_MAX_FILE_BYTES,
  LeafNodeClient,
  LeaseStateMachine,
  RuntimeDriverRegistry,
  assertProtocolHygiene,
  computeSha256,
  createGatewayNodeWssBridge,
  LocalCasBlobStore,
  validateActionScopeText,
  validateFrame,
  type BridgeTurnAssignInput,
  type DispatchTurnResult,
  type RegisteredNodeState,
  type RuntimeCapability,
} from '../../node/src/index.ts';
import {
  PolicyStore,
  type GatewayDiagnosticsSnapshot,
  type LeafRuntimePolicy,
  type NodeDispatchPolicy,
} from '../../platform/src/index.ts';
import {
  GatewayNodeTurnDispatcher,
  buildActorTurnAssignInput,
  buildRemainingConcurrencyMap,
  queryRunnableActorsFromDb,
  resolveActorRoutingPlan,
  resolveCandidateAgentTypes,
  selectNodePlacement,
  type NodeTurnDispatchBridge,
  type NodeTurnResultRecord,
  type PersistedDispatchedTurnMeta,
  type RunnableActorCandidate,
  type RunnableQueryStmtCache,
  type SchedulerStateSnapshot,
} from '../../node/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import {
  applyDeliverables,
  extractInputManifestBlobRefs,
  extractOutputBlobRefs,
  packageWorkspaceAsync,
  prepareDeliverablesApply,
  rollbackHostUndo,
  type DeliverablesBinding,
  type WorkspaceStore,
} from '../../node/src/index.ts';
import { resolveHostDeliverablesDir as resolveRemoteDeliverablesDir } from '../../store/src/index.ts';
import { GatewayServer } from '../src/server.ts';
import { sleep, waitFor } from './helpers/async.ts';
import { createMockBridge, makeNode } from './helpers/bridge.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function makeDegradedTestNode(
  nodeId: string,
  health: 'healthy' | 'degraded',
  availableConcurrency: number,
  extra: Partial<RegisteredNodeState> = {},
): RegisteredNodeState {
  return makeNode(
    nodeId,
    [{ agentType: 'codex', maxConcurrency: Math.max(availableConcurrency, 1), availableConcurrency, health }],
    { placement: 'server', transportMode: 'local-fs', ...extra },
  );
}

function makeWorktreeLease(overrides: {
  leaseId: string;
  nodeId: string;
  actorId: string;
  turnId: string;
  worktreePath: string;
  branch?: string | null;
  leaseEpoch?: number;
  ttlMs?: number;
}) {
  const now = Date.now();
  return {
    leaseId: overrides.leaseId,
    nodeId: overrides.nodeId,
    actorId: overrides.actorId,
    turnId: overrides.turnId,
    worktreePath: overrides.worktreePath,
    branch: overrides.branch ?? null,
    leaseEpoch: overrides.leaseEpoch ?? 1,
    status: 'active',
    acquiredAt: now,
    heartbeatAt: now,
    expiresAt: now + (overrides.ttlMs ?? 5_000),
    releasedAt: null,
  };
}

describe('GatewayNodeTurnDispatcher core routing, policy, concurrency & circuit breakers', () => {
  it('performs ZERO listRunnable/scheduler.metrics RPCs and ZERO dispatches in off/shadow modes and hot-reloads policy.json via mtime cache', async (t) => {
    const tmpDir = makeTmpDir('leaf-ntd-policy-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const policyFilePath = path.join(tmpDir, 'policy.json');
    let nowMs = 10_000;
    const { bridge, dispatches } = createMockBridge([
      makeNode('node-1', [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }]),
    ]);
    let metricsCalls = 0;
    let listCalls = 0;
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, policyFilePath, policyStatCacheMs: 250, now: () => nowMs,
      getSchedulerState: () => { metricsCalls += 1; return { draining: false }; },
      listRunnable: () => { listCalls += 1; return [{ actorId: 'worker-1', kind: 'worker' }]; },
      env: {},
    });

    assert.equal(dispatcher.resolvePolicy().mode, 'off');
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(metricsCalls, 0);
    assert.equal(listCalls, 0);
    assert.equal(dispatches.length, 0);

    const store = new PolicyStore({ policyFilePath, env: {} });
    store.update({ runtimePolicy: { nodeDispatch: { mode: 'shadow', fallbackDelayMs: 5000 } } }, { actorId: 'root' });
    nowMs += 300;
    assert.equal(dispatcher.resolvePolicy().mode, 'shadow');
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(metricsCalls, 0);
    assert.equal(listCalls, 0);

    store.update({ runtimePolicy: { nodeDispatch: { mode: 'active' } } }, { actorId: 'root' });
    nowMs += 100;
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(listCalls, 0);

    nowMs += 200;
    assert.equal(dispatcher.resolvePolicy().mode, 'active');
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(metricsCalls, 1);
    assert.equal(listCalls, 1);
    assert.equal(dispatches[0]!.frame.actorId, 'worker-1');
  });

  it('dispatches ONLY canaryActorKinds in canary mode and all actor kinds in active mode', async () => {
    let policy: NodeDispatchPolicy = { mode: 'canary', canaryActorKinds: ['worker'] };
    const { bridge, dispatches, leases } = createMockBridge(
      [makeNode('node-1', [{ agentType: 'default', maxConcurrency: 8, availableConcurrency: 8, health: 'healthy' }])],
      { useLeaseMachine: false },
    );
    const runnable: RunnableActorCandidate[] = [
      { actorId: 'root', kind: 'root' },
      { actorId: 'worker-1', kind: 'worker' },
      { actorId: 'cmd-1', kind: 'command' },
    ];
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => policy, getSchedulerState: () => ({ draining: false }),
      listRunnable: () => runnable, env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    assert.deepEqual(dispatches.map((d) => d.frame.actorId), ['worker-1']);
    leases.get(dispatches[0]!.frame.turnId)!.state = 'completed';
    policy = { mode: 'canary', canaryActorKinds: ['worker', 'command'] };
    assert.equal(await dispatcher.tickOnce(), 2);
    assert.deepEqual(dispatches.slice(1).map((d) => d.frame.actorId), ['worker-1', 'cmd-1']);
    policy = { mode: 'active' };
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.deepEqual(dispatches.slice(3).map((d) => d.frame.actorId), ['root']);
  });

  it('enforces single-tick, pre-heartbeat, and crossing-heartbeat concurrency limits without over-assigning', async () => {
    let nowMs = 5_000;
    const { bridge, nodes, dispatches } = createMockBridge(
      [makeNode('node-cap2', [{ agentType: 'agy-cli', maxConcurrency: 4, availableConcurrency: 2, health: 'healthy' }], { lastSeenAt: 4_900 })],
      { now: () => nowMs },
    );
    const runnable: RunnableActorCandidate[] = Array.from({ length: 5 }, (_, i) => ({
      actorId: `worker-${i + 1}`, kind: 'worker', model: 'agy-cli/gemini-2.5-pro',
    }));
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }), listRunnable: () => runnable, now: () => nowMs, env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 2);
    assert.deepEqual(dispatches.map((d) => d.frame.actorId), ['worker-1', 'worker-2']);

    nowMs += 5;
    nodes.get('node-cap2')!.lastSeenAt = nowMs;
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(dispatches.length, 2);

    nowMs = 5_010;
    dispatcher.onTurnAck(dispatches[0]!.frame.turnId, true);
    dispatcher.onTurnAck(dispatches[1]!.frame.turnId, true);
    nowMs = 5_035;
    nodes.get('node-cap2')!.lastSeenAt = nowMs;
    nodes.get('node-cap2')!.runtimes[0]!.availableConcurrency = 1;
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.deepEqual(dispatches.map((d) => d.frame.actorId), ['worker-1', 'worker-2', 'worker-3']);
  });

  it('preserves sticky node affinity when eligible and shifts cleanly when sticky node is full or draining', async () => {
    let nowMs = 10_000;
    const { bridge, nodes, dispatches, leases } = createMockBridge(
      [
        makeNode('node-a', [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }], { lastSeenAt: 9_000 }),
        makeNode('node-b', [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 2, health: 'healthy' }], { lastSeenAt: 9_000 }),
      ],
      { useLeaseMachine: false },
    );
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'worker-sticky', kind: 'worker' }], now: () => nowMs, env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches[0]!.nodeId, 'node-a');

    leases.get(dispatches[0]!.frame.turnId)!.state = 'completed';
    nowMs += 100;
    nodes.get('node-a')!.runtimes[0]!.availableConcurrency = 1;
    nodes.get('node-a')!.lastSeenAt = nowMs;
    nodes.get('node-b')!.runtimes[0]!.availableConcurrency = 4;
    nodes.get('node-b')!.lastSeenAt = nowMs;
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches[1]!.nodeId, 'node-a');

    leases.get(dispatches[1]!.frame.turnId)!.state = 'completed';
    nowMs += 100;
    nodes.get('node-a')!.status = 'draining';
    nodes.get('node-a')!.lastSeenAt = nowMs;
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches[2]!.nodeId, 'node-b');

    leases.get(dispatches[2]!.frame.turnId)!.state = 'completed';
    nowMs += 100;
    nodes.get('node-b')!.runtimes[0]!.availableConcurrency = 0;
    nodes.get('node-b')!.lastSeenAt = nowMs;
    nodes.get('node-a')!.status = 'online';
    nodes.get('node-a')!.runtimes[0]!.availableConcurrency = 2;
    nodes.get('node-a')!.lastSeenAt = nowMs;
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches[3]!.nodeId, 'node-a');
  });

  it('routes RuntimeRegistry agy+codex pools without default, honors policy.modelMap, and never treats HTTP vendors as explicit CLI types', async () => {
    const policyDoc: LeafRuntimePolicy = {
      schemaVersion: 1,
      modelMap: { 'agy-cli/gemini-4-neon': 'agy-cli/gemini-4-carbon-high' },
      runtimePolicy: { nodeDispatch: { mode: 'active' } },
    };
    const { bridge, dispatches } = createMockBridge([
      makeNode('desktop-mac', [{ agentType: 'agy', maxConcurrency: 8, availableConcurrency: 8, health: 'healthy' }], { placement: 'desktop', transportMode: 'remote-cas' }),
      makeNode('prod-node-1', [
        { agentType: 'agy', maxConcurrency: 4, availableConcurrency: 2, health: 'healthy' },
        { agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
      ]),
    ]);

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getPolicyDocument: () => policyDoc, getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [
        { actorId: 'w-mapped', kind: 'worker', model: 'agy-cli/gemini-4-neon' },
        { actorId: 'w-vendor', kind: 'worker', model: 'google/gemini-4-neon' },
        { actorId: 'w-bare-wait', kind: 'worker', model: 'gemini-4-neon' },
        { actorId: 'w-codex', kind: 'worker', model: 'codex-cli/gpt-5' },
      ],
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 3);
    const byActor = new Map(dispatches.map((d) => [d.frame.actorId, d]));
    assert.equal(byActor.get('w-mapped')?.nodeId, 'prod-node-1');
    assert.equal(byActor.get('w-mapped')?.frame.agentType, 'agy');
    assert.equal(byActor.get('w-mapped')?.frame.model, 'agy-cli/gemini-4-carbon-high');
    assert.equal(byActor.get('w-vendor')?.frame.agentType, 'agy');
    assert.equal(byActor.has('w-bare-wait'), false);
    assert.equal(byActor.get('w-codex')?.frame.agentType, 'codex');

    for (const nonCli of ['google/gemini-4-neon', 'openai/gpt-5', 'anthropic/claude-opus-4-6', 'api:google/gemini-4-neon', 'mock/leaf-agent', 'custom/foo', null]) {
      const r = resolveCandidateAgentTypes(nonCli);
      assert.equal(r.explicit, false);
      assert.deepEqual(r.candidates, ['default', 'agy', 'agy-cli']);
    }
    assert.equal(resolveCandidateAgentTypes('claude-code/sonnet-4').explicit, true);
  });

  it('skips draining/circuit-open/quarantined/haltedEngine actors and applies exponential actor + NACK backoff without hot-spin storm', async () => {
    let nowMs = 30_000;
    let sched: SchedulerStateSnapshot = { draining: true };
    const { bridge, nodes, dispatches, leaseMachine } = createMockBridge(
      [makeNode('node-1', [
        { agentType: 'agy', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
        { agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
      ], { lastSeenAt: 29_000 })],
      { useLeaseMachine: true, now: () => nowMs },
    );
    let runnable: RunnableActorCandidate[] = [
      { actorId: 'w-q', kind: 'worker', model: 'agy-cli/gemini-4-neon', oldestInboxSeq: 10 },
      { actorId: 'w-agy', kind: 'worker', model: 'agy-cli/gemini-4-neon', oldestInboxSeq: 11 },
      { actorId: 'w-codex', kind: 'worker', model: 'codex-cli/gpt-5', oldestInboxSeq: 12 },
    ];
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => sched, listRunnable: () => runnable,
      baseBackoffMs: 250, maxBackoffMs: 2_000, nackCooldownMs: 1_000, now: () => nowMs, env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 0);
    sched = { draining: false, providerCircuitOpen: true };
    assert.equal(await dispatcher.tickOnce(), 0);

    sched = { draining: false, providerCircuitOpen: false, quarantinedActors: 1, quarantinedActorIds: ['w-q'], haltedEngines: ['pool:agy'] };
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches[0]!.frame.actorId, 'w-codex');

    leaseMachine.completeTurn(dispatches[0]!.frame.turnId, 'node-1', 1, 'error', nowMs);
    dispatcher.onTurnComplete(dispatches[0]!.frame.turnId, 'error');
    for (let i = 0; i < 5; i += 1) { nowMs += 40; assert.equal(await dispatcher.tickOnce(), 0); }
    assert.equal(dispatches.length, 1);

    nowMs += 100;
    assert.equal(await dispatcher.tickOnce(), 1);
    leaseMachine.completeTurn(dispatches[1]!.frame.turnId, 'node-1', 1, 'ok', nowMs);
    dispatcher.onTurnComplete(dispatches[1]!.frame.turnId, 'ok');
    assert.equal(await dispatcher.tickOnce(), 0);
    nowMs += 400;
    assert.equal(await dispatcher.tickOnce(), 0);
    runnable = [{ actorId: 'w-codex', kind: 'worker', model: 'codex-cli/gpt-5', oldestInboxSeq: 13 }];
    assert.equal(await dispatcher.tickOnce(), 1);

    const nackTurnId = dispatches[2]!.frame.turnId;
    dispatcher.onTurnAck(nackTurnId, false, 'no_capacity');
    leaseMachine.cancelTurn(nackTurnId, 'node_nack:no_capacity', 1, nowMs, 'node-1');
    for (let i = 0; i < 4; i += 1) { nowMs += 100; assert.equal(await dispatcher.tickOnce(), 0); }
    nowMs += 50;
    nodes.get('node-1')!.lastSeenAt = nowMs;
    dispatcher.onNodeHeartbeat(nodes.get('node-1')!);
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches.length, 4);
  });

  it('holds actor guard during grace_disconnected and waiting_node until lease is explicitly cancelled or completed', async () => {
    let nowMs = 40_000;
    const { bridge, nodes, dispatches, leaseMachine } = createMockBridge(
      [
        makeNode('node-a', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], { lastSeenAt: 39_000 }),
        makeNode('node-b', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], { lastSeenAt: 39_000 }),
      ],
      { useLeaseMachine: true, now: () => nowMs },
    );
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'worker-split', kind: 'worker', oldestInboxSeq: 1 }],
      now: () => nowMs, env: {},
    });
    dispatcher.start();
    try {
      await sleep(20);
      assert.equal(dispatches.length, 1);
      const { turnId } = dispatches[0]!.frame;
      const { nodeId } = dispatches[0]!;

      nodes.get(nodeId)!.connected = false;
      leaseMachine.onNodeDisconnected(nodeId, nowMs);
      dispatcher.onNodeDisconnected(nodeId);
      assert.equal(leaseMachine.getLease(turnId)?.state, 'grace_disconnected');
      nowMs += 5_000;
      assert.equal(await dispatcher.tickOnce(), 0);

      leaseMachine.onNodeProlongedOffline(nodeId, nowMs);
      assert.equal(leaseMachine.getLease(turnId)?.state, 'waiting_node');
      assert.equal(await dispatcher.tickOnce(), 0);

      leaseMachine.cancelTurn(turnId, 'operator_failover', 1, nowMs, nodeId);
      nowMs += 500;
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.notEqual(dispatches[1]!.nodeId, nodeId);
    } finally {
      await dispatcher.stop();
    }
  });

  it('wakes on real inbox/actor sync actions, awaits async stop() cleanly, and preserves SHA-256 blobRefs with strict hygiene', async () => {
    const { bridge, dispatches } = createMockBridge([
      makeNode('node-1', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }]),
    ]);
    let releaseList!: () => void;
    let listStarted!: () => void;
    const listStartedP = new Promise<void>((r) => { listStarted = r; });
    const listGate = new Promise<void>((r) => { releaseList = r; });
    let calls = 0;

    let syncDv = 0;
    let syncSeq = 0;
    const syncActions: Array<{ seq: number; entity_type?: string; payload?: unknown }> = [];
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      store: {
        db: undefined as unknown as import('node:sqlite').DatabaseSync,
        getDataVersion: () => syncDv,
        getLatestSyncSeq: () => syncSeq,
        getSync: (since = 0, limit = 100) => ({
          seq: syncSeq,
          actions: syncActions.filter((a) => a.seq > since).slice(0, limit),
          hasMore: false,
        }),
      },
      listRunnable: async () => {
        calls += 1;
        if (calls === 1) return [];
        if (calls === 2) { listStarted(); await listGate; }
        return [{ actorId: 'w-stop', kind: 'worker' }];
      },
      tickMs: 60_000, syncPollMs: 60_000, env: {},
    });

    dispatcher.start();
    await sleep(20);
    assert.equal(calls, 1);

    syncSeq += 1; syncDv += 1;
    syncActions.push({ seq: syncSeq, entity_type: 'inbox', payload: { target_actor_id: 'user' } });
    dispatcher['runtime'].polling.pollSyncActions();
    await sleep(15);
    assert.equal(calls, 1);

    syncSeq += 1; syncDv += 1;
    syncActions.push({ seq: syncSeq, entity_type: 'inbox', payload: { target_actor_id: 'w-stop' } });
    dispatcher['runtime'].polling.pollSyncActions();
    await listStartedP;
    assert.equal(calls, 2);

    const stopPromise = dispatcher.stop();
    releaseList();
    await stopPromise;
    assert.equal(dispatches.length, 0);

    const validSha = 'a'.repeat(64);
    const poisoned = {
      actorId: 'worker-proxy_port-quota_limit', kind: 'worker', model: 'agy-cli/gemini-2.5-pro',
      workDir: 'relative/unsafe/path', blobRefs: [validSha, 'not-a-sha'],
      accountId: 'acct-1', proxyUrl: 'http://127.0.0.1:9999', hostId: 'h1', quota: 9, rateLimit: 5,
    } as unknown as RunnableActorCandidate;
    const assign = buildActorTurnAssignInput(poisoned, 'agy', 'gw-turn-h1');
    assertProtocolHygiene(assign, 'turn.assign');
    assert.equal('accountId' in assign, false);
    assert.equal('proxyUrl' in assign, false);
    assert.equal(assign.worktreePath, undefined);
    assert.deepEqual(assign.blobRefs, [validSha]);
    assert.equal(validateActionScopeText(assign.actionScope).ok, true);
    assert.equal(validateFrame({ type: 'turn.assign', leaseEpoch: 1, ts: Date.now(), ...assign }).type, 'turn.assign');
  });

  it('places an older desktop root on the same CLI as the runner despite the previous policy', () => {
    const routing = resolveActorRoutingPlan({ actorId: 'agent1', kind: 'root', model: null }, {
      settings: { onboardingCompleted: true, rootRuntime: 'agy-cli' },
      policy: { schemaVersion: 1, defaultModel: 'claude-cli/default' }, env: {},
    });
    assert.equal(routing.executionPlan.rawCli, 'agy');
    assert.equal(routing.effectiveModel, 'agy-cli/default');
    assert.equal(routing.providerKey, 'pool:agy');
    assert.ok(!routing.familySet.has('claude'));
  });

  it('checks CLI authorization before scheduling and again before sending turn.assign', async () => {
    const { bridge, dispatches } = createMockBridge([
      makeNode('node-cli', [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }]),
    ]);
    let allowedReads = 0;
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSettings: () => ({ 'desktop.imports': { codingCliIds: allowedReads-- > 0 ? ['cli-codex'] : [] } }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'w', kind: 'worker', model: 'delegate:codex/gpt-5' }],
      env: {},
    });
    try {
      assert.equal(await dispatcher.tickOnce(), 0);
      assert.match(dispatcher.getMetrics().lastError!, /cli_not_authorized.*cli-codex/);
      allowedReads = 1;
      assert.equal(await dispatcher.tickOnce(), 0);
      assert.equal(dispatches.length, 0);
      allowedReads = 2;
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches[0]?.frame.actorId, 'w');
    } finally {
      await dispatcher.stop();
    }
  });

  it('requires CLI authorization for remote pins outside the API and local driver IDs', async () => {
    for (const agentType of ['api', 'ollama', 'lmstudio', 'lm_studio', 'rt-ollama', 'vllm', 'codex']) {
      const { bridge, dispatches } = createMockBridge([
        makeNode('remote', [{ agentType, maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          { transportMode: 'remote-cas' }),
      ]);
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSettings: () => ({ 'desktop.imports': { codingCliIds: [] } }),
        getSchedulerState: () => ({ draining: false }),
        listRunnable: () => [{
          actorId: 'w', kind: 'worker', model: agentType + '/chat', inputManifestSha256: 'a'.repeat(64),
        }],
        env: {},
      });
      try {
        const exempt = ['api', 'ollama', 'lmstudio'].includes(agentType);
        assert.equal(await dispatcher.tickOnce(), exempt ? 1 : 0, agentType);
        assert.equal(dispatches.length, exempt ? 1 : 0, agentType);
        if (!exempt) assert.match(dispatcher.getMetrics().lastError!, /cli_not_authorized/, agentType);
      } finally {
        await dispatcher.stop();
      }
    }
  });

  it('records the denied remote CLI on release when authorization changes after acquire', async () => {
    const { bridge, dispatches } = createMockBridge([
      makeNode('mac', [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        { transportMode: 'remote-cas', capabilities: ['desktop'] }),
    ]);
    let allowed = true;
    const releases: unknown[] = [];
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSettings: () => ({ 'desktop.imports': { codingCliIds: allowed ? ['cli-codex'] : [] } }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'w', kind: 'worker', model: 'codex-cli/private', inputManifestSha256: 'a'.repeat(64) }],
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }) => {
        if (req.op === 'turn.acquire') {
          allowed = false;
          return { ok: true, leaseEpoch: 1 } as T;
        }
        if (req.op === 'turn.release') releases.push([req.outcome, req.failureReason]);
        return { ok: true, released: true } as T;
      },
      env: {},
    });
    try {
      assert.equal(await dispatcher.tickOnce(), 0);
      assert.equal(allowed, false, JSON.stringify(dispatcher.getMetrics()));
      assert.equal(dispatches.length, 0);
    } finally {
      await dispatcher.stop();
    }
    assert.deepEqual(releases, [['released', 'cli_not_authorized:codex']]);
  });

  it('fences acquisitions and retries the exact release after losing the last node and the first reply', async () => {
    const { bridge, nodes } = createMockBridge([
      makeNode('mac', [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        { transportMode: 'remote-cas', capabilities: ['desktop'] }),
    ]);
    const releases: Record<string, unknown>[] = [];
    const secondReply = Promise.withResolvers<void>();
    let acquireOptions: unknown;
    let acquiredTurnId: unknown;
    let allowed = true;
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, tickMs: 20, baseBackoffMs: 10,
      getNodeDispatchPolicy: () => ({ mode: allowed ? 'active' : 'off' }),
      getSettings: () => ({ 'desktop.imports': { codingCliIds: allowed ? ['cli-codex'] : [] } }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'w', kind: 'worker', model: 'codex-cli/private', inputManifestSha256: 'a'.repeat(64) }],
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }, options?: unknown) => {
        if (req.op === 'turn.acquire') {
          acquireOptions = options;
          acquiredTurnId = req.turnId;
          allowed = false;
          nodes.clear();
          return { ok: true, leaseEpoch: 17 } as T;
        }
        if (req.op === 'turn.release') {
          releases.push({ ...req });
          if (releases.length === 1) throw new Error('reply lost');
          await secondReply.promise;
          return { released: false, reason: 'not_active' } as T;
        }
        return {} as T;
      },
      env: {},
    });
    try {
      await dispatcher.tickOnce();
      assert.deepEqual(acquireOptions, { timeoutMs: 15_000 });
      dispatcher.start();
      await waitFor(() => releases.length >= 2);
      await dispatcher.tickOnce();
      await dispatcher.tickOnce();
      secondReply.resolve();
      await waitFor(() => {
        const d = dispatcher['runtime'];
        return d.timer === null && d.syncTimer === null;
      });
      assert.equal(releases.length, 2);
      assert.deepEqual(releases[1], releases[0]);
      assert.deepEqual(releases[0], {
        op: 'turn.release', actorId: 'w', turnId: acquiredTurnId, leaseEpoch: 17,
        outcome: 'released', failureReason: 'cli_not_authorized:codex',
      });
    } finally {
      secondReply.resolve();
      await dispatcher.stop();
    }
  });

  it('crossing heartbeat pre-NACK never bypasses cooldown, settings override routes bare actors, and pollSyncActions paginates hasMore bursts', async () => {
    let nowMs = 50_000;
    const { bridge, nodes, dispatches } = createMockBridge(
      [makeNode('node-nack', [{ agentType: 'agy', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], { lastSeenAt: 49_900 })],
      { now: () => nowMs },
    );
    const nackDispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'w-nack', kind: 'worker', model: 'agy-cli/gemini-4-neon' }],
      nackCooldownMs: 1_000, now: () => nowMs, env: {},
    });
    assert.equal(await nackDispatcher.tickOnce(), 1);
    nowMs = 50_010;
    nodes.get('node-nack')!.lastSeenAt = nowMs;
    nowMs = 50_015;
    nackDispatcher.onTurnAck(dispatches[0]!.frame.turnId, false, 'no_capacity');
    nowMs = 50_100;
    assert.equal(await nackDispatcher.tickOnce(), 0);
    nowMs = 50_105;
    nodes.get('node-nack')!.lastSeenAt = nowMs;
    nackDispatcher.onNodeHeartbeat(nodes.get('node-nack')!);
    assert.equal(await nackDispatcher.tickOnce(), 1);

    const { bridge: sBridge, dispatches: sDispatches } = createMockBridge([
      makeNode('node-multi', [
        { agentType: 'agy', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
        { agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
      ]),
    ]);
    const settingsDispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: sBridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSettings: () => ({ rootRuntime: 'codex-cli', actorRuntimes: { 'w-ov': 'codex-cli' } }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [
        { actorId: 'root', kind: 'root', model: 'gemini-4-neon' },
        { actorId: 'w-ov', kind: 'worker', model: 'gemini-4-neon' },
        { actorId: 'w-def', kind: 'worker', model: 'gemini-4-neon' },
      ],
      env: {},
    });
    assert.equal(await settingsDispatcher.tickOnce(), 3);
    const sByActor = new Map(sDispatches.map((d) => [d.frame.actorId, d.frame.agentType]));
    assert.equal(sByActor.get('root'), 'codex');
    assert.equal(sByActor.get('w-ov'), 'codex');
    assert.equal(sByActor.get('w-def'), 'agy');

    const { bridge: pBridge, dispatches: pDispatches } = createMockBridge([
      makeNode('node-p', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }]),
    ]);
    let dv = 1;
    let page2Ready = false;
    let syncPagesRead = 0;
    const fakeStore = {
      db: {} as never,
      getDataVersion: () => dv,
      // Keep latest sync seq monotonic with getSync() so epoch-reset detection
      // (latestSeq < syncCursor) does not misclassify a stale 0 watermark as DB truncation.
      getLatestSyncSeq: () => (page2Ready ? 101 : 0),
      getSync: (since = 0) => {
        if (!page2Ready) return { seq: 0, hasMore: false, actions: [] };
        syncPagesRead += 1;
        if (since === 0) return { seq: 100, hasMore: true, actions: Array.from({ length: 100 }, (_, i) => ({ seq: i + 1, entity_type: 'issue', op: 'update' })) };
        if (since < 101) return { seq: 101, hasMore: false, actions: [{ seq: 101, entity_type: 'inbox', op: 'post', payload: { target_actor_id: 'w-page2' } }] };
        return { seq: 101, hasMore: false, actions: [] };
      },
    };
    const pageDispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: pBridge, store: fakeStore, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => (page2Ready ? [{ actorId: 'w-page2', kind: 'worker' }] : []),
      tickMs: 60_000, syncPollMs: 20, env: {},
    });
    pageDispatcher.start();
    try {
      await sleep(30);
      page2Ready = true;
      dv = 2;
      await sleep(80);
      assert.ok(syncPagesRead >= 2);
      assert.equal(pDispatches.length, 1);
      assert.equal(pDispatches[0]!.frame.actorId, 'w-page2');
    } finally {
      await pageDispatcher.stop();
    }
  });

  it('skips ONLY actors whose provider is in openProviderCircuits while dispatching healthy providers remotely', async () => {
    const nowMs = 50_000;
    const { bridge, dispatches } = createMockBridge(
      [makeNode('node-multi', [
        { agentType: 'agy', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
        { agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
        { agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
      ], { lastSeenAt: nowMs })],
      { now: () => nowMs },
    );

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false, providerCircuitOpen: true, openProviderCircuits: ['pool:agy'], haltedEngines: [], quarantinedActorIds: [] }),
      listRunnable: () => [
        { actorId: 'w-agy-open', kind: 'worker', model: 'agy-cli/gemini-4-neon', oldestInboxSeq: 1 },
        { actorId: 'w-codex-ok', kind: 'worker', model: 'codex-cli/gpt-5', oldestInboxSeq: 2 },
        { actorId: 'w-claude-ok', kind: 'worker', model: 'claude-cli/claude-opus-4-6', oldestInboxSeq: 3 },
      ],
      now: () => nowMs, env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 2);
    assert.deepEqual(dispatches.map((d) => d.frame.actorId).sort(), ['w-claude-ok', 'w-codex-ok']);
  });

  it('aligns cli:<family>, policyStore snapshot with getNodeDispatchPolicy (and GatewayServer), LEAF_MODEL_PROVIDER routing, and isolates host HOME policy', async (t) => {
    const tmpDir = makeTmpDir('leaf-ntd-2abc-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const policyFilePath = path.join(tmpDir, 'policy.json');
    const policyStore = new PolicyStore({ policyFilePath, env: {} });
    policyStore.update({ defaultModel: 'agy-cli/gemini-4-neon', modelMap: { 'alias-codex': 'codex-cli/gpt-5' } }, { actorId: 'root' });

    const nowMs = 60_000;
    const { bridge, dispatches } = createMockBridge(
      [makeNode('node-multi', [
        { agentType: 'agy', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
        { agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
      ], { lastSeenAt: nowMs })],
      { now: () => nowMs },
    );
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, policyStore, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false, providerCircuitOpen: true, openProviderCircuits: ['cli:agy'], haltedEngines: [], quarantinedActorIds: [] }),
      listRunnable: () => [
        { actorId: 'w-default-agy', kind: 'worker', model: null, oldestInboxSeq: 1 },
        { actorId: 'w-mapped-codex', kind: 'worker', model: 'alias-codex', oldestInboxSeq: 2 },
      ],
      now: () => nowMs, env: {},
    });
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches[0]!.frame.actorId, 'w-mapped-codex');
    assert.equal(dispatches[0]!.frame.agentType, 'codex');
    assert.equal(dispatches[0]!.frame.model, 'codex-cli/gpt-5');

    const dbPath = path.join(tmpDir, 'state.db');
    const liveNow = Date.now();
    const kdb = openKernelDb(dbPath);
    kdb.raw.prepare(`INSERT INTO actors (id, kind, name, model, status, updated_at) VALUES ('w-gw-alias', 'worker', 'Alias', 'alias-codex', 'idle', ?)`).run(liveNow);
    kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at) VALUES ('w-gw-alias', 'root', 'task', 'hi', 'now', ?, ?)`).run(liveNow - 1000, liveNow - 1000);
    kdb.close();

    const { bridge: gwBridge, dispatches: gwDispatches } = createMockBridge(
      [makeNode('node-gw', [
        { agentType: 'agy', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
        { agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
      ], { lastSeenAt: liveNow })],
      { now: () => liveNow },
    );
    const gw = new GatewayServer({
      host: '127.0.0.1', port: 0, stateDbPath: dbPath, socketPath: path.join(tmpDir, 'missing-kernel.sock'),
      settingsPath: path.join(tmpDir, 'settings.json'), policyFilePath, autoDiscoverPlugins: false,
      nodeBridge: { ...gwBridge, attachToHttpServer: () => () => {}, close: async () => {} } as never,
      getNodeDispatchPolicy: () => ({ mode: 'active' }), env: {},
    });
    try {
      (gw.nodeTurnDispatcher['runtime'] as unknown as { customGetSchedulerState: () => SchedulerStateSnapshot }).customGetSchedulerState = () => ({
        draining: false, openProviderCircuits: [], haltedEngines: [], quarantinedActorIds: [],
      });
      assert.equal(await gw.nodeTurnDispatcher.tickOnce(), 1);
      assert.equal(gwDispatches[0]!.frame.actorId, 'w-gw-alias');
      assert.equal(gwDispatches[0]!.frame.agentType, 'codex');
      assert.equal(gwDispatches[0]!.frame.model, 'codex-cli/gpt-5');
    } finally {
      await gw.close();
    }

    assert.equal(resolveActorRoutingPlan({ actorId: 'w-or', kind: 'worker', model: 'claude-opus-4-6' }, { env: { LEAF_MODEL_PROVIDER: 'openrouter' } }).providerKey, 'api:openrouter');
    assert.equal(resolveActorRoutingPlan({ actorId: 'w-mock', kind: 'worker', model: 'claude-opus-4-6' }, { env: { LEAF_MODEL_PROVIDER: 'mock' } }).providerKey, 'mock');

    const { bridge: orBridge, dispatches: orDispatches } = createMockBridge(
      [makeNode('node-api', [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }], { lastSeenAt: nowMs })],
      { now: () => nowMs },
    );
    let openCircuits: string[] = ['api:openrouter'];
    const orDispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: orBridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false, providerCircuitOpen: openCircuits.length > 0, openProviderCircuits: openCircuits, haltedEngines: [], quarantinedActorIds: [] }),
      listRunnable: () => [{ actorId: 'w-or-actor', kind: 'worker', model: 'claude-opus-4-6', oldestInboxSeq: 1 }],
      now: () => nowMs, env: { LEAF_MODEL_PROVIDER: 'openrouter' },
    });
    assert.equal(await orDispatcher.tickOnce(), 0);
    openCircuits = ['api:anthropic'];
    assert.equal(await orDispatcher.tickOnce(), 1);
    assert.equal(orDispatches[0]!.frame.actorId, 'w-or-actor');

    const fakeHome = path.join(tmpDir, 'fake-home');
    const hostPolicyPath = path.join(fakeHome, '.leaf', 'policy.json');
    fs.mkdirSync(path.dirname(hostPolicyPath), { recursive: true });
    new PolicyStore({ policyFilePath: hostPolicyPath, env: { HOME: fakeHome } }).update(
      { defaultModel: 'codex-cli/gpt-5', modelMap: { 'alias-host': 'codex-cli/gpt-5' } },
      { actorId: 'root' },
    );
    const { bridge: isoBridge, dispatches: isoDispatches } = createMockBridge(
      [makeNode('node-iso', [
        { agentType: 'agy', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
        { agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
      ], { lastSeenAt: nowMs })],
      { now: () => nowMs },
    );

    const isoWithHomeEnv = new GatewayNodeTurnDispatcher({
      nodeBridge: isoBridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'w-iso-home', kind: 'worker', model: 'alias-host', oldestInboxSeq: 1 }],
      now: () => nowMs, env: { HOME: fakeHome },
    });
    assert.equal(await isoWithHomeEnv.tickOnce(), 1);
    assert.equal(isoDispatches[0]!.frame.agentType, 'agy');
    assert.equal(isoDispatches[0]!.frame.model, 'alias-host');

    const savedEnv = {
      HOME: process.env.HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      LEAF_POLICY_FILE: process.env.LEAF_POLICY_FILE,
      LEAF_DATA_DIR: process.env.LEAF_DATA_DIR,
      LEAF_STATE_DB: process.env.LEAF_STATE_DB,
    };
    process.env.HOME = fakeHome;
    delete process.env.XDG_DATA_HOME;
    delete process.env.LEAF_POLICY_FILE;
    delete process.env.LEAF_DATA_DIR;
    delete process.env.LEAF_STATE_DB;
    try {
      const isoDefaultEnv = new GatewayNodeTurnDispatcher({
        nodeBridge: isoBridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
        listRunnable: () => [{ actorId: 'w-iso-default-env', kind: 'worker', model: 'alias-host', oldestInboxSeq: 2 }],
        now: () => nowMs,
      });
      assert.equal(await isoDefaultEnv.tickOnce(), 1);
      assert.equal(isoDispatches[1]!.frame.agentType, 'agy');
      assert.equal(isoDispatches[1]!.frame.model, 'alias-host');
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v !== undefined) process.env[k] = v;
        else delete process.env[k];
      }
    }
  });
});

describe('Dispatcher local fast-path short-circuit & /api/diagnostics telemetry', () => {
  it('skips scheduler.metrics RPC completely on empty runnable polls and when all connected nodes are draining/offline', async () => {
    const { bridge, nodes, dispatches } = createMockBridge([
      makeNode('node-1', [{ agentType: 'agy', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }]),
    ]);
    let metricsCalls = 0;
    let listCalls = 0;
    let runnable: RunnableActorCandidate[] = [];

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => { metricsCalls += 1; return { draining: false }; },
      listRunnable: () => { listCalls += 1; return runnable; },
      env: {},
    });

    for (let i = 0; i < 10; i += 1) assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(listCalls, 10);
    assert.equal(metricsCalls, 0);

    runnable = [{ actorId: 'w-1', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 1 }];
    nodes.get('node-1')!.status = 'draining';
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(metricsCalls, 0);

    nodes.get('node-1')!.status = 'online';
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(metricsCalls, 1);
    assert.equal(dispatches[0]!.frame.actorId, 'w-1');
  });

  it('skips scheduler.metrics RPC when all runnable candidates are filtered locally', async () => {
    let nowMs = 20_000;
    const { bridge, nodes, dispatches, leaseMachine } = createMockBridge(
      [makeNode('node-1', [{ agentType: 'agy', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }], { lastSeenAt: 19_000 })],
      { now: () => nowMs },
    );
    let metricsCalls = 0;
    let mode: 'canary' | 'active' = 'canary';
    let runnable: RunnableActorCandidate[] = [{ actorId: 'agent1', kind: 'root', model: 'agy/gemini-4-neon', oldestInboxSeq: 1 }];

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode, canaryActorKinds: ['worker'] }),
      getSchedulerState: () => { metricsCalls += 1; return { draining: false }; },
      listRunnable: () => runnable, baseBackoffMs: 250, maxBackoffMs: 2_000, now: () => nowMs, env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(metricsCalls, 0);

    mode = 'active';
    runnable = [{ actorId: 'w-1', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 2 }];
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(metricsCalls, 1);

    runnable = [
      { actorId: 'w-1', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 2 },
      { actorId: 'w-2', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 3 },
    ];
    for (let i = 0; i < 4; i += 1) { nowMs += 20; assert.equal(await dispatcher.tickOnce(), 0); }
    assert.equal(metricsCalls, 1);

    leaseMachine.completeTurn(dispatches[0]!.frame.turnId, 'node-1', 1, 'error', nowMs);
    dispatcher.onTurnComplete(dispatches[0]!.frame.turnId, 'error');
    runnable = [{ actorId: 'w-1', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 2 }];
    for (let i = 0; i < 4; i += 1) { nowMs += 50; assert.equal(await dispatcher.tickOnce(), 0); }
    assert.equal(metricsCalls, 1);

    nowMs += 100;
    nodes.get('node-1')!.lastSeenAt = nowMs;
    nodes.get('node-1')!.runtimes[0]!.availableConcurrency = 1;
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(metricsCalls, 2);
  });

  it('preserves backpressure/draining/quarantine/capacity semantics and eliminates idle RPCs on real SQLite store', async (t) => {
    const tmpDir = makeTmpDir('leaf-fastpath-db-');
    const kdb = openKernelDb(path.join(tmpDir, 'state.db'));
    t.after(() => {
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const nowMs = 50_000;
    const { bridge, dispatches } = createMockBridge(
      [makeNode('node-db', [{ agentType: 'agy', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }], { lastSeenAt: 49_000 })],
      { now: () => nowMs },
    );
    let metricsCalls = 0;
    let sched: SchedulerStateSnapshot = { draining: false };

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, store: { db: kdb.raw }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'scheduler.metrics') { metricsCalls += 1; return sched as unknown as T; }
        return { ok: true } as unknown as T;
      },
      now: () => nowMs, env: {},
    });

    for (let i = 0; i < 5; i += 1) assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(metricsCalls, 0);

    kdb.inTransaction(() => {
      for (const id of ['w-q', 'w-ok']) {
        kdb.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES (?, 'worker', ?, NULL, NULL, 'idle', 'delegate:agy', ?, -1, 0, ?)`).run(id, id, tmpDir, nowMs);
        kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at) VALUES (?, 'root', 'delegate', '{"goal":"work"}', 'now', ?, ?)`).run(id, nowMs, nowMs);
      }
    });

    sched = { draining: true };
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(metricsCalls, 1);

    sched = { draining: false, quarantinedActorIds: ['w-q'] };
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(metricsCalls, 2);
    assert.deepEqual(dispatches.map((d) => d.frame.actorId), ['w-ok']);

    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(metricsCalls, 2);
  });

  it('exposes mapped GatewayNodeTurnDispatcher metrics on GET /api/diagnostics and redacts secrets in lastError', async (t) => {
    const dir = makeTmpDir('leaf-nd-diag-');
    const dbPath = path.join(dir, 'state.db');
    openKernelDb(dbPath).close();
    const gw = new GatewayServer({
      host: '127.0.0.1', port: 0, stateDbPath: dbPath, socketPath: path.join(dir, 'missing-kernel.sock'),
      settingsPath: path.join(dir, 'settings.json'), autoDiscoverPlugins: false,
      getNodeDispatchPolicy: () => ({ mode: 'canary', canaryActorKinds: ['worker'], fallbackDelayMs: 5000 }),
    });
    const addr = await gw.start();
    t.after(async () => {
      await gw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const body = (await (await fetch(`${addr.url}/api/diagnostics`, { headers: { Accept: 'application/json' } })).json()) as GatewayDiagnosticsSnapshot;
    assert.ok(body.nodeDispatch);
    assert.equal(body.nodeDispatch.mode, 'canary');
    assert.equal(body.nodeDispatch.running, true);
    assert.equal(body.nodeDispatch.dispatchedCount, 0);
    assert.equal(body.nodeDispatch.lastError, null);

    const origGetMetrics = gw.nodeTurnDispatcher.getMetrics.bind(gw.nodeTurnDispatcher);
    gw.nodeTurnDispatcher.getMetrics = () => ({
      ...origGetMetrics(),
      mode: 'active', running: true, dispatchedCount: 12, skippedCount: 3, failedDispatchCount: 2,
      inFlightGuardedActors: 4, stickyActors: 5, backedOffActors: 1, nackCooledRuntimes: 2,
      lastDispatchedAt: 1_800_000_000_123,
      lastError: 'dispatch failed Authorization: Bearer sk-live-secret-token-987654321',
    });

    const body2 = (await (await fetch(`${addr.url}/api/diagnostics`, { headers: { Accept: 'application/json' } })).json()) as GatewayDiagnosticsSnapshot;
    assert.deepEqual(body2.nodeDispatch, {
      mode: 'active', running: true, dispatchedCount: 12, skippedCount: 3, failedDispatchCount: 2,
      inFlightCount: 4, stickyBindings: 5, backedOffActors: 1, nackCooldownNodes: 2,
      lastDispatchedAt: 1_800_000_000_123, lastError: body2.nodeDispatch?.lastError,
    });
    assert.ok(body2.nodeDispatch?.lastError);
    assert.doesNotMatch(body2.nodeDispatch.lastError, /sk-live-secret-token-987654321/);
  });
});

describe('Degraded node routing failover, manifest recovery & remote-cas deliverables', () => {
  it('selectNodePlacement prefers healthy nodes over degraded nodes (including sticky failover) and falls back when all are degraded', () => {
    const candidate: RunnableActorCandidate = { actorId: 'worker-1', kind: 'worker', model: 'delegate:codex' };
    const routing = resolveActorRoutingPlan(candidate, { env: {} });
    const now = 10_000;

    const nodes = [makeDegradedTestNode('node-a', 'degraded', 4), makeDegradedTestNode('node-b', 'healthy', 1)];
    const remaining = buildRemainingConcurrencyMap(nodes, [], 20, 50);
    assert.equal(selectNodePlacement(candidate, routing, nodes, remaining, new Map(), new Map(), now)?.node.nodeId, 'node-b');
    assert.equal(selectNodePlacement(candidate, routing, nodes, remaining, new Map([['worker-1', 'node-a']]), new Map(), now)?.node.nodeId, 'node-b');

    const allDegraded = [makeDegradedTestNode('node-a', 'degraded', 1), makeDegradedTestNode('node-b', 'degraded', 4)];
    assert.equal(selectNodePlacement(candidate, routing, allDegraded, buildRemainingConcurrencyMap(allDegraded, [], 20, 50), new Map([['worker-1', 'node-a']]), new Map(), now)?.node.nodeId, 'node-a');

    const remoteCandidate: RunnableActorCandidate = { actorId: 'worker-remote', kind: 'worker', model: 'delegate:codex', preferRemoteCas: true };
    const mixedNodes = [
      makeDegradedTestNode('mac-remote', 'degraded', 1, { transportMode: 'remote-cas', placement: 'desktop' }),
      makeDegradedTestNode('linux-local', 'healthy', 4, { transportMode: 'local-fs', placement: 'server' }),
    ];
    assert.equal(selectNodePlacement(remoteCandidate, resolveActorRoutingPlan(remoteCandidate, { env: {} }), mixedNodes, buildRemainingConcurrencyMap(mixedNodes, [], 20, 50), new Map([['worker-remote', 'mac-remote']]), new Map(), now)?.node.nodeId, 'mac-remote');
  });

  it('end-to-end: retries transiently failed degraded manifest heartbeats, fails over sticky turns, and clears degraded manifest on clearDegraded()', async (t) => {
    const tmpDir = makeTmpDir('leaf-degrade-e2e-');
    const db = openKernelDb(path.join(tmpDir, 'state.db'));
    const registry = new NodeRegistry(db, { disableReapTimer: true });

    let failNextHeartbeatForNodeA = false;
    const kernelRequest = async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
      switch (req.op) {
        case 'node.register': return registry.registerNode(req as Parameters<NodeRegistry['registerNode']>[0]) as T;
        case 'node.heartbeat':
          if (failNextHeartbeatForNodeA && req.nodeId === 'node-a') { failNextHeartbeatForNodeA = false; throw new Error('simulated_transient_kernel_uds_failure'); }
          return registry.heartbeatNode(req as Parameters<NodeRegistry['heartbeatNode']>[0]) as T;
        case 'node.disconnect': return registry.disconnectNode(String(req.nodeId), req as Parameters<NodeRegistry['disconnectNode']>[1]) as T;
        case 'worktree_lease.reconcile_node': return registry.reconcileNodeWorktreeLeases(String(req.nodeId), req as Parameters<NodeRegistry['reconcileNodeWorktreeLeases']>[1]) as T;
        default: return { ok: true } as T;
      }
    };

    let dispatcher: GatewayNodeTurnDispatcher | null = null;
    const bridge = createGatewayNodeWssBridge({
      kernelRequest, nodeTokens: { 'node-a': 'tok-a', 'node-b': 'tok-b' }, heartbeatIntervalMs: 80, onError: () => {},
      onNodeRegistered: (node) => dispatcher?.onNodeRegistered(node),
      onNodeHeartbeat: (node) => dispatcher?.onNodeHeartbeat(node),
      onNodeDisconnected: (nodeId) => dispatcher?.onNodeDisconnected(nodeId),
      onTurnAck: (frame) => dispatcher?.onTurnAck(frame.turnId, frame.accepted, frame.reason),
      onTurnComplete: (frame, nodeId) => dispatcher?.onTurnComplete(frame.turnId, frame.outcome, { nodeId, leaseEpoch: frame.leaseEpoch, outputSha256: frame.outputSha256, error: frame.error }),
    });

    const httpServer = http.createServer((_req, res) => { res.writeHead(426); res.end(); });
    const detach = bridge.attachToHttpServer(httpServer);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === 'object');
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;

    const executedBy: string[] = [];
    const nodeA = new LeafNodeClient({
      nodeId: 'node-a', url: wsUrl, authToken: 'tok-a', os: 'linux', arch: 'x64', heartbeatIntervalMs: 80,
      runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
      onTurn: async () => { executedBy.push('node-a'); return { outcome: 'ok' }; },
    });
    const nodeB = new LeafNodeClient({
      nodeId: 'node-b', url: wsUrl, authToken: 'tok-b', os: 'linux', arch: 'x64', heartbeatIntervalMs: 80,
      runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => { executedBy.push('node-b'); return { outcome: 'ok' }; },
    });

    let runnable: RunnableActorCandidate[] = [];
    dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      listRunnable: () => runnable, tickMs: 60_000, claimGraceMs: 0, env: {},
    });

    t.after(async () => {
      await dispatcher!.stop();
      await Promise.all([nodeA.close(), nodeB.close()]);
      detach();
      await bridge.close();
      await new Promise<void>((r) => httpServer.close(() => r()));
      registry.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    dispatcher.start();
    await Promise.all([nodeA.connect(5_000), nodeB.connect(5_000)]);
    await bridge.whenIdle();

    runnable = [{ actorId: 'worker-sticky', kind: 'worker', model: 'delegate:codex', oldestInboxSeq: 1 }];
    await waitFor(async () => { if (executedBy.length >= 1) return true; await dispatcher!.tickOnce(); return executedBy.length >= 1; }, 3_000, 15);
    assert.equal(executedBy[0], 'node-a');
    runnable = [];
    await waitFor(() => dispatcher!.getMetrics().inFlightGuardedActors === 0, 3_000, 15);

    failNextHeartbeatForNodeA = true;
    assert.equal(await nodeA.markDegraded('auth_401', ['cli-auth:codex'], { immediate: true, timeoutMs: 2_000 }), false);
    await waitFor(() => {
      const gwNode = bridge.getNode('node-a');
      const kernelNode = registry.getNode('node-a');
      return gwNode?.runtimes[0]?.health === 'degraded' && gwNode?.capabilityManifest?.degraded === true && kernelNode?.runtimes[0]?.health === 'degraded' && kernelNode?.capabilityManifest?.degraded === true;
    }, 3_000, 15);

    runnable = [{ actorId: 'worker-sticky', kind: 'worker', model: 'delegate:codex', oldestInboxSeq: 2 }];
    await waitFor(async () => { if (executedBy.length >= 2) return true; await dispatcher!.tickOnce(); return executedBy.length >= 2; }, 3_000, 15);
    assert.equal(executedBy[1], 'node-b');
    runnable = [];
    await waitFor(() => dispatcher!.getMetrics().inFlightGuardedActors === 0, 3_000, 15);

    nodeA.clearDegraded();
    await waitFor(() => {
      const gwNode = bridge.getNode('node-a');
      const kernelNode = registry.getNode('node-a');
      return gwNode?.runtimes[0]?.health === 'healthy' && gwNode?.capabilityManifest?.degraded === undefined && kernelNode?.runtimes[0]?.health === 'healthy' && kernelNode?.capabilityManifest?.degraded === undefined && (kernelNode?.manifestRev ?? 0) >= 2;
    }, 3_000, 15);

    runnable = [{ actorId: 'worker-fresh', kind: 'worker', model: 'delegate:codex', oldestInboxSeq: 3 }];
    await waitFor(async () => { if (executedBy.length >= 3) return true; await dispatcher!.tickOnce(); return executedBy.length >= 3; }, 3_000, 15);
    assert.equal(executedBy[2], 'node-a');
  });

  it('resolveRemoteDeliverablesDir resolves worker -> coordinator workDir/deliverables/<issueId> and rejects invalid/symlink/release targets', (t) => {
    const dir = makeTmpDir('leaf-r54-resolve-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const coordDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'master-work-')));
    const releaseDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'release-ro-')));
    const db = openKernelDb(path.join(dir, 'state.db'));
    t.after(() => db.close());

    const now = Date.now();
    const ins = db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, issue_id, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?, ?, ?)`);
    ins.run('root-1', 'root', 'Master', null, null, coordDir, null, now);
    ins.run('proj-ro', 'worker', 'ReleaseProj', 'root-1', null, releaseDir, null, now);
    ins.run('w-ok', 'worker', 'audit-worker', 'proj-ro', 'proj-ro', null, 'I3519', now);
    ins.run('w-no-issue', 'worker', 'no-issue-worker', 'root-1', null, null, null, now);
    ins.run('w-bad-issue', 'worker', 'bad-issue-worker', 'root-1', null, null, '../I9999', now);

    assert.deepEqual(resolveRemoteDeliverablesDir(db.raw, 'w-ok', { LEAF_CURRENT_DIR: releaseDir }), { issueId: 'I3519', hostDir: path.join(coordDir, 'deliverables', 'I3519') });
    assert.equal(resolveRemoteDeliverablesDir(db.raw, 'root-1', {}), null);
    assert.equal(resolveRemoteDeliverablesDir(db.raw, 'w-no-issue', {}), null);
    assert.equal(resolveRemoteDeliverablesDir(db.raw, 'w-bad-issue', {}), null);

    const outside = fs.mkdtempSync(path.join(dir, 'outside-'));
    fs.symlinkSync(outside, path.join(coordDir, 'deliverables'));
    assert.equal(resolveRemoteDeliverablesDir(db.raw, 'w-ok', { LEAF_CURRENT_DIR: releaseDir }), null);
  });

  it('authorizes only explicit hydrated deletions and supports safe rollback, replay and cleanup', async t => {
    const dir = fs.realpathSync(makeTmpDir('leaf-delete-cas-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const issueId = 'I3519';
    const hostDir = path.join(dir, 'deliverables', issueId);
    const folder = path.join(hostDir, 'archive');
    fs.mkdirSync(folder, { recursive: true });
    const host = path.join(folder, 'draft.md');
    fs.writeFileSync(host, 'old');
    const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
    const store = { cas, excluded: [] };
    const baseSha256 = cas.putSync('old').sha256;
    const entry = { path: 'archive/draft.md', baseSha256 };
    const manifest = cas.putSync(JSON.stringify({
      deliverables: { issueId, truncated: true, files: [{ path: entry.path, sha256: baseSha256 }] },
    })).sha256;
    const binding = { issueId, hostDir, manifest };
    const receipt = (deletedDeliverables: unknown, deliverables?: unknown) => {
      const turn = { turnId: 't1', actorId: 'w1', nodeId: 'n1' };
      const outputSha256 = cas.putSync(JSON.stringify({
        ...turn, schemaVersion: 1, inputBlobRefs: [manifest], deletedDeliverables, deliverables,
      })).sha256;
      return { ...turn, outputSha256, outcome: 'ok' as const, completedAt: 1 };
    };
    const prepare = (entries: unknown = [entry], writes?: unknown) =>
      prepareDeliverablesApply(store, binding, receipt(entries, writes));
    await applyDeliverables(store, binding, receipt(undefined, [])); // legacy output
    assert.equal(fs.readFileSync(host, 'utf8'), 'old');
    await assert.rejects(prepare([{ ...entry, path: '../other.md' }]), /remote_cas_invalid_path/);
    await assert.rejects(prepare([{ ...entry, path: 'unlisted.md' }]), /remote_cas_invalid_deliverables/);
    await assert.rejects(prepare([{ ...entry, baseSha256: computeSha256('other') }]), /remote_cas_invalid_deliverables/);
    await assert.rejects(prepare([{ path: entry.path }]), /remote_cas_invalid_deliverables/);
    await assert.rejects(prepare([entry, entry]), /remote_cas_invalid_deliverables/);
    await assert.rejects(prepare([entry], [{ ...entry, sha256: baseSha256, sizeBytes: 3 }]), /remote_cas_invalid_deliverables/);
    const staged = await prepare();
    fs.writeFileSync(host, 'new');
    await assert.rejects(staged.commit(), /remote_cas_workspace_conflict/);
    await assert.rejects(prepare(), /remote_cas_workspace_conflict/);
    assert.equal(fs.readFileSync(host, 'utf8'), 'new');
    fs.renameSync(folder, path.join(dir, 'outside'));
    fs.symlinkSync(path.join(dir, 'outside'), folder, 'junction');
    await assert.rejects(prepare(), /remote_cas_unsafe_path/);
    fs.unlinkSync(folder);
    fs.renameSync(path.join(dir, 'outside'), folder);
    fs.writeFileSync(host, 'old');

    const applied = await (await prepare()).commit();
    assert.equal(fs.existsSync(host), false);
    assert.equal((await prepare()).writesHost, false);
    const undo = JSON.parse(JSON.stringify(applied.undo));
    await rollbackHostUndo(undo, binding, () => {});
    await rollbackHostUndo(undo, binding, () => {});
    assert.equal(fs.readFileSync(host, 'utf8'), 'old');
    await applyDeliverables(store, binding, receipt([entry]));
    await applyDeliverables(store, binding, receipt([entry]));
    assert.deepEqual(fs.readdirSync(hostDir), []);
  });

  it('ignores destructive deletions when the output reports omitted deliverables', async t => {
    const dir = fs.realpathSync(makeTmpDir('leaf-deliv-omitted-delete-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const issueId = 'I3519';
    const hostDir = path.join(dir, 'deliverables', issueId);
    fs.mkdirSync(hostDir, { recursive: true });
    const draftPath = path.join(hostDir, 'draft.md');
    fs.writeFileSync(draftPath, 'draft');
    const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
    const store = { cas, excluded: [] };
    const baseSha256 = cas.putSync('draft').sha256;
    const extraBytes = Buffer.from('safe independent report');
    const extraSha256 = cas.putSync(extraBytes).sha256;
    const manifest = cas.putSync(JSON.stringify({
      deliverables: { issueId, truncated: true, files: [{ path: 'draft.md', sha256: baseSha256 }] },
    })).sha256;
    const turn = { turnId: 't-i5360', actorId: 'w-i5360', nodeId: 'n-i5360' };
    const outputSha256 = cas.putSync(JSON.stringify({
      ...turn,
      schemaVersion: 1,
      inputBlobRefs: [manifest],
      deliverables: [{ path: 'extra.md', sha256: extraSha256, sizeBytes: extraBytes.length }],
      deletedDeliverables: [{ path: 'draft.md', baseSha256 }],
      omittedDeliverables: [{ path: 'final.md', sizeBytes: 5 }],
    })).sha256;

    await applyDeliverables(store, { issueId, hostDir, manifest }, {
      ...turn,
      outputSha256,
      outcome: 'ok',
      completedAt: Date.now(),
    });
    assert.equal(fs.readFileSync(draftPath, 'utf8'), 'draft');
    assert.equal(fs.readFileSync(path.join(hostDir, 'extra.md'), 'utf8'), extraBytes.toString());
  });

  it('fences replacements against the dispatched issue snapshot and rechecks at publication', async t => {
    const dir = fs.realpathSync(makeTmpDir('leaf-report-cas-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const issueId = 'I3519';
    const hostDir = path.join(dir, 'deliverables', issueId);
    fs.mkdirSync(hostDir, { recursive: true });
    const host = path.join(hostDir, 'audit.md');
    fs.writeFileSync(host, 'old');
    fs.writeFileSync(path.join(hostDir, '.env'), 'excluded');
    fs.symlinkSync(dir, path.join(hostDir, 'outside'), 'junction');
    const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
    const store = { cas, excluded: [] };
    const snapshot = await packageWorkspaceAsync(store, hostDir, undefined, 'deliverables');
    const baseSha256 = computeSha256('old');
    assert.ok(snapshot);
    assert.deepEqual(snapshot.files, [{ path: 'audit.md', sha256: baseSha256 }]);
    const manifest = cas.putSync(JSON.stringify({ deliverables: { issueId, files: snapshot.files } })).sha256;
    assert.deepEqual(extractInputManifestBlobRefs(cas, manifest), [baseSha256]);
    const binding = { issueId, hostDir, manifest };
    const report = { path: 'audit.md', sha256: cas.putSync('new').sha256, sizeBytes: 3 };
    const prepare = (entry: typeof report & { baseSha256?: string }) => {
      const turn = { turnId: 't1', actorId: 'w1', nodeId: 'n1' };
      const outputSha256 = cas.putSync(JSON.stringify({
        ...turn, schemaVersion: 1, inputBlobRefs: [manifest], deliverables: [entry],
      })).sha256;
      return prepareDeliverablesApply(store, binding, { ...turn, outputSha256, outcome: 'ok', completedAt: 1 });
    };

    await assert.rejects(prepare(report), /remote_cas_invalid_deliverables/); // old node
    await assert.rejects(prepare({ ...report, baseSha256: report.sha256 }), /remote_cas_invalid_deliverables/);
    const update = { ...report, baseSha256 };
    const staged = await prepare(update);
    assert.equal(staged.writesHost, true);
    fs.writeFileSync(host, 'new');
    const replay = await prepare(update);
    assert.equal(replay.writesHost, false);
    fs.writeFileSync(host, 'local');
    await assert.rejects(staged.commit(), /remote_cas_workspace_conflict/);
    await assert.rejects(replay.commit(), /remote_cas_workspace_conflict/);
    assert.equal(fs.readFileSync(host, 'utf8'), 'local');
    fs.unlinkSync(host);
    await assert.rejects(prepare(update), /remote_cas_workspace_conflict/);
    assert.equal(fs.existsSync(host), false);

    const added = { ...report, path: 'new.md' };
    const create = await prepare(added);
    fs.writeFileSync(path.join(hostDir, added.path), 'created on host');
    await assert.rejects(create.commit(), /remote_cas_workspace_conflict/);
    await assert.rejects(prepare(added), /remote_cas_workspace_conflict/);
    assert.equal(fs.readFileSync(path.join(hostDir, added.path), 'utf8'), 'created on host');
  });

  it('applyDeliverables writes nested files atomically, supports idempotent retries, and rejects traversal/symlinks/mismatches before writing', async (t) => {
    const dir = makeTmpDir('leaf-r54-apply-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const coordDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'coord-')));
    const hostDir = path.join(coordDir, 'deliverables', 'I3519');
    const store: WorkspaceStore = { cas: new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') }), excluded: [] };
    const manifest = store.cas.putSync(Buffer.from(JSON.stringify({ prompt: 'review', deliverables: { issueId: 'I3519' } }))).sha256;
    const binding: DeliverablesBinding = { issueId: 'I3519', hostDir, manifest };

    const makeReceipt = (m: string, deliverables: unknown): NodeTurnResultRecord => {
      const outputSha256 = store.cas.putSync(Buffer.from(JSON.stringify({ schemaVersion: 1, turnId: 'turn-deliv-1', actorId: 'worker-1', nodeId: 'mac-node-1', inputBlobRefs: [m], artifacts: [], ...(deliverables !== undefined ? { deliverables } : {}) }), 'utf8')).sha256;
      return { turnId: 'turn-deliv-1', actorId: 'worker-1', nodeId: 'mac-node-1', outcome: 'ok', outputSha256, completedAt: Date.now() };
    };

    const reportBytes = Buffer.from('# Findings\n\n- Zero regressions.\n', 'utf8');
    const chartBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42, 99]);
    const reportSha = store.cas.putSync(reportBytes).sha256;
    const chartSha = store.cas.putSync(chartBytes).sha256;

    assert.deepEqual(await applyDeliverables(store, binding, makeReceipt(manifest, undefined)), []);
    assert.deepEqual(await applyDeliverables(store, binding, makeReceipt(manifest, [])), []);
    assert.equal(fs.existsSync(hostDir), false);

    await assert.rejects(applyDeliverables(store, binding, makeReceipt(manifest, [{ path: 'ok.md', sha256: reportSha, sizeBytes: reportBytes.length }, { path: '../I9999/escape.md', sha256: reportSha, sizeBytes: reportBytes.length }])), /remote_cas_invalid_path/);
    assert.equal(fs.existsSync(hostDir), false);
    await assert.rejects(applyDeliverables(store, binding, makeReceipt(manifest, [{ path: '.env', sha256: reportSha, sizeBytes: reportBytes.length }])), /remote_cas_invalid_path/);
    await assert.rejects(applyDeliverables(store, binding, makeReceipt(manifest, [{ path: 'dup', sha256: reportSha, sizeBytes: reportBytes.length }, { path: 'dup/child.md', sha256: reportSha, sizeBytes: reportBytes.length }])), /remote_cas_invalid_deliverables/);
    await assert.rejects(applyDeliverables(store, binding, makeReceipt(manifest, [{ path: 'report.md', sha256: reportSha, sizeBytes: reportBytes.length + 1 }])), /remote_cas_invalid_size/);
    await assert.rejects(applyDeliverables(store, binding, makeReceipt(computeSha256(Buffer.from('other')), [{ path: 'report.md', sha256: reportSha, sizeBytes: reportBytes.length }])), /remote_cas_invalid_output/);
    assert.equal(fs.existsSync(hostDir), false);

    const receipt = makeReceipt(manifest, [{ path: 'report.md', sha256: reportSha, sizeBytes: reportBytes.length }, { path: 'assets/chart.png', sha256: chartSha, sizeBytes: chartBytes.length }]);
    assert.deepEqual(await applyDeliverables(store, binding, receipt), ['report.md', 'assets/chart.png']);
    assert.deepEqual(fs.readFileSync(path.join(hostDir, 'report.md')), reportBytes);
    assert.deepEqual(fs.readFileSync(path.join(hostDir, 'assets', 'chart.png')), chartBytes);
    assert.deepEqual(await applyDeliverables(store, binding, receipt), ['report.md', 'assets/chart.png']);

    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'keep');
    fs.symlinkSync(outside, path.join(hostDir, 'sym.md'));
    await assert.rejects(applyDeliverables(store, binding, makeReceipt(manifest, [{ path: 'sym.md', sha256: reportSha, sizeBytes: reportBytes.length }])), /remote_cas_unsafe_path/);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
  });

  it('prepareDeliverablesApply streams 36+ MiB chunked deliverables atomically, supports idempotent retry/rollback, and rejects corrupt/mismatched chunks', async (t) => {
    const dir = makeTmpDir('leaf-i4888-chunked-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const coordDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'coord-')));
    const hostDir = path.join(coordDir, 'deliverables', 'I4888');
    const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
    const store: WorkspaceStore = { cas, excluded: [] };
    const manifest = cas.putSync(Buffer.from(JSON.stringify({ prompt: 'build', deliverables: { issueId: 'I4888', files: [] } }))).sha256;
    const binding: DeliverablesBinding = { issueId: 'I4888', hostDir, manifest };

    // Build 36.5 MiB deterministic payload across 5 x 8 MiB chunks.
    const totalBytes = 36 * 1024 * 1024 + 512 * 1024;
    const chunks: string[] = [];
    const fullHash = createHash('sha256');
    let remaining = totalBytes;
    let idx = 0;
    while (remaining > 0) {
      const len = Math.min(DELIVERABLE_CHUNK_BYTES, remaining);
      const buf = Buffer.alloc(len, (idx + 3) * 19);
      buf.writeUInt32BE(idx, 0);
      buf.writeUInt32BE(len, 4);
      fullHash.update(buf);
      chunks.push(cas.putSync(buf).sha256);
      remaining -= len;
      idx += 1;
    }
    const fullSha = fullHash.digest('hex');
    const reportBytes = Buffer.from('# Release verified\n', 'utf8');
    const reportSha = cas.putSync(reportBytes).sha256;

    const makeReceipt = (deliverables: unknown): NodeTurnResultRecord => {
      const outputSha256 = cas.putSync(Buffer.from(JSON.stringify({
        schemaVersion: 1, turnId: 'turn-i4888-1', actorId: 'worker-1', nodeId: 'mac-node-1',
        inputBlobRefs: [manifest], artifacts: [], deliverables,
      }), 'utf8')).sha256;
      return { turnId: 'turn-i4888-1', actorId: 'worker-1', nodeId: 'mac-node-1', outcome: 'ok', outputSha256, completedAt: Date.now() };
    };

    const validEntry = { path: 'builds/installer.dmg', sha256: fullSha, sizeBytes: totalBytes, chunks };
    const smallEntry = { path: 'report.md', sha256: reportSha, sizeBytes: reportBytes.length };
    const receipt = makeReceipt([validEntry, smallEntry]);

    // extractOutputBlobRefs must pin all chunk blobs + small report blob (not non-existent fullSha).
    const pinnedRefs = new Set(extractOutputBlobRefs(cas, receipt.outputSha256!));
    assert.equal(pinnedRefs.has(reportSha), true);
    assert.equal(pinnedRefs.has(fullSha), false);
    for (const chunkSha of chunks) assert.equal(pinnedRefs.has(chunkSha), true);

    // Rejections BEFORE touching host disk:
    // 1. Reordered / tampered chunks -> full-file SHA-256 mismatch
    await assert.rejects(
      prepareDeliverablesApply(store, binding, makeReceipt([{ ...validEntry, chunks: [...chunks].reverse() }])),
      /remote_cas_invalid_deliverables:hash_mismatch/,
    );
    // 2. Declared size mismatch
    await assert.rejects(
      prepareDeliverablesApply(store, binding, makeReceipt([{ ...validEntry, sizeBytes: totalBytes + 1 }])),
      /remote_cas_invalid_size/,
    );
    // 3. Missing chunk blob
    await assert.rejects(
      prepareDeliverablesApply(store, binding, makeReceipt([{ ...validEntry, chunks: [...chunks.slice(0, -1), 'a'.repeat(64)] }])),
      /remote_cas_missing_blob/,
    );
    // 4. Empty chunks / invalid hex / exceeding DELIVERABLE_MAX_CHUNKS / >256 MiB file / unchunked >32 MiB
    await assert.rejects(
      prepareDeliverablesApply(store, binding, makeReceipt([{ ...validEntry, chunks: [] }])),
      /remote_cas_invalid_deliverables/,
    );
    await assert.rejects(
      prepareDeliverablesApply(store, binding, makeReceipt([{ ...validEntry, chunks: ['not-a-sha'] }])),
      /remote_cas_invalid_deliverables/,
    );
    await assert.rejects(
      prepareDeliverablesApply(store, binding, makeReceipt([{ ...validEntry, chunks: Array(DELIVERABLE_MAX_CHUNKS + 1).fill(chunks[0]) }])),
      /remote_cas_invalid_deliverables/,
    );
    await assert.rejects(
      prepareDeliverablesApply(store, binding, makeReceipt([{ ...validEntry, sizeBytes: DELIVERABLE_MAX_FILE_BYTES + 1 }])),
      /remote_cas_invalid_size/,
    );
    await assert.rejects(
      prepareDeliverablesApply(store, binding, makeReceipt([{ path: 'legacy-too-big.bin', sha256: reportSha, sizeBytes: 33 * 1024 * 1024 }])),
      /remote_cas_invalid_size/,
    );
    // 5. Path traversal with chunked deliverable
    await assert.rejects(
      prepareDeliverablesApply(store, binding, makeReceipt([{ ...validEntry, path: '../I9999/escape.dmg' }])),
      /remote_cas_invalid_path/,
    );
    assert.equal(fs.existsSync(hostDir), false, 'rejected validations must not create host deliverables dir');

    // Happy path: streaming atomic writeback + full SHA-256 verification.
    const plan = await prepareDeliverablesApply(store, binding, receipt);
    assert.equal(plan.writesHost, true);
    const applied = await plan.commit();
    assert.deepEqual(applied.result, ['builds/installer.dmg', 'report.md']);
    const writtenPath = path.join(hostDir, 'builds', 'installer.dmg');
    assert.equal(fs.statSync(writtenPath).size, totalBytes);
    const writtenHash = createHash('sha256').update(fs.readFileSync(writtenPath)).digest('hex');
    assert.equal(writtenHash, fullSha);
    assert.deepEqual(fs.readFileSync(path.join(hostDir, 'report.md')), reportBytes);
    assert.equal(fs.readdirSync(path.join(hostDir, 'builds')).some(f => f.startsWith('.leaf-deliv-')), false);

    // Idempotent retry on >32 MiB already-applied file must succeed with writesHost=false.
    const replay = await prepareDeliverablesApply(store, binding, receipt);
    assert.equal(replay.writesHost, false);
    assert.deepEqual((await replay.commit()).result, ['builds/installer.dmg', 'report.md']);

    // Rollback of published >32 MiB chunked file removes it cleanly without failing 32 MiB read cap.
    await applied.rollback();
    assert.equal(fs.existsSync(writtenPath), false);
    assert.equal(fs.existsSync(path.join(hostDir, 'report.md')), false);

    // Symlink target rejected fail-closed with chunked deliverable.
    fs.mkdirSync(hostDir, { recursive: true });
    const outside = path.join(dir, 'outside-big.bin');
    fs.writeFileSync(outside, 'untouched');
    fs.symlinkSync(outside, path.join(hostDir, 'sym.dmg'));
    await assert.rejects(
      prepareDeliverablesApply(store, binding, makeReceipt([{ ...validEntry, path: 'sym.dmg' }])),
      /remote_cas_unsafe_path/,
    );
    assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');

    // Corrupted chunk blob on CAS disk is rejected fail-closed with BlobIntegrityError (no host write).
    const chunkLocalPath = cas.getLocalPath(chunks[2]!)!;
    const originalChunk = fs.readFileSync(chunkLocalPath);
    const tamperedChunk = Buffer.from(originalChunk);
    tamperedChunk[16] = tamperedChunk[16]! ^ 0xff;
    fs.writeFileSync(chunkLocalPath, tamperedChunk);
    await assert.rejects(
      prepareDeliverablesApply(store, binding, makeReceipt([validEntry])),
      (err: unknown) => err instanceof BlobIntegrityError,
    );
    assert.equal(fs.existsSync(writtenPath), false);
  });
});

describe('GatewayNodeTurnDispatcher worktree_lease acquire/heartbeat/release & restart adoption', () => {
  it('acquires, periodically heartbeats while connected, pauses heartbeat during waiting_node, and releases on turn completion', async (t) => {
    const tmp = makeTmpDir('leaf-wt-unit-');
    const wtDir = path.join(tmp, 'xwt', 'leaf-vnext', 'worker-wt-1');
    fs.mkdirSync(wtDir, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const rpcCalls: Array<Record<string, unknown>> = [];
    let hbCount = 0;
    const { bridge, nodes, dispatches, leaseMachine } = createMockBridge([
      makeNode('node-1', [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }]),
    ]);

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'worker-wt-1', kind: 'worker', workDir: wtDir, workspace: { kind: 'worktree', id: 'worker-wt-1', root: wtDir, repo: path.join(tmp, 'repo'), branch: 'leaf/worker-wt-1', writeScope: ['.'] }, oldestInboxSeq: 1 }],
      worktreeLeaseTtlMs: 2_000, worktreeLeaseHeartbeatMs: 40,
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        rpcCalls.push(req);
        if (req.op === 'worktree_lease.acquire') return { ok: true, reacquired: false, lease: makeWorktreeLease({ leaseId: String(req.leaseId), nodeId: String(req.nodeId), actorId: String(req.actorId), turnId: String(req.turnId), worktreePath: String(req.worktreePath), branch: (req.branch as string | null) ?? null, ttlMs: 2_000 }) } as T;
        if (req.op === 'worktree_lease.heartbeat') { hbCount += 1; return { ok: true, lease: { leaseId: req.leaseId, leaseEpoch: req.leaseEpoch, status: 'active' } } as T; }
        if (req.op === 'worktree_lease.release') return { ok: true, released: true, lease: { leaseId: req.leaseId, status: 'released' } } as T;
        throw new Error(`Unexpected op: ${req.op}`);
      },
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    const { turnId, worktreeLeaseId: leaseId } = dispatches[0]!.frame;
    assert.ok(leaseId && leaseId.startsWith('wl-'));
    assert.equal(dispatches[0]!.frame.worktreePath, wtDir);
    assert.equal(dispatches[0]!.frame.branch, 'leaf/worker-wt-1');

    await waitFor(() => hbCount >= 2, 1_000);
    nodes.get('node-1')!.connected = false;
    leaseMachine.onNodeDisconnected('node-1');
    leaseMachine.onNodeProlongedOffline('node-1');
    dispatcher.onNodeDisconnected('node-1');
    const hbCountAtDisconnect = hbCount;
    await sleep(140);
    assert.equal(hbCount, hbCountAtDisconnect);

    nodes.get('node-1')!.connected = true;
    leaseMachine.reconcileNodeHandshake('node-1', [{ turnId, leaseEpoch: 1, state: 'running' }]);
    await waitFor(() => hbCount > hbCountAtDisconnect, 1_000);

    leaseMachine.completeTurn(turnId, 'node-1', 1, 'ok');
    dispatcher.onTurnComplete(turnId, 'ok');
    await waitFor(() => rpcCalls.some((c) => c.op === 'worktree_lease.release'), 1_000);
    const rel = rpcCalls.find((c) => c.op === 'worktree_lease.release')!;
    assert.equal(rel.leaseId, leaseId);
    assert.equal(rel.leaseEpoch, 1);

    const hbAfterRelease = hbCount;
    await sleep(120);
    assert.equal(hbCount, hbAfterRelease);
    await dispatcher.stop();
  });

  it('does ZERO worktree_lease RPCs for plain non-worktree turns and never blocks them', async (t) => {
    const tmp = makeTmpDir('leaf-wt-plain-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const rpcCalls: string[] = [];
    const { bridge, dispatches } = createMockBridge([
      makeNode('node-1', [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }]),
    ]);
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [
        { actorId: 'root', kind: 'root', workDir: tmp, oldestInboxSeq: 1 },
        { actorId: 'worker-none', kind: 'worker', workspace: { kind: 'none' }, workDir: tmp, oldestInboxSeq: 2 },
      ],
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        rpcCalls.push(req.op);
        throw new Error(`Should not have called kernel RPC: ${req.op}`);
      },
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 2);
    assert.equal(dispatches[0]!.frame.worktreeLeaseId, undefined);
    assert.equal(dispatches[1]!.frame.worktreeLeaseId, undefined);
    assert.deepEqual(rpcCalls, []);
    await dispatcher.stop();
  });

  it('blocks conflicting worktree_locked actor without dispatching and unblocks immediately upon lease release', async (t) => {
    const tmp = makeTmpDir('leaf-wt-conflict-');
    const wtDir = path.join(tmp, 'xwt', 'leaf-vnext', 'shared-wt');
    fs.mkdirSync(wtDir, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const { bridge, dispatches, leaseMachine } = createMockBridge([
      makeNode('node-1', [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }]),
    ]);
    let activeHolder: { leaseId: string; actorId: string; leaseEpoch: number } | null = null;
    let nextEpoch = 0;
    const candidates: RunnableActorCandidate[] = [
      { actorId: 'actor-a', kind: 'worker', workDir: wtDir, oldestInboxSeq: 1 },
      { actorId: 'actor-b', kind: 'worker', workDir: wtDir, oldestInboxSeq: 2 },
    ];

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      listRunnable: () => candidates, baseBackoffMs: 5_000, worktreeLeaseTtlMs: 5_000, worktreeLeaseHeartbeatMs: 2_000,
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') {
          if (activeHolder && activeHolder.actorId !== req.actorId) return { ok: false, reason: 'worktree_locked', holderLeaseId: activeHolder.leaseId, holderNodeId: 'node-1' } as T;
          nextEpoch += 1;
          activeHolder = { leaseId: String(req.leaseId), actorId: String(req.actorId), leaseEpoch: nextEpoch };
          return { ok: true, reacquired: false, lease: makeWorktreeLease({ leaseId: activeHolder.leaseId, nodeId: String(req.nodeId), actorId: activeHolder.actorId, turnId: String(req.turnId), worktreePath: String(req.worktreePath), leaseEpoch: nextEpoch }) } as T;
        }
        if (req.op === 'worktree_lease.release') { if (activeHolder?.leaseId === req.leaseId) activeHolder = null; return { ok: true, released: true, lease: null } as T; }
        return { ok: true } as T;
      },
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    assert.deepEqual(dispatches.map((d) => d.frame.actorId), ['actor-a']);

    const turnA = dispatches[0]!.frame.turnId;
    leaseMachine.completeTurn(turnA, 'node-1', 1, 'ok');
    candidates.shift();
    dispatcher.onTurnComplete(turnA, 'ok');
    await waitFor(() => activeHolder === null, 1_000);

    assert.equal(await dispatcher.tickOnce(), 1);
    assert.deepEqual(dispatches.map((d) => d.frame.actorId), ['actor-a', 'actor-b']);
    await dispatcher.stop();
  });

  it('releases lease on dispatchTurn failure, NACK, and cancels turn on heartbeat stale_epoch', async (t) => {
    const tmp = makeTmpDir('leaf-wt-failures-');
    const wtDir = path.join(tmp, 'xwt', 'leaf-vnext', 'fail-wt');
    fs.mkdirSync(wtDir, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const releasedA: string[] = [];
    const failBridge = createMockBridge(
      [makeNode('node-1', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }])],
      { failDispatchWith: { ok: false, reason: 'node_not_connected' } },
    );
    const dispA = new GatewayNodeTurnDispatcher({
      nodeBridge: failBridge.bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'w1', kind: 'worker', workDir: wtDir, oldestInboxSeq: 1 }],
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') return { ok: true, reacquired: false, lease: makeWorktreeLease({ leaseId: String(req.leaseId), nodeId: 'node-1', actorId: 'w1', turnId: String(req.turnId), worktreePath: wtDir }) } as T;
        if (req.op === 'worktree_lease.release') { releasedA.push(String(req.leaseId)); return { ok: true, released: true, lease: null } as T; }
        return { ok: true } as T;
      },
      env: {},
    });
    assert.equal(await dispA.tickOnce(), 0);
    await waitFor(() => releasedA.length === 1, 1_000);
    await dispA.stop();

    const releasedB: string[] = [];
    const nackBridge = createMockBridge([makeNode('node-1', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }])]);
    const dispB = new GatewayNodeTurnDispatcher({
      nodeBridge: nackBridge.bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'w2', kind: 'worker', workDir: wtDir, oldestInboxSeq: 1 }],
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') return { ok: true, reacquired: false, lease: makeWorktreeLease({ leaseId: String(req.leaseId), nodeId: 'node-1', actorId: 'w2', turnId: String(req.turnId), worktreePath: wtDir, leaseEpoch: 2 }) } as T;
        if (req.op === 'worktree_lease.release') { releasedB.push(String(req.leaseId)); return { ok: true, released: true, lease: null } as T; }
        return { ok: true } as T;
      },
      env: {},
    });
    assert.equal(await dispB.tickOnce(), 1);
    dispB.onTurnAck(nackBridge.dispatches[0]!.frame.turnId, false, 'no_capacity');
    await waitFor(() => releasedB.length === 1, 1_000);
    await dispB.stop();

    const staleBridge = createMockBridge([makeNode('node-1', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }])]);
    const dispC = new GatewayNodeTurnDispatcher({
      nodeBridge: staleBridge.bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'w3', kind: 'worker', workDir: wtDir, oldestInboxSeq: 1 }],
      worktreeLeaseTtlMs: 2_000, worktreeLeaseHeartbeatMs: 35,
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') return { ok: true, reacquired: false, lease: makeWorktreeLease({ leaseId: String(req.leaseId), nodeId: 'node-1', actorId: 'w3', turnId: String(req.turnId), worktreePath: wtDir, leaseEpoch: 3, ttlMs: 2_000 }) } as T;
        if (req.op === 'worktree_lease.heartbeat') return { ok: false, reason: 'stale_epoch' } as T;
        return { ok: true, released: false, lease: null } as T;
      },
      env: {},
    });
    assert.equal(await dispC.tickOnce(), 1);
    await waitFor(() => staleBridge.cancelledTurns.length === 1, 1_000);
    assert.equal(staleBridge.cancelledTurns[0]!.reason, 'worktree_lease_stale_epoch');
    await dispC.stop();
  });

  it('adopts reconcile_node in-flight worktree lease after Gateway restart, restarts heartbeat, releases on completion, and wakes waiters', async (t) => {
    const tmp = makeTmpDir('leaf-wt-restart-adopt-');
    const wtDir = path.join(tmp, 'xwt', 'leaf-vnext', 'adopted-wt');
    fs.mkdirSync(wtDir, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const rpcCalls: Array<Record<string, unknown>> = [];
    let listCallCount = 0;
    let hbCount = 0;
    let activeLease: { leaseId: string; actorId: string; turnId: string; leaseEpoch: number } | null = {
      leaseId: 'wl-adopted-1', actorId: 'worker-adopted', turnId: 'gw-turn-before-restart', leaseEpoch: 2,
    };
    const node1 = makeNode('node-remote-1', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 1, health: 'healthy' }], { transportMode: 'remote-cas', capabilities: ['desktop'], lastSeenAt: Date.now() });
    const { bridge, dispatches, leaseMachine } = createMockBridge([node1]);

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'worker-waiter', kind: 'worker', workDir: wtDir, blobRefs: ['a'.repeat(64)], requiredCapabilities: ['desktop'], oldestInboxSeq: 10 }],
      tickMs: 5_000, baseBackoffMs: 5_000, worktreeLeaseTtlMs: 2_000, worktreeLeaseHeartbeatMs: 35,
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        rpcCalls.push(req);
        if (req.op === 'worktree_lease.list') {
          listCallCount += 1;
          assert.equal(req.nodeId, 'node-remote-1');
          assert.equal(req.activeOnly, true);
          return { leases: activeLease ? [makeWorktreeLease({ leaseId: activeLease.leaseId, nodeId: 'node-remote-1', actorId: activeLease.actorId, turnId: activeLease.turnId, worktreePath: wtDir, branch: 'leaf/worker-adopted', leaseEpoch: activeLease.leaseEpoch, ttlMs: 2_000 })] : [] } as T;
        }
        if (req.op === 'worktree_lease.heartbeat') {
          if (req.leaseId === 'wl-adopted-1') { assert.equal(req.leaseEpoch, 2); hbCount += 1; }
          return { ok: true, lease: { leaseId: req.leaseId, leaseEpoch: req.leaseEpoch, status: 'active' } } as T;
        }
        if (req.op === 'worktree_lease.acquire') {
          if (activeLease && activeLease.actorId !== req.actorId) return { ok: false, reason: 'worktree_locked', holderLeaseId: activeLease.leaseId, holderNodeId: 'node-remote-1' } as T;
          activeLease = { leaseId: String(req.leaseId), actorId: String(req.actorId), turnId: String(req.turnId), leaseEpoch: 3 };
          return { ok: true, reacquired: false, lease: makeWorktreeLease({ leaseId: activeLease.leaseId, nodeId: String(req.nodeId), actorId: activeLease.actorId, turnId: activeLease.turnId, worktreePath: String(req.worktreePath), leaseEpoch: 3, ttlMs: 2_000 }) } as T;
        }
        if (req.op === 'worktree_lease.release') {
          if (activeLease && activeLease.leaseId === req.leaseId && activeLease.leaseEpoch === req.leaseEpoch) activeLease = null;
          return { ok: true, released: true, lease: null } as T;
        }
        if (req.op === 'turn.acquire') return { ok: true, actorId: req.actorId, turnId: req.turnId, leaseEpoch: 1 } as T;
        if (req.op === 'turn.release') return { ok: true, released: true } as T;
        if (req.op === 'live.publish') return { ok: true } as T;
        throw new Error(`Unexpected op: ${req.op}`);
      },
      env: {},
    });

    dispatcher.start();
    assert.ok(leaseMachine.adoptActiveLease('gw-turn-before-restart', 'node-remote-1', 1));
    dispatcher.onNodeRegistered(node1);

    await waitFor(() => hbCount >= 2, 1_500);
    assert.equal(listCallCount, 1);
    assert.equal(dispatcher.getMetrics().inFlightGuardedActors, 1);
    assert.equal(await dispatcher.tickOnce(), 0);

    leaseMachine.completeTurn('gw-turn-before-restart', 'node-remote-1', 1, 'ok');
    dispatcher.onTurnComplete('gw-turn-before-restart', 'ok');
    await waitFor(() => rpcCalls.some((c) => c.op === 'worktree_lease.release' && c.leaseId === 'wl-adopted-1'), 1_500);
    assert.equal(rpcCalls.find((c) => c.op === 'worktree_lease.release' && c.leaseId === 'wl-adopted-1')!.leaseEpoch, 2);

    await waitFor(() => dispatches.some((d) => d.frame.actorId === 'worker-waiter'), 1_500);
    const hbCountAfterRelease = hbCount;
    await sleep(110);
    assert.equal(hbCount, hbCountAfterRelease);
    await dispatcher.stop();

    let releaseListResolve!: () => void;
    const listGate = new Promise<void>((r) => { releaseListResolve = r; });
    const raceReleased: Array<{ leaseId: unknown; leaseEpoch: unknown }> = [];
    const raceNode = makeNode('node-race', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 1, health: 'healthy' }], { transportMode: 'remote-cas', lastSeenAt: Date.now() });
    const raceBridge = createMockBridge([raceNode]);
    const raceDisp = new GatewayNodeTurnDispatcher({
      nodeBridge: raceBridge.bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [],
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.list') {
          await listGate;
          return { leases: [makeWorktreeLease({ leaseId: 'wl-race-1', nodeId: 'node-race', actorId: 'worker-race', turnId: 'turn-race-complete', worktreePath: wtDir, leaseEpoch: 4 })] } as T;
        }
        if (req.op === 'worktree_lease.release') { raceReleased.push({ leaseId: req.leaseId, leaseEpoch: req.leaseEpoch }); return { ok: true, released: true, lease: null } as T; }
        return { ok: true } as T;
      },
      env: {},
    });

    raceDisp.start();
    raceBridge.leaseMachine.adoptActiveLease('turn-race-complete', 'node-race', 1);
    raceDisp.onNodeRegistered(raceNode);
    raceBridge.leaseMachine.completeTurn('turn-race-complete', 'node-race', 1, 'ok');
    raceDisp.onTurnComplete('turn-race-complete', 'ok');
    releaseListResolve();
    await waitFor(() => raceReleased.length === 1, 1_500);
    assert.deepEqual(raceReleased[0], { leaseId: 'wl-race-1', leaseEpoch: 4 });
    await raceDisp.stop();
  });

  it('restores persisted cliId during adoption before applying cliMaxConcurrent', async (t) => {
    const tmp = makeTmpDir('leaf-wt-adopt-cli-limit-');
    const wtDir = path.join(tmp, 'xwt', 'leaf-vnext', 'adopted-cli-limit');
    fs.mkdirSync(wtDir, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const node = makeNode(
      'node-generic-cli-limit',
      [{ agentType: 'default', maxConcurrency: 8, availableConcurrency: 8, health: 'healthy' }],
      { transportMode: 'remote-cas', capabilities: ['desktop'] },
    );
    const { bridge, dispatches, leaseMachine } = createMockBridge([node]);
    const persisted = new Map<string, PersistedDispatchedTurnMeta>();
    const adoptedTurnId = 'turn-adopted-cli-limit';
    persisted.set(adoptedTurnId, {
      turnId: adoptedTurnId,
      actorId: 'adopted-codex',
      nodeId: node.nodeId,
      transportMode: 'remote-cas',
      cliId: 'cli-codex',
      oldestInboxSeq: null,
      dispatchedAt: 1_000,
    });
    const turnResultStore = {
      getDispatchedTurn: (turnId: string): PersistedDispatchedTurnMeta | null => persisted.get(turnId) ?? null,
    };
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{
        actorId: 'new-codex',
        kind: 'worker',
        model: 'codex-cli/test',
        inputManifestSha256: 'a'.repeat(64),
        oldestInboxSeq: 2,
      }],
      getSettings: () => ({ maxConcurrent: 4, cliMaxConcurrent: { 'cli-codex': 1 } }),
      turnResultStore,
      worktreeLeaseHeartbeatMs: 5_000,
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.list') {
          return {
            leases: [makeWorktreeLease({
              leaseId: 'wl-adopted-cli-limit',
              nodeId: node.nodeId,
              actorId: 'adopted-codex',
              turnId: adoptedTurnId,
              worktreePath: wtDir,
              leaseEpoch: 1,
            })],
          } as T;
        }
        if (req.op === 'worktree_lease.heartbeat') {
          return { ok: true, lease: { leaseId: req.leaseId, leaseEpoch: req.leaseEpoch, status: 'active' } } as T;
        }
        return { ok: true } as T;
      },
      env: {},
    });

    assert.ok(leaseMachine.adoptActiveLease(adoptedTurnId, node.nodeId, 1));
    dispatcher.start();
    dispatcher.onNodeRegistered(node);
    await waitFor(() => dispatcher.getMetrics().inFlightGuardedActors === 1, 1_000);

    assert.equal(await dispatcher.tickOnce(), 0, 'adopted codex turn must consume the cli-codex slot');
    assert.equal(dispatches.length, 0, 'cliMaxConcurrent must reject a second codex turn after adoption');
    await dispatcher.stop();
  });

  it('R73-#1 E2E: Gateway restart reconciles and adopts non-worktree (dir/none) remote turns, delivers checkpointed pendingCompletions, and releases Kernel turn leases without actor_busy deadlock', async (t) => {
    const tmp = makeTmpDir('leaf-r73-non-wt-reconcile-');
    const dbPath = path.join(tmp, 'state.db');
    const socketPath = path.join(tmp, 'kernel.sock');
    const projectDir = path.join(tmp, 'project');
    const pendingRoot = path.join(tmp, 'node-state');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(pendingRoot, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, workspace_json, updated_at)
         VALUES
           ('w-dir-run', 'worker', 'Dir Worker', 'idle', 'default', ?, 0, ?, ?),
           ('w-none-done', 'worker', 'None Worker', 'idle', 'default', NULL, 1, ?, ?)`,
      ).run(
        projectDir,
        JSON.stringify({ kind: 'dir', root: projectDir }),
        now,
        JSON.stringify({ kind: 'none' }),
        now,
      );
      kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES
           ('w-dir-run', 'root', 'remote_turn', '{"text":"run dir task","preferredNodeId":"node-mac-r73"}', 'now', ?, NULL, ?),
           ('w-none-done', 'root', 'remote_turn', '{"text":"run none task","preferredNodeId":"node-mac-r73"}', 'now', ?, NULL, ?)`,
      ).run(now - 500, now - 500, now - 400, now - 400);
    });
    const kernel = new KernelServer(kdb, { socketPath });
    await kernel.start();
    const kClient = new KernelClient(socketPath);
    await kClient.connect();
    const roStore = new GatewayRoStore({ dbPath });

    // Shared persistent turnResultStore surviving Gateway restart
    const persistedDispatched = new Map<string, PersistedDispatchedTurnMeta>();
    const persistedResults = new Map<string, NodeTurnResultRecord>();
    const turnResultStore = {
      get: (turnId: string) => persistedResults.get(turnId) ?? null,
      set: (turnId: string, rec: NodeTurnResultRecord) => { persistedResults.set(turnId, rec); },
      saveDispatchedTurn: (meta: PersistedDispatchedTurnMeta) => { persistedDispatched.set(meta.turnId, meta); },
      getDispatchedTurn: (turnId: string) => persistedDispatched.get(turnId) ?? null,
      deleteDispatchedTurn: (turnId: string) => { persistedDispatched.delete(turnId); },
    };

    // Shared Kernel RPC over persistent KernelClient (keeps KernelServer alive across Gateway restart)
    const releasedTurnIds = new Set<string>();
    const kernelRpc = async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
      const res = (await kClient.request(req as Parameters<KernelClient['request']>[0])) as T;
      if (req.op === 'turn.release' && typeof req.turnId === 'string') {
        releasedTurnIds.add(req.turnId);
      }
      return res;
    };

    const nodeToken = 'tok-r73-e2e';
    const casStore = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    const drainCalls: Array<{ actorId: string; seqs: number[] }> = [];
    const receivedCompletesOnGw2: Array<{ turnId: string; outcome: string }> = [];

    let disp1: GatewayNodeTurnDispatcher | null = null;
    let disp2: GatewayNodeTurnDispatcher | null = null;
    const bridge1 = createGatewayNodeWssBridge({
      nodeTokens: { 'node-mac-r73': nodeToken },
      kernelRequest: kernelRpc,
      onNodeRegistered: (n) => disp1?.onNodeRegistered(n),
      onNodeHeartbeat: (n) => disp1?.onNodeHeartbeat(n),
      onNodeDisconnected: (id) => disp1?.onNodeDisconnected(id),
      onTurnAck: (f) => disp1?.onTurnAck(f.turnId, f.accepted, f.reason),
      onTurnComplete: (f, nodeId) => disp1?.onTurnComplete(f.turnId, f.outcome, { nodeId, leaseEpoch: f.leaseEpoch, completedAt: f.ts }),
      getDispatchedTurnMeta: (turnId) => disp1?.getDispatchedTurnOwnership(turnId) ?? null,
    });
    const http1 = http.createServer();
    bridge1.attachToHttpServer(http1);
    await new Promise<void>((r) => http1.listen(0, '127.0.0.1', () => r()));
    const port = (http1.address() as import('node:net').AddressInfo).port;

    let http2: http.Server | null = null;
    let bridge2: ReturnType<typeof createGatewayNodeWssBridge> | null = null;
    let client: LeafNodeClient | null = null;

    t.after(async () => {
      try { await client?.close(); } catch { /* ignore */ }
      try { await disp1?.stop(); } catch { /* ignore */ }
      try { await disp2?.stop(); } catch { /* ignore */ }
      try { await bridge1.close(); } catch { /* ignore */ }
      try { await bridge2?.close(); } catch { /* ignore */ }
      try { await new Promise<void>((r) => http1.close(() => r())); } catch { /* ignore */ }
      if (http2) { try { await new Promise<void>((r) => http2!.close(() => r())); } catch { /* ignore */ } }
      try { roStore.close(); } catch { /* ignore */ }
      try { await kClient.close(); } catch { /* ignore */ }
      try { await kernel.close(); } catch { /* ignore */ }
      try { kdb.close(); } catch { /* ignore */ }
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    let finishRunningTurn!: () => void;
    const runningTurnGate = new Promise<void>((r) => { finishRunningTurn = r; });
    let finishNoneTurn!: () => void;
    const noneTurnGate = new Promise<void>((r) => { finishNoneTurn = r; });
    let runningTurnAborted = false;
    let runningTurnStarted = false;
    let noneTurnStarted = false;
    const reconnectDirectives: Array<{ turnId: string; action: string; reason?: string }> = [];
    let connectCount = 0;

    client = new LeafNodeClient({
      nodeId: 'node-mac-r73',
      url: `ws://127.0.0.1:${port}/ws/node`,
      authToken: nodeToken,
      transportMode: 'remote-cas',
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
      runtimes: [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
      onConnected: () => { connectCount += 1; },
      onReconcileDirective: (d) => {
        if (connectCount >= 1) reconnectDirectives.push({ turnId: d.turnId, action: d.action, ...(d.reason ? { reason: d.reason } : {}) });
      },
      onTurn: async (turn, signal) => {
        if (turn.actorId === 'w-dir-run') {
          runningTurnStarted = true;
          signal.addEventListener('abort', () => { runningTurnAborted = true; }, { once: true });
          await runningTurnGate;
          if (signal.aborted) return { outcome: 'cancelled' };
          const outputSha256 = casStore.putSync(Buffer.from(JSON.stringify({
            schemaVersion: 1,
            turnId: turn.turnId,
            actorId: turn.actorId,
            nodeId: 'node-mac-r73',
            inputBlobRefs: turn.inputManifestSha256 ? [turn.inputManifestSha256] : [],
            artifacts: [],
            response: 'dir ok',
          }))).sha256;
          return { outcome: 'ok', outputSha256 };
        }
        noneTurnStarted = true;
        await noneTurnGate;
        const outputSha256 = casStore.putSync(Buffer.from(JSON.stringify({
          schemaVersion: 1,
          turnId: turn.turnId,
          actorId: turn.actorId,
          nodeId: 'node-mac-r73',
          inputBlobRefs: turn.inputManifestSha256 ? [turn.inputManifestSha256] : [],
          artifacts: [],
          response: 'none ok',
        }))).sha256;
        return { outcome: 'ok', outputSha256 };
      },
    });
    client.enableCompletionRecovery(pendingRoot);

    disp1 = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge1,
      store: roStore,
      kernelRequest: kernelRpc,
      workspaceStore: { cas: casStore },
      putInputManifest: (data) => casStore.putSync(data).sha256,
      turnResultStore,
      drainInbox: async (seqs, actorId) => {
        drainCalls.push({ actorId, seqs });
        await kernelRpc({ op: 'inbox.drain', seqs, ownerActorId: actorId });
      },
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      tickMs: 5_000,
      env: {},
    });
    disp1.start();
    await client.connect(5_000);
    await disp1.tickOnce();
    await waitFor(() => runningTurnStarted && noneTurnStarted, 3_000);

    const dirTurnId = disp1.getActiveActorTurn('w-dir-run')!.turnId;
    const noneTurnId = disp1.getActiveActorTurn('w-none-done')!.turnId;
    assert.ok(dirTurnId && noneTurnId);

    // Verify ZERO worktree_leases were created (pure dir / none turns), while Kernel turn.acquire holds both actors busy
    const wtList = await kernelRpc<{ leases: unknown[] }>({ op: 'worktree_lease.list', nodeId: 'node-mac-r73', activeOnly: true });
    assert.equal(wtList.leases.length, 0);
    const busyBefore = await kernelRpc<{ ok: boolean; reason?: string }>({ op: 'turn.acquire', actorId: 'w-dir-run', turnId: 'probe-busy-1' });
    assert.equal(busyBefore.ok, false);
    assert.equal(busyBefore.reason, 'actor_busy');

    // Simulate Gateway restart: shut down disp1 + bridge1 + http1 while Kernel stays alive
    await disp1.stop();
    await bridge1.close();
    await new Promise<void>((r) => http1.close(() => r()));
    await waitFor(() => !client!.isConnected(), 3_000);
    assert.equal(runningTurnAborted, false, 'running dir turn must not abort on Gateway disconnect');

    // Complete the `none` turn during disconnect window -> checkpointed to pending-turns/
    finishNoneTurn();
    await waitFor(() => client!.getPendingCompletionCount() === 1, 3_000);

    // Start fresh Gateway #2 on the same port connected to the same Kernel + turnResultStore
    bridge2 = createGatewayNodeWssBridge({
      nodeTokens: { 'node-mac-r73': nodeToken },
      kernelRequest: kernelRpc,
      onNodeRegistered: (n) => disp2?.onNodeRegistered(n),
      onNodeHeartbeat: (n) => disp2?.onNodeHeartbeat(n),
      onNodeDisconnected: (id) => disp2?.onNodeDisconnected(id),
      onTurnAck: (f) => disp2?.onTurnAck(f.turnId, f.accepted, f.reason),
      onTurnComplete: (f, nodeId) => {
        receivedCompletesOnGw2.push({ turnId: f.turnId, outcome: f.outcome });
        disp2?.onTurnComplete(f.turnId, f.outcome, { nodeId, leaseEpoch: f.leaseEpoch, completedAt: f.ts });
      },
      getDispatchedTurnMeta: (turnId) => disp2?.getDispatchedTurnOwnership(turnId) ?? null,
    });
    disp2 = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge2,
      store: roStore,
      kernelRequest: kernelRpc,
      workspaceStore: { cas: casStore },
      putInputManifest: (data) => casStore.putSync(data).sha256,
      turnResultStore,
      drainInbox: async (seqs, actorId) => {
        drainCalls.push({ actorId, seqs });
        await kernelRpc({ op: 'inbox.drain', seqs, ownerActorId: actorId });
      },
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      tickMs: 5_000,
      env: {},
    });
    disp2.start();
    http2 = http.createServer();
    bridge2.attachToHttpServer(http2);
    await new Promise<void>((r) => http2!.listen(port, '127.0.0.1', () => r()));

    // Wait for node reconnect + delivery of checkpointed `none` turn completion
    await waitFor(() => connectCount >= 2 && client!.isConnected(), 5_000);
    await waitFor(() => receivedCompletesOnGw2.some((c) => c.turnId === noneTurnId), 5_000);
    await waitFor(() => client!.getPendingCompletionCount() === 0, 5_000);

    // Verify BOTH turns got `continue` (not `cancel_stale / unknown_turn`) and running `dir` turn was NOT killed
    assert.equal(runningTurnAborted, false, 'running dir turn must NOT be aborted on reconnect');
    const dirDirective = reconnectDirectives.find((d) => d.turnId === dirTurnId);
    const noneDirective = reconnectDirectives.find((d) => d.turnId === noneTurnId);
    assert.equal(dirDirective?.action, 'continue');
    assert.equal(noneDirective?.action, 'continue');

    // Verify disp2 adopted `w-dir-run` and released `w-none-done`'s Kernel turn lease (no 31m actor_busy)
    await waitFor(() => disp2!.getActiveActorTurn('w-dir-run')?.turnId === dirTurnId, 3_000);
    await waitFor(() => drainCalls.some((c) => c.actorId === 'w-none-done') && releasedTurnIds.has(noneTurnId), 3_000);
    const reacquireNone = await kernelRpc<{ ok: boolean; leaseEpoch?: number }>({
      op: 'turn.acquire',
      actorId: 'w-none-done',
      turnId: 'probe-after-none-complete',
    });
    assert.equal(reacquireNone.ok, true, 'w-none-done must be immediately acquirable after checkpointed completion drains');
    await kernelRpc({ op: 'turn.release', actorId: 'w-none-done', turnId: 'probe-after-none-complete', leaseEpoch: reacquireNone.leaseEpoch, outcome: 'released' });

    // Now finish the running `dir` turn -> delivered to GW2, drained, and Kernel turn lease released
    finishRunningTurn();
    await waitFor(() => receivedCompletesOnGw2.some((c) => c.turnId === dirTurnId), 5_000);
    await waitFor(() => drainCalls.some((c) => c.actorId === 'w-dir-run') && releasedTurnIds.has(dirTurnId), 3_000);
    await waitFor(() => disp2!.getActiveActorTurn('w-dir-run') === null, 3_000);
    const reacquireDir = await kernelRpc<{ ok: boolean; leaseEpoch?: number }>({
      op: 'turn.acquire',
      actorId: 'w-dir-run',
      turnId: 'probe-after-dir-complete',
    });
    assert.equal(reacquireDir.ok, true, 'w-dir-run must be immediately acquirable after adopted completion drains');
    await kernelRpc({ op: 'turn.release', actorId: 'w-dir-run', turnId: 'probe-after-dir-complete', leaseEpoch: reacquireDir.leaseEpoch, outcome: 'released' });
  });
});


describe('Remote-CAS DB routing extraction and Gateway cancelTurn propagation', () => {
  it('1. queryRunnableActorsFromDb populates requiredCapabilities, blobRefs, inputManifestSha256, and sandboxMode without regressing plain local actors', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3519-routing-db-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = 100_000;
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    const manifestSha = 'c'.repeat(64);

    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, updated_at)
             VALUES
               ('worker-local', 'worker', 'Local Worker', 'idle', 'agy-cli/gemini-4-neon', '/tmp', 0, ?),
               ('worker-remote', 'worker', 'Remote Worker', 'idle', 'codex-cli/gpt-5', '/tmp', 0, ?),
               ('worker-ro', 'worker', 'RO Worker', 'idle', 'claude-cli/sonnet', '/tmp', 1, ?)`,
          )
          .run(now, now, now);

        // Plain local inbox row (no remote routing metadata)
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES ('worker-local', 'user', 'message', '{"text":"hello local"}', 'now', ?, NULL, ?)`,
          )
          .run(now - 500, now - 500);

        // Remote-CAS actor with multiple undrained rows combining camelCase + snake_case + invalid/duplicate entries
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES
               ('worker-remote', 'root', 'message', ?, 'now', ?, NULL, ?),
               ('worker-remote', 'root', 'message', ?, 'now', ?, NULL, ?)`,
          )
          .run(
            JSON.stringify({
              text: 'build mac task',
              requiredCapabilities: ['gpu-metal', 'browser', 'gpu-metal', '   '],
              blobRefs: [shaA, 'NOT_A_SHA256', 'A'.repeat(64)],
              inputManifestSha256: manifestSha,
              sandboxMode: 'workspace_write',
            }),
            now - 400,
            now - 400,
            // Only reference-only supplements can be delivered alongside a prebuilt manifest.
            JSON.stringify({
              required_capabilities: ['mcp:linear', 'browser'],
              blob_refs: [shaB, shaA],
            }),
            now - 300,
            now - 300,
          );

        // Read-only actor with inbox attempting sandboxMode escalation -> MUST stay 'read_only'
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES ('worker-ro', 'root', 'message', ?, 'now', ?, NULL, ?)`,
          )
          .run(
            JSON.stringify({
              text: 'audit',
              requiredCapabilities: ['browser'],
              sandboxMode: 'full_access',
            }),
            now - 200,
            now - 200,
          );
      });

      const cache: RunnableQueryStmtCache = { runnableStmt: null, inboxMetaStmt: null, initialized: false };
      const rows = queryRunnableActorsFromDb(kdb.raw, cache, now, 30_000, 64);
      assert.equal(rows.length, 3);

      const local = rows.find((r) => r.actorId === 'worker-local')!;
      assert.equal(local.requiredCapabilities, undefined);
      assert.equal(local.blobRefs, undefined);
      assert.equal(local.inputManifestSha256, undefined);
      assert.equal(local.sandboxMode, undefined);

      const remote = rows.find((r) => r.actorId === 'worker-remote')!;
      assert.deepEqual(remote.requiredCapabilities, ['gpu-metal', 'browser', 'mcp:linear']);
      assert.deepEqual(remote.blobRefs, [shaA, shaB]);
      assert.equal(remote.inputManifestSha256, manifestSha);
      assert.equal(remote.sandboxMode, 'workspace_write');

      // The manifest's prompt cannot be extended. A later body must remain
      // pending until the dispatcher builds a new manifest for it.
      const extra = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
         VALUES ('worker-remote', 'root', 'message', ?, 'now', ?, ?)`,
      ).run(JSON.stringify({ text: 'extra input', blob_refs: [shaB] }), now, now);
      const before = queryRunnableActorsFromDb(kdb.raw, cache, now, 30_000, 64).find(r => r.actorId === 'worker-remote')!;
      assert.deepEqual(before.inboxSeqs, remote.inboxSeqs);
      for (const seq of before.inboxSeqs!) kdb.raw.prepare('UPDATE inbox SET drained_at = ? WHERE seq = ?').run(now, seq);
      const after = queryRunnableActorsFromDb(kdb.raw, cache, now, 30_000, 64).find(r => r.actorId === 'worker-remote')!;
      assert.deepEqual(after.inboxSeqs, [Number(extra.lastInsertRowid)]);
      assert.equal(after.remotePrompt, 'extra input');
      assert.deepEqual(after.blobRefs, [shaB]);

      const ro = rows.find((r) => r.actorId === 'worker-ro')!;
      assert.deepEqual(ro.requiredCapabilities, ['browser']);
      assert.equal(ro.sandboxMode, 'read_only', 'read_only=1 actor must never escalate sandboxMode from inbox payload');
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. DB-backed GatewayNodeTurnDispatcher routes remote-cas candidates to remote-cas nodes and isolates plain turns to local-fs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3519-remote-dispatch-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = 200_000;
    const blobSha = 'd'.repeat(64);
    const manifestSha = 'e'.repeat(64);

    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
             VALUES
               ('worker-plain', 'worker', 'Plain', 'idle', 'gpt-5', '/tmp', ?),
               ('worker-cas', 'worker', 'Remote CAS', 'idle', 'gpt-5', '/tmp', ?)`,
          )
          .run(now, now);
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES
               ('worker-plain', 'user', 'message', '{"text":"local only"}', 'now', ?, NULL, ?),
               ('worker-cas', 'root', 'message', ?, 'now', ?, NULL, ?)`,
          )
          .run(
            now - 500,
            now - 500,
            JSON.stringify({
              text: 'run on mac',
              requiredCapabilities: ['gpu-metal'],
              blobRefs: [blobSha],
              inputManifestSha256: manifestSha,
            }),
            now - 400,
            now - 400,
          );
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const localNode = makeNode(
          'linux-local-1',
          [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
          { transportMode: 'local-fs', placement: 'server' },
        );
        const remoteNode = makeNode(
          'mac-remote-1',
          [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
          {
            os: 'darwin',
            arch: 'arm64',
            transportMode: 'remote-cas',
            placement: 'desktop',
            capabilities: ['gpu-metal', 'browser'],
          },
        );
        const { bridge, dispatches } = createMockBridge([localNode, remoteNode], { now: () => now });

        let monthlyBudgetCents: number | null = 10;
        kdb.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at)
          VALUES ('charge', 'worker-cas', 'assistant', 'delegate', 10, ?)`).run(now - 100);
        // Uses real store -> queryRunnableActorsFromDb (ZERO custom listRunnable!)
        const dispatcher = new GatewayNodeTurnDispatcher({
          getSettings: () => ({ monthlyBudgetCents }),
          nodeBridge: bridge,
          store,
          getNodeDispatchPolicy: () => ({ mode: 'active' }),
          getSchedulerState: () => ({ draining: false }),
          now: () => now,
          env: {},
        });

        assert.equal(await dispatcher.tickOnce(), 0);
        assert.equal(dispatches.length, 0);
        assert.match(dispatcher.getMetrics().lastError!, /每月 API 预算上限/);
        monthlyBudgetCents = null;
        assert.equal(await dispatcher.tickOnce(), 2);
        assert.equal(dispatches.length, 2);

        const plainDispatch = dispatches.find((d) => d.frame.actorId === 'worker-plain')!;
        assert.equal(plainDispatch.nodeId, 'linux-local-1');
        assert.equal(plainDispatch.frame.blobRefs, undefined);
        assert.equal(plainDispatch.frame.requiredCapabilities, undefined);

        const casDispatch = dispatches.find((d) => d.frame.actorId === 'worker-cas')!;
        assert.equal(casDispatch.nodeId, 'mac-remote-1');
        assert.deepEqual(casDispatch.frame.requiredCapabilities, ['gpu-metal']);
        assert.deepEqual(casDispatch.frame.blobRefs, [blobSha]);
        assert.equal(casDispatch.frame.inputManifestSha256, manifestSha);

        await dispatcher.stop();
      } finally {
        store.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. propagates cancelTurn across cancelActorTurn, LiveEvent interrupt, sync kill/hold/inbox-interrupt, ackTimeoutMs, and maxTurnDurationMs while releasing worktree leases', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3519-cancel-prop-'));
    const wtDir = path.join(tmp, 'xwt', 'leaf-vnext', 'w-cancel');
    fs.mkdirSync(wtDir, { recursive: true });
    try {
      let nowMs = 500_000;
      const releasedLeaseIds: string[] = [];
      const remoteNode = makeNode(
        'mac-cancel-1',
        [{ agentType: 'codex', maxConcurrency: 8, availableConcurrency: 8, health: 'healthy' }],
        { transportMode: 'remote-cas', placement: 'desktop', capabilities: ['gpu-metal'], lastSeenAt: nowMs },
      );
      const { bridge, dispatches, cancelledTurns } = createMockBridge([remoteNode], { now: () => nowMs });

      let runnableActors: Array<{
        actorId: string;
        kind: string;
        model: string;
        oldestInboxSeq: number;
        requiredCapabilities: string[];
        workDir?: string;
        workspace?: { kind: 'worktree'; id: string; root: string; repo: string; branch: string; writeScope: string[] };
      }> = [
        {
          actorId: 'w-direct',
          kind: 'worker',
          model: 'codex-cli/gpt-5',
          oldestInboxSeq: 10,
          requiredCapabilities: ['gpu-metal'],
          workDir: wtDir,
          workspace: {
            kind: 'worktree',
            id: 'w-cancel',
            root: wtDir,
            repo: path.join(tmp, 'repo'),
            branch: 'leaf/w-cancel',
            writeScope: ['.'],
          },
        },
        { actorId: 'w-live', kind: 'worker', model: 'codex-cli/gpt-5', oldestInboxSeq: 20, requiredCapabilities: ['gpu-metal'] },
        { actorId: 'w-sync', kind: 'worker', model: 'codex-cli/gpt-5', oldestInboxSeq: 30, requiredCapabilities: ['gpu-metal'] },
        { actorId: 'w-ack-to', kind: 'worker', model: 'codex-cli/gpt-5', oldestInboxSeq: 40, requiredCapabilities: ['gpu-metal'] },
        { actorId: 'w-dur-to', kind: 'worker', model: 'codex-cli/gpt-5', oldestInboxSeq: 50, requiredCapabilities: ['gpu-metal'] },
      ];

      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: bridge,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        listRunnable: () => runnableActors.map((actor) => ({ ...actor, blobRefs: ['a'.repeat(64)] })),
        ackTimeoutMs: 5_000,
        maxTurnDurationMs: 20_000,
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          if (req.op === 'worktree_lease.acquire') {
            return {
              ok: true,
              reacquired: false,
              lease: {
                leaseId: String(req.leaseId),
                nodeId: String(req.nodeId),
                actorId: String(req.actorId),
                turnId: String(req.turnId),
                worktreePath: String(req.worktreePath),
                branch: req.branch ?? null,
                leaseEpoch: 1,
                status: 'active',
                acquiredAt: nowMs,
                heartbeatAt: nowMs,
                expiresAt: nowMs + 60_000,
                releasedAt: null,
              },
            } as T;
          }
          if (req.op === 'worktree_lease.release') {
            releasedLeaseIds.push(String(req.leaseId));
            return { ok: true, released: true } as T;
          }
          return { ok: true } as T;
        },
        now: () => nowMs,
        env: {},
      });

      assert.equal(await dispatcher.tickOnce(), 5);
      runnableActors = [];
      const turnByActor = new Map(dispatches.map((d) => [d.frame.actorId!, d.frame.turnId]));
      const directLeaseId = dispatches.find((d) => d.frame.actorId === 'w-direct')!.frame.worktreeLeaseId!;
      assert.ok(directLeaseId.startsWith('wl-'));

      // Ack w-live, w-sync, and w-dur-to (leave w-ack-to unacked to test ackTimeoutMs)
      dispatcher.onTurnAck(turnByActor.get('w-live')!, true);
      dispatcher.onTurnAck(turnByActor.get('w-sync')!, true);
      dispatcher.onTurnAck(turnByActor.get('w-dur-to')!, true);

      // (a) Direct cancelActorTurn -> invokes nodeBridge.cancelTurn & releases worktree lease
      const directRes = dispatcher.cancelActorTurn('w-direct', 'operator_interrupt');
      assert.equal(directRes.cancelled, true);
      assert.equal(directRes.turnId, turnByActor.get('w-direct'));
      assert.ok(
        cancelledTurns.some((c) => c.nodeId === 'mac-cancel-1' && c.turnId === turnByActor.get('w-direct') && c.reason === 'operator_interrupt'),
      );

      // (b) LiveEvent inbox.interrupt with SAME inboxSeq must NOT self-cancel; newer inboxSeq MUST cancel!
      dispatcher.onKernelLiveEvent({
        actorId: 'w-live',
        kind: 'status',
        ts: nowMs,
        text: 'interrupted',
        meta: { interrupt: true, controlOp: 'inbox.interrupt', reason: 'stale_same_seq', inboxSeq: 20 },
      });
      assert.equal(
        cancelledTurns.some((c) => c.turnId === turnByActor.get('w-live')),
        false,
        'interrupt event for already-dispatched inboxSeq must not self-cancel',
      );
      dispatcher.onKernelLiveEvent({
        actorId: 'w-live',
        kind: 'status',
        ts: nowMs,
        text: 'interrupted',
        meta: { interrupt: true, controlOp: 'actor.interrupt', reason: 'live_cancel_reason' },
      });
      assert.ok(
        cancelledTurns.some((c) => c.turnId === turnByActor.get('w-live') && c.reason === 'live_cancel_reason'),
      );

      // (c) Sync action actor status=killed cancels in-flight turn
      dispatcher['runtime'].polling.handleCancelSyncAction({
        entity_type: 'actor',
        entity_id: 'w-sync',
        op: 'upsert',
        payload: { id: 'w-sync', status: 'killed', reason: 'killed_by_parent' },
      });
      assert.ok(
        cancelledTurns.some((c) => c.turnId === turnByActor.get('w-sync') && c.reason === 'killed_by_parent'),
      );

      // (d) Ack timeout (5s) cancels unacked w-ack-to, while acked w-dur-to stays alive
      nowMs += 6_000;
      await dispatcher.tickOnce();
      assert.ok(
        cancelledTurns.some((c) => c.turnId === turnByActor.get('w-ack-to') && c.reason === 'turn_ack_timeout'),
      );
      assert.equal(cancelledTurns.some((c) => c.turnId === turnByActor.get('w-dur-to')), false);

      // (e) Max turn duration timeout (20s) cancels acked w-dur-to
      nowMs += 15_000;
      await dispatcher.tickOnce();
      assert.ok(
        cancelledTurns.some((c) => c.turnId === turnByActor.get('w-dur-to') && c.reason === 'turn_timeout'),
      );

      await dispatcher.stop();
      assert.ok(releasedLeaseIds.includes(directLeaseId), 'worktree lease must be released upon turn cancellation');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. P0-1: blocks untrusted senders/kinds from injecting routing metadata, preserves trusted full_access, and enforces monotonic sandbox tightening', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3710-p0-1-routing-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = 300_000;
    const shaA = '1'.repeat(64);
    const shaB = '2'.repeat(64);
    const manifestSha = '3'.repeat(64);
    const evilManifestSha = '4'.repeat(64);

    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, workspace_json, updated_at)
             VALUES
               ('agent1', 'root', 'Master Root', 'idle', 'codex-cli/gpt-5', '/tmp', 0, NULL, ?),
               ('proj-1', 'worker', 'Project Coord', 'idle', 'codex-cli/gpt-5', '/tmp', 0, NULL, ?),
               ('w-self-attack', 'worker', 'Self Attack', 'idle', 'codex-cli/gpt-5', '/tmp', 0, NULL, ?),
               ('w-proj-attack', 'worker', 'Proj Attack', 'idle', 'codex-cli/gpt-5', '/tmp', 0, NULL, ?),
               ('w-bad-kind', 'worker', 'Bad Kind', 'idle', 'codex-cli/gpt-5', '/tmp', 0, NULL, ?),
               ('w-root-full', 'worker', 'Root Full Attempt', 'idle', 'codex-cli/gpt-5', '/tmp', 0, NULL, ?),
               ('w-monotonic', 'worker', 'Monotonic Tighten', 'idle', 'codex-cli/gpt-5', '/tmp', 0, NULL, ?),
               ('w-empty-ws', 'worker', 'Empty WriteScope', 'idle', 'codex-cli/gpt-5', '/tmp', 0, ?, ?),
               ('w-trusted-root-actor', 'worker', 'Trusted Root Actor', 'idle', 'codex-cli/gpt-5', '/tmp', 0, NULL, ?)`,
          )
          .run(
            now,
            now,
            now,
            now,
            now,
            now,
            now,
            JSON.stringify({ kind: 'dir', root: '/tmp', writeScope: [] }),
            now,
            now,
          );

        const insertInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES (?, ?, ?, ?, 'now', ?, NULL, ?)`,
        );

        // (a) Worker posting to itself attempting full_access + remote-cas hijack -> MUST be completely ignored
        insertInbox.run(
          'w-self-attack',
          'w-self-attack',
          'message',
          JSON.stringify({
            text: 'self escalate',
            sandboxMode: 'full_access',
            requiredCapabilities: ['desktop:control'],
            blobRefs: [shaA],
            inputManifestSha256: evilManifestSha,
          }),
          now - 500,
          now - 500,
        );

        // (b) Project actor posting to worker -> NOT a root/control-plane sender, MUST be ignored
        insertInbox.run(
          'w-proj-attack',
          'proj-1',
          'delegate',
          JSON.stringify({
            text: 'project escalate',
            sandboxMode: 'workspace_write',
            requiredCapabilities: ['browser:primary'],
            blobRefs: [shaA],
            inputManifestSha256: evilManifestSha,
          }),
          now - 450,
          now - 450,
        );

        // (c) Untrusted kind ('external', 'alarm', 'bg_task.exit') even with sender_id='root' -> MUST be ignored
        for (const badKind of ['external', 'alarm', 'bg_task.exit']) {
          insertInbox.run(
            'w-bad-kind',
            'root',
            badKind,
            JSON.stringify({
              text: 'untrusted kind',
              sandboxMode: 'read_only',
              requiredCapabilities: ['gpu-metal'],
              blobRefs: [shaA],
              inputManifestSha256: evilManifestSha,
            }),
            now - 400,
            now - 400,
          );
        }

        // (d) Trusted delegate can request full access on a writable actor
        insertInbox.run(
          'w-root-full',
          'root',
          'delegate',
          JSON.stringify({
            text: 'try full access',
            sandboxMode: 'full_access',
            sandbox_mode: 'full_access',
            requiredCapabilities: ['gpu-metal'],
          }),
          now - 350,
          now - 350,
        );

        // (e) Monotonic tightening: read_only then workspace_write -> MUST stay read_only
        insertInbox.run(
          'w-monotonic',
          'root',
          'message',
          JSON.stringify({ text: 'tighten', sandboxMode: 'read_only' }),
          now - 300,
          now - 300,
        );
        insertInbox.run(
          'w-monotonic',
          'root',
          'message',
          JSON.stringify({ text: 'relax attempt', sandboxMode: 'workspace_write' }),
          now - 250,
          now - 250,
        );

        // (f) Actor with workspace.writeScope=[] MUST stay read_only even if trusted inbox asks workspace_write
        insertInbox.run(
          'w-empty-ws',
          'root',
          'message',
          JSON.stringify({ text: 'write attempt', sandboxMode: 'workspace_write' }),
          now - 200,
          now - 200,
        );

        // (g) Untrusted spam (> 64 rows) must NOT starve a subsequent trusted message from real root actor ('agent1', kind='root')
        for (let i = 0; i < 70; i += 1) {
          insertInbox.run(
            'w-trusted-root-actor',
            'w-self-attack',
            'message',
            JSON.stringify({
              text: `spam-${i}`,
              sandboxMode: 'full_access',
              requiredCapabilities: ['desktop:control'],
              inputManifestSha256: evilManifestSha,
            }),
            now - 190 + i,
            now - 190 + i,
          );
        }
        insertInbox.run(
          'w-trusted-root-actor',
          'agent1',
          'delegate',
          JSON.stringify({
            text: 'real root delegation',
            sandboxMode: 'workspace_write',
            requiredCapabilities: ['gpu-metal'],
            blobRefs: [shaB],
            inputManifestSha256: manifestSha,
          }),
          now - 10,
          now - 10,
        );
      });

      const cache: RunnableQueryStmtCache = { runnableStmt: null, inboxMetaStmt: null, initialized: false };
      const rows = queryRunnableActorsFromDb(kdb.raw, cache, now, 30_000, 64);

      const selfAttack = rows.find((r) => r.actorId === 'w-self-attack')!;
      assert.equal(selfAttack.sandboxMode, undefined);
      assert.equal(selfAttack.requiredCapabilities, undefined);
      assert.equal(selfAttack.blobRefs, undefined);
      assert.equal(selfAttack.inputManifestSha256, undefined);

      const projAttack = rows.find((r) => r.actorId === 'w-proj-attack')!;
      assert.equal(projAttack.sandboxMode, undefined);
      assert.equal(projAttack.requiredCapabilities, undefined);
      assert.equal(projAttack.blobRefs, undefined);
      assert.equal(projAttack.inputManifestSha256, undefined);

      const badKind = rows.find((r) => r.actorId === 'w-bad-kind')!;
      assert.equal(badKind.sandboxMode, undefined);
      assert.equal(badKind.requiredCapabilities, undefined);
      assert.equal(badKind.blobRefs, undefined);
      assert.equal(badKind.inputManifestSha256, undefined);

      const rootFull = rows.find((r) => r.actorId === 'w-root-full')!;
      assert.equal(rootFull.sandboxMode, 'full_access');
      assert.deepEqual(rootFull.requiredCapabilities, ['gpu-metal']);

      const monotonic = rows.find((r) => r.actorId === 'w-monotonic')!;
      assert.equal(monotonic.sandboxMode, 'read_only', 'sandboxMode must tighten monotonically across inbox rows');

      const emptyWs = rows.find((r) => r.actorId === 'w-empty-ws')!;
      assert.equal(emptyWs.sandboxMode, 'read_only', 'empty writeScope actor must remain read_only');

      const trustedRootActor = rows.find((r) => r.actorId === 'w-trusted-root-actor')!;
      assert.equal(trustedRootActor.sandboxMode, 'workspace_write');
      assert.deepEqual(trustedRootActor.requiredCapabilities, ['gpu-metal']);
      assert.deepEqual(trustedRootActor.blobRefs, [shaB]);
      assert.equal(trustedRootActor.inputManifestSha256, manifestSha);
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Remote runtime placement constraints and explicit runtime pins', () => {
  it('checks OS aliases, tool grants and sandbox support on the same remote driver before placement', () => {
    const node = makeNode('mac', [{ agentType: 'codex', health: 'healthy', maxConcurrency: 1, availableConcurrency: 1 }], {
      transportMode: 'remote-cas', os: 'darwin', arch: 'arm64',
      capabilities: ['macos-arm64', 'linux-x64', 'desktop.build', 'desktop:control'],
      features: ['remote-turn-policy', 'sandbox:codex:read_only', 'sandbox:other:workspace_write'],
      capabilityManifest: { turnCapabilities: { other: ['desktop:control'], codex: ['cli:codex'] } },
    });
    const reasons: string[] = [];
    const place = (cap: string, sandboxMode: 'read_only' | 'workspace_write' = 'read_only') => {
      const candidate = { actorId: 'worker', kind: 'worker', model: 'codex-cli/gpt-5', sandboxMode, requiredCapabilities: [cap] };
      return selectNodePlacement(candidate, resolveActorRoutingPlan(candidate), [node],
        new Map([['mac\0codex', 1]]), new Map(), new Map(), 1000, (reason) => reasons.push(reason));
    };
    assert.equal(place('darwin-arm64')?.node.nodeId, 'mac');
    assert.equal(place('cli:codex')?.node.nodeId, 'mac');
    assert.equal(place('linux-x64'), null);
    assert.equal(place('desktop.build'), null);
    assert.equal(place('desktop:control'), null);
    assert.equal(place('macos-arm64', 'workspace_write'), null);
    assert.deepEqual(reasons.map((s) => s.split(':')[0]), [
      'platform_mismatch', 'capability_denied', 'capability_denied', 'unsupported_sandbox',
    ]);
  });

  it('places default full access only on a matching remote CLI with an authorized grant', () => {
    for (const id of ['agy', 'claude', 'gemini', 'codex']) {
      const node = makeNode('mac', [{ agentType: id, health: 'healthy', maxConcurrency: 1, availableConcurrency: 1 }], {
        transportMode: 'remote-cas',
        features: ['remote-turn-policy', `sandbox:${id}:full_access`],
        capabilityManifest: { turnCapabilities: { [id]: [`cli:${id}`] } },
      });
      const place = (cap: string) => {
        const candidate = { actorId: 'worker', kind: 'worker', model: `${id}-cli/test`, requiredCapabilities: [cap] };
        return selectNodePlacement(candidate, resolveActorRoutingPlan(candidate), [node],
          new Map([[`mac\0${id}`, 1]]), new Map(), new Map(), 1000);
      };
      assert.equal(place(`cli:${id}`)?.choice.runtime.agentType, id);
      assert.equal(place('desktop:control'), null);
    }
  });

  it('keeps explicit remote runtime pins across default slots and model listings', () => {
    const place = (model?: string, agentType = 'default', features?: string[]) => {
      const node = makeNode('mac', [{
        agentType, health: 'healthy', maxConcurrency: 1, availableConcurrency: 1,
        models: ['delegate:opencode'],
      }], { transportMode: 'remote-cas', features });
      const candidate = { actorId: 'worker', kind: 'worker', model, blobRefs: ['a'.repeat(64)] };
      return selectNodePlacement(candidate, resolveActorRoutingPlan(candidate, { env: {} }), [node],
        new Map([[`mac\0${agentType}`, 1]]), new Map(), new Map(), 1000);
    };
    for (const model of ['delegate:opencode', 'delegate:devin', 'delegate:missing.driver', 'api:openai/gpt-5', 'google/gemini']) {
      assert.equal(place(model), null);
      assert.equal(place(model, 'codex'), null);
    }
    assert.ok(place());
    assert.ok(place('delegate:codex'));
    assert.ok(place('delegate:codex', 'codex-cli'));
    assert.ok(place('delegate:opencode', 'opencode-acp'));
    assert.equal(place('delegate:claude', 'default', ['remote-turn-policy', 'sandbox:codex:full_access']), null);
  });

  it('dispatches distinct remote-cas workspaces concurrently without head-of-line blocking while serializing same worktree', async (t) => {
    const tmp = makeTmpDir('leaf-i4639-parallel-');
    const wsSlow = path.join(tmp, 'ws-slow');
    const wsFast = path.join(tmp, 'ws-fast');
    fs.mkdirSync(wsSlow, { recursive: true });
    fs.mkdirSync(wsFast, { recursive: true });
    fs.writeFileSync(path.join(wsSlow, 'a.txt'), 'slow-workspace');
    fs.writeFileSync(path.join(wsFast, 'b.txt'), 'fast-workspace');
    const casDir = path.join(tmp, 'cas');
    const cas = new LocalCasBlobStore({ rootDir: casDir });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const { bridge, dispatches } = createMockBridge([
      makeNode('node-slow', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], {
        transportMode: 'remote-cas',
      }),
      makeNode('node-fast', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], {
        transportMode: 'remote-cas',
      }),
    ]);

    let releaseSlowManifest!: () => void;
    const slowManifestGate = new Promise<void>((resolve) => { releaseSlowManifest = resolve; });
    let slowManifestEntered!: () => void;
    const slowEnteredPromise = new Promise<void>((resolve) => { slowManifestEntered = resolve; });

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      workspaceStore: { cas, excluded: [] },
      putInputManifest: async (bytes) => {
        const parsed = JSON.parse(bytes.toString('utf8')) as { prompt?: string };
        if (parsed.prompt === 'slow-task') {
          slowManifestEntered();
          await slowManifestGate;
        }
        return (await cas.put(bytes)).sha256;
      },
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [
        {
          actorId: 'actor-slow',
          kind: 'worker',
          workDir: wsSlow,
          remotePrompt: 'slow-task',
          preferredNodeId: 'node-slow',
          oldestInboxSeq: 1,
        },
        {
          actorId: 'actor-fast',
          kind: 'worker',
          workDir: wsFast,
          remotePrompt: 'fast-task',
          preferredNodeId: 'node-fast',
          oldestInboxSeq: 2,
        },
      ],
      dispatchPrepareConcurrency: 4,
      env: {},
    });

    const tickPromise = dispatcher.tickOnce();
    await slowEnteredPromise;
    // Fast actor MUST dispatch while slow actor is still blocked in packaging/putInputManifest.
    await waitFor(() => dispatches.some((d) => d.frame.actorId === 'actor-fast'), 2_000);
    assert.deepEqual(
      dispatches.map((d) => d.frame.actorId),
      ['actor-fast'],
      'fast actor must not be head-of-line blocked by slow actor packaging',
    );

    releaseSlowManifest();
    const dispatchedCount = await tickPromise;
    assert.equal(dispatchedCount, 2);
    assert.deepEqual(
      dispatches.map((d) => d.frame.actorId).sort(),
      ['actor-fast', 'actor-slow'],
    );
    await dispatcher.stop();
  });

});

describe('Gateway single delivery truth & turn.acquire claimedInboxSeqs reconciliation', () => {
  it('releases turn.acquire lease without dispatching when Kernel claims zero inbox seqs', async (t) => {
    const tmp = makeTmpDir('leaf-cas-empty-claim-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, { socketPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await kernel.start();
    const kClient = new KernelClient(socketPath);
    await kClient.connect();
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    t.after(async () => {
      roStore.close();
      await kClient.close();
      await kernel.close();
      kdb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const now = Date.now();
    await kClient.request({ op: 'actor.upsert', actor: { id: 'coord', kind: 'root', name: 'Coord', status: 'idle' } });
    await kClient.request({
      op: 'actor.upsert',
      actor: { id: 'worker-empty', kind: 'worker', parentId: 'coord', name: 'Worker', status: 'idle', model: 'codex', workspace: { kind: 'none' } },
    });
    await kClient.request({ op: 'issue.create', issue: { id: 'I1', num: 1, title: 'Empty claim test' } });
    const posted = await kClient.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        kind: 'delegate',
        senderId: 'coord',
        targetActorId: 'worker-empty',
        refId: 'I1',
        payload: { goal: 'cancelled before acquire', preferredNodeId: 'mac-empty' },
        deliverAt: now,
      },
    });

    const node = makeNode('mac-empty', [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }], {
      transportMode: 'remote-cas',
    });
    const { bridge, dispatches } = createMockBridge([node]);
    const logs: Record<string, unknown>[] = [];
    let cancelledDuringAcquire = false;

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: roStore,
      putInputManifest: (bytes) => cas.putSync(bytes).sha256,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }) => {
        if (req.op === 'turn.acquire' && !cancelledDuringAcquire) {
          cancelledDuringAcquire = true;
          // Drain the row right before Kernel commits turn.acquire so Kernel claims [].
          await kClient.request({ op: 'inbox.drain', seqs: [posted.inboxSeq], ownerActorId: 'worker-empty' });
        }
        return await kClient.request(req as Parameters<KernelClient['request']>[0]) as T;
      },
      log: (entry) => { logs.push(entry); },
      env: {},
    });
    t.after(async () => { await dispatcher.stop(); });

    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(dispatches.length, 0, 'remote node must never receive a turn when Kernel claimed zero inbox rows');
    await waitFor(() => {
      const attempt = kdb.raw.prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'worker-empty'`).get() as
        | { status?: string; failure_reason?: string | null }
        | undefined;
      return attempt?.status === 'released' && attempt?.failure_reason === 'no_claimed_inbox';
    }, 3_000, 'turn attempt released with no_claimed_inbox');
    const claimRows = kdb.raw.prepare(`SELECT COUNT(*) AS n FROM turn_attempt_inbox WHERE actor_id = 'worker-empty'`).get() as { n: number };
    assert.equal(Number(claimRows.n), 0);
    assert.ok(logs.some((e) => e.event === 'gateway.node_turn_dispatcher.turn_acquire_empty_claim'));
  });

  it('rebuilds remote-cas manifest strictly from claimedInboxSeqs when one message in a batch is cancelled before turn.acquire', async (t) => {
    const tmp = makeTmpDir('leaf-cas-subset-claim-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, { socketPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await kernel.start();
    const kClient = new KernelClient(socketPath);
    await kClient.connect();
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    t.after(async () => {
      roStore.close();
      await kClient.close();
      await kernel.close();
      kdb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const now = Date.now();
    await kClient.request({ op: 'actor.upsert', actor: { id: 'coord', kind: 'root', name: 'Coord', status: 'idle' } });
    await kClient.request({
      op: 'actor.upsert',
      actor: { id: 'worker-sub', kind: 'worker', parentId: 'coord', name: 'Worker', status: 'idle', model: 'codex', workspace: { kind: 'none' } },
    });
    await kClient.request({ op: 'issue.create', issue: { id: 'I1', num: 1, title: 'Subset claim test' } });
    const pending = await kClient.request<{ inboxSeq: number }>({
      op: 'inbox.post', message: { targetActorId: 'coord', senderId: 'user', kind: 'input', payload: { body: 'Owner brief' } },
    });
    const source = `inbox:coord:${pending.inboxSeq}`;
    const followup = `SURVIVING_FOLLOWUP_PROMPT ![[${source}]]`;
    const createdAt = kdb.raw.prepare('SELECT created_at FROM inbox WHERE seq = ?').get(pending.inboxSeq)!.created_at;
    const ts = new Date(Number(createdAt)).toISOString().slice(5, 16).replace('T', ' ') + 'Z';
    const expanded = `SURVIVING_FOLLOWUP_PROMPT <embed id="${source}" kind="owner" from="user" ts="${ts}">\nOwner brief\n</embed>`;
    const first = await kClient.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        kind: 'delegate',
        senderId: 'coord',
        targetActorId: 'worker-sub',
        refId: 'I1',
        payload: { goal: 'CANCELLED_SECRET_PROMPT', preferredNodeId: 'mac-sub' },
        deliverAt: now,
      },
    });
    const second = await kClient.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        kind: 'message',
        senderId: 'coord',
        targetActorId: 'worker-sub',
        refId: 'I1',
        payload: { body: followup },
        deliverAt: now,
      },
    });

    const node = makeNode('mac-sub', [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }], {
      transportMode: 'remote-cas',
    });
    const { bridge, dispatches } = createMockBridge([node]);
    let drainedFirst = false;

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: roStore,
      putInputManifest: (bytes) => cas.putSync(bytes).sha256,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }) => {
        if (req.op === 'turn.acquire' && !drainedFirst) {
          drainedFirst = true;
          // Cancel/drain the first message right before Kernel executes turn.acquire.
          await kClient.request({ op: 'inbox.drain', seqs: [first.inboxSeq], ownerActorId: 'worker-sub' });
        }
        return await kClient.request(req as Parameters<KernelClient['request']>[0]) as T;
      },
      env: {},
    });
    t.after(async () => { await dispatcher.stop(); });

    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches.length, 1);
    const manifestSha = dispatches[0]!.frame.inputManifestSha256!;
    const manifest = JSON.parse(cas.getSync(manifestSha)!.data.toString('utf8')) as { prompt?: string };
    assert.equal(manifest.prompt, expanded);
    assert.ok(!manifest.prompt?.includes('CANCELLED_SECRET_PROMPT'));
    assert.deepEqual(dispatcher.getActiveActorTurn('worker-sub', true)?.inboxSeqs, [second.inboxSeq]);
    const claimedInDb = kdb.raw
      .prepare(`SELECT inbox_seq FROM turn_attempt_inbox WHERE actor_id = 'worker-sub' ORDER BY inbox_seq`)
      .all()
      .map((r) => Number(r.inbox_seq));
    assert.deepEqual(claimedInDb, [second.inboxSeq]);
  });

  it('end-to-end delayed delegation race: closing issue around deliver_at cancels with zero remote execution while open control executes once', async (t) => {
    const runScenario = async (closeIssueAroundDue: boolean) => {
      const nodeId = closeIssueAroundDue ? 'remote-race-node' : 'remote-ctrl-node';
      const token = 'delayed-delegate-race-token';
      const stack = await startGatewayStack({
        prefix: closeIssueAroundDue ? 'leaf-e2e-race-' : 'leaf-e2e-ctrl-',
        kernelOptions: {
          groupCommitMs: 130,
          idleSweepIntervalMs: 0,
          env: {},
        },
        gatewayOptions: {
          nodeTokens: { [nodeId]: token },
          getNodeDispatchPolicy: () => ({ mode: 'active' }),
          nodeTurnDispatcher: { tickMs: 20, syncPollMs: 10, log: () => {} },
          env: {},
        },
      });
      const kClient = new KernelClient(stack.socketPath);
      let peer: RunningNodeDaemon | undefined;
      t.after(async () => {
        try { await peer?.stop(); } catch { /* ignore */ }
        try { await kClient.close(); } catch { /* ignore */ }
        await stack.cleanup();
      });

      await kClient.connect();
      const executedPrompts: string[] = [];
      const dataDir = path.join(stack.dir, 'node');
      peer = await startNodeDaemon({
        nodeId,
        token,
        url: stack.wsUrl,
        mode: 'remote-cas',
        dataDir,
        env: { HOME: dataDir },
        emitLogs: false,
        connectTimeoutMs: 5_000,
        remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([
          makeFakeDriver('codex', async function* (req) {
            executedPrompts.push(req.prompt);
            yield {
              type: 'completed',
              runtimeId: 'codex',
              text: 'REMOTE_DONE',
              usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 },
              latencyMs: 1,
              timestamp: Date.now(),
            };
          }),
        ]),
      });

      await kClient.request({ op: 'actor.upsert', actor: { id: 'coord', kind: 'root', name: 'Coord', status: 'idle' } });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker',
          kind: 'worker',
          parentId: 'coord',
          name: 'Worker',
          status: 'idle',
          model: 'codex',
          workspace: { kind: 'none' },
        },
      });
      await kClient.request({ op: 'issue.create', issue: { id: 'I1', num: 1, title: 'Scheduled remote task' } });

      const delayMs = closeIssueAroundDue ? 540 : 320;
      const deliverAt = Date.now() + delayMs;
      const promptText = closeIssueAroundDue ? 'MUST_NEVER_EXECUTE_AFTER_CLOSE' : 'CONTROL_MUST_EXECUTE_ONCE';
      const posted = await kClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          kind: 'delegate',
          senderId: 'coord',
          targetActorId: 'worker',
          refId: 'I1',
          payload: { goal: promptText, preferredNodeId: nodeId },
          deliverAt,
        },
      });

      if (closeIssueAroundDue) {
        // Send issue.update(done) ~35ms before deliverAt while groupCommitMs=130 stretches
        // the commit across deliver_at, matching the exact scheduling race window.
        const waitMs = Math.max(0, deliverAt - Date.now() - 35);
        await sleep(waitMs);
        await kClient.request({ op: 'issue.update', issue: { id: 'I1', status: 'done' } });
        // Wait well past deliver_at + groupCommitMs + several dispatcher ticks to prove zero remote execution.
        const remainingWait = Math.max(0, deliverAt + 350 - Date.now());
        await sleep(remainingWait);

        const issueRow = stack.db.raw.prepare(`SELECT status FROM issues WHERE id = 'I1'`).get() as { status: string };
        const inboxRow = stack.db.raw.prepare(`SELECT delivered_at, drained_at, payload FROM inbox WHERE seq = ?`).get(posted.inboxSeq) as {
          delivered_at: number | null;
          drained_at: number | null;
          payload: string;
        };
        const claimCount = stack.db.raw.prepare(`SELECT COUNT(*) AS n FROM turn_attempt_inbox WHERE inbox_seq = ?`).get(posted.inboxSeq) as {
          n: number;
        };
        assert.equal(issueRow.status, 'done');
        assert.equal(inboxRow.delivered_at, null, 'cancelled scheduled delegation must never be marked delivered');
        assert.ok(inboxRow.drained_at !== null, 'cancelled scheduled delegation must be drained');
        assert.equal(JSON.parse(inboxRow.payload).cancelledReason, 'issue_closed');
        assert.equal(Number(claimCount.n), 0, 'Kernel turn_attempt_inbox must have 0 claims');
        assert.deepEqual(executedPrompts, [], 'remote driver must execute 0 times after issue close');
      } else {
        // Control: without issue.update(done), Kernel delivers at deliver_at, remote node claims and completes once.
        await waitFor(() => {
          const attempt = stack.db.raw
            .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'worker' ORDER BY lease_epoch DESC LIMIT 1`)
            .get() as { status?: string } | undefined;
          const inboxRow = stack.db.raw
            .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
            .get(posted.inboxSeq) as { drained_at?: number | null } | undefined;
          return attempt?.status === 'completed' && inboxRow?.drained_at != null;
        }, 8_000, 'control delayed delegation completes once');

        const inboxRow = stack.db.raw.prepare(`SELECT delivered_at, drained_at FROM inbox WHERE seq = ?`).get(posted.inboxSeq) as {
          delivered_at: number | null;
          drained_at: number | null;
        };
        const claims = stack.db.raw
          .prepare(`SELECT inbox_seq, status FROM turn_attempt_inbox WHERE actor_id = 'worker'`)
          .all() as Array<{ inbox_seq: number; status: string }>;
        assert.ok(inboxRow.delivered_at !== null, 'control delayed delegation must be marked delivered by Kernel');
        assert.ok(inboxRow.drained_at !== null, 'control delayed delegation must be drained upon completion');
        assert.deepEqual(claims.map((c) => Number(c.inbox_seq)), [posted.inboxSeq]);
        assert.equal(claims[0]!.status, 'completed');
        assert.equal(executedPrompts.length, 1);
        assert.ok(executedPrompts[0]!.includes(promptText));
      }
    };

    await runScenario(true);
    await runScenario(false);
  });
});
