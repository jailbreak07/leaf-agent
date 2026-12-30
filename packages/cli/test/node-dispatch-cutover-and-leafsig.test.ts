// Consolidated autonomous Control-Plane node dispatch, node cutover & hardening,
// and zero-config local LeafSig bootstrap contracts.

import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { waitForCondition, createDeferred, createTcpProxy } from './helpers/async.ts';
import { makeFastMockProvider, makeWorkerScope as makeScope, makeWorkerScope } from './helpers/stubs.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GatewayServer } from '../../gateway/src/index.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  PolicyStore,
  PolicyError,
  buildPolicyPatchFromPath,
  resolveNodeDispatchPolicy,
  validatePolicyDocument,
  resolveIpcEndpoint,
} from '../../platform/src/index.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { runTurnLoop } from '../../runner/src/runner-loop.ts';
import {
  BoundaryClient,
  DefaultFirstEnabledPolicy,
  ReadOnlyLocalStore,
  RuntimeRegistry,
  type RuntimeProfile,
  StickyWeightedRendezvousPolicy,
  createHostTurnExecutor,
} from '../../runner/src/index.ts';
import { startNodeDaemon, resolveLocalPaths, type TurnTransportAdapter } from '../src/node-daemon.ts';
import { startRunnerLoop, computeActorInboxWaitMs, evaluateRunnerFallbackEligibility } from '../src/runner-daemon.ts';
import { spawnSync, spawn } from 'node:child_process';
import net from 'node:net';
import {
  assertProtocolHygiene,
  computeSha256,
  createGatewayNodeWssBridge,
  runNodeCli,
  type NodeCliConnectParams,
  type RemoteBlobSyncAdapter,
  type TurnCompleteFrame,
  LeafNodeClient,
  type TurnAssignFrame,
  CasHttpBlobSyncAdapter,
  ControlPlaneWssServer,
  LazyKernelUdsRpcClient,
  LocalCasBlobStore,
  SAFE_LEAF_NODE_ID_RE,
  generateNodeEd25519Keypair,
  verifyLeafSigRequest,
} from '../../node/src/index.ts';
import { runCli } from '../src/leaf.ts';
import { makeTmpDir } from './helpers/tmp.ts';
import { captureStdio } from './helpers/stdio.ts';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startGateway } from '../../gateway/src/server.ts';
import { LOCAL_NODE_IDENTITY_FILENAME, bootstrapLocalNodeIdentity, normalizeCandidateNodeId } from '../src/node-local-identity.ts';

interface TurnExecutionRecord {
  readonly executor: 'node' | 'runner';
  readonly actorId: string;
  readonly startedAt: number;
  readonly completedAt: number;
  readonly drainedCount: number;
}

describe('Full-stack autonomous Control-Plane node turn dispatch E2E', () => {
  it('1. proves all 4 rollout stages live (shadow -> canary -> active -> node disconnect hot-fallback) with ZERO manual dispatchTurn calls', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3519-s3-e2e-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const policyFilePath = path.join(dir, 'policy.json');
    fs.mkdirSync(tracesDir, { recursive: true });

    const FALLBACK_DELAY_MS = 1_200;
    const nodeSecret = 'tok-autonomous-node-e2e';
    const policyStore = new PolicyStore({ policyFilePath, env: {} });
    policyStore.update(
      { runtimePolicy: { nodeDispatch: { mode: 'shadow', fallbackDelayMs: FALLBACK_DELAY_MS, canaryActorKinds: ['worker'] } } },
      { actorId: 'root' },
    );

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath, tracesDir, policyFilePath, groupCommitMs: 1, walCheckpointIntervalMs: 0, idleSweepIntervalMs: 0, env: {}, authToken: null,
    });
    await kernel.start();

    const gateway = new GatewayServer({
      stateDbPath: dbPath, tracesDir, socketPath, policyFilePath, host: '127.0.0.1', port: 0,
      buildId: 'test-i3519-s3-e2e', requireAuth: false, autoDiscoverPlugins: false, ssePollMs: 50, sseHeartbeatMs: 5_000,
      nodeTokens: { 'node-auto-1': nodeSecret }, env: {},
    });
    const addr = await gateway.start();
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;
    const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await adminClient.connect();
    const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const executions: TurnExecutionRecord[] = [];
    const fallbackEvents: Array<Record<string, unknown>> = [];
    let nodeDaemon: Awaited<ReturnType<typeof startNodeDaemon>> | null = null;
    let runnerDaemon: Awaited<ReturnType<typeof startRunnerLoop>> | null = null;

    const postMsg = async (targetActorId: string, text: string) => {
      await adminClient.request({
        op: 'inbox.post',
        message: { targetActorId, senderId: 'user', kind: 'user_msg', readUrgency: 'now', payload: { text } },
      });
    };

    try {
      await adminClient.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: dir } });
      await adminClient.request({ op: 'actor.upsert', actor: { id: 'worker-1', kind: 'worker', name: 'Worker 1', status: 'idle', workDir: dir } });

      nodeDaemon = await startNodeDaemon({
        nodeId: 'node-auto-1', url: wsUrl, token: nodeSecret, mode: 'local', placement: 'server',
        dbPath, tracesDir, socketPath, policyFilePath,
        runtimes: [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        explicitAgents: true, provider: makeFastMockProvider('node'),
        runTurn: async (cfg) => {
          const startedAt = Date.now();
          const summary = await runFixtureTurn(cfg);
          if (summary.status === 'completed' && summary.drainedInboxSeqs.length > 0) {
            executions.push({ executor: 'node', actorId: cfg.actorId, startedAt, completedAt: Date.now(), drainedCount: summary.drainedInboxSeqs.length });
          }
          return summary;
        },
        emitLogs: false, env: { ...cleanCtxTestEnv(), LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock' },
      });

      const runnerPolicyModes: string[] = [];
      runnerDaemon = await startRunnerLoop({
        dbPath, tracesDir, socketPath, runnerId: 'runner-e2e-1', policyFilePath, fallbackDelayMs: FALLBACK_DELAY_MS,
        autoDispatch: true, pollMs: 25, provider: makeFastMockProvider('runner'),
        onEvent: (ev) => {
          if (ev.event === 'runner.node_fallback_claim') fallbackEvents.push(ev);
          if (ev.event === 'runner.policy.reloaded' && ev.field === 'runtimePolicy.nodeDispatch') {
            const nextMode = (ev.next as { mode?: string } | undefined)?.mode;
            if (nextMode) runnerPolicyModes.push(nextMode);
          }
        },
        runTurn: async (cfg) => {
          const startedAt = Date.now();
          const summary = await runFixtureTurn(cfg);
          if (summary.status === 'completed' && summary.drainedInboxSeqs.length > 0) {
            executions.push({ executor: 'runner', actorId: cfg.actorId, startedAt, completedAt: Date.now(), drainedCount: summary.drainedInboxSeqs.length });
          }
          return summary;
        },
        emitLogs: false, env: { ...cleanCtxTestEnv(), LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock' },
      });

      // Stage (a): shadow -> NodeDaemon online (nodes=1), RunnerDaemon runs immediately, NodeDaemon runs 0
      const nodeList = await adminClient.request<{ nodes: Array<{ nodeId: string }>; summary: { onlineNodes: number } }>({ op: 'node.list' });
      assert.equal(nodeList.nodes.length, 1);
      assert.equal(nodeList.summary.onlineNodes, 1);

      const shadowStart = Date.now();
      await postMsg('root', 'shadow-root-msg');
      await postMsg('worker-1', 'shadow-worker-msg');
      await waitForCondition(() => executions.length >= 2, 4_000, 15);
      await waitForCondition(
        () =>
          roStore.inbox.peek('root', 10).every((m) => m.readUrgency === 'next') &&
          roStore.inbox.peek('worker-1', 10).every((m) => m.readUrgency === 'next'),
        2_000,
        15,
      );
      assert.equal(executions.filter((e) => e.executor === 'node').length, 0);
      const shadowRunnerExecs = executions.filter((e) => e.executor === 'runner');
      assert.ok(
        shadowRunnerExecs.length >= 2 && shadowRunnerExecs.length <= 3,
        `expected 2-3 runner executions in shadow stage, got ${shadowRunnerExecs.length}`,
      );
      assert.ok(shadowRunnerExecs.some((e) => e.actorId === 'root'));
      assert.ok(shadowRunnerExecs.some((e) => e.actorId === 'worker-1'));
      assert.ok(executions.every((e) => e.completedAt - shadowStart < FALLBACK_DELAY_MS));
      assert.equal(gateway.nodeTurnDispatcher.getMetrics().dispatchedCount, 0);

      // Stage (b): canary (worker -> NodeDaemon <1200ms, root -> RunnerDaemon immediately)
      policyStore.update({ runtimePolicy: { nodeDispatch: { mode: 'canary', fallbackDelayMs: FALLBACK_DELAY_MS, canaryActorKinds: ['worker'] } } }, { actorId: 'root' });
      await waitForCondition(
        () =>
          runnerPolicyModes.includes('canary') &&
          gateway.config.policyStore?.getSnapshot().policy.runtimePolicy?.nodeDispatch?.mode === 'canary',
        3_000,
        15,
      );

      const beforeCanary = executions.length;
      const canaryPostAt = Date.now();
      await postMsg('worker-1', 'canary-worker-msg');
      await postMsg('root', 'canary-root-msg');
      await waitForCondition(() => executions.length >= beforeCanary + 2, 4_000, 15);

      const canaryExecs = executions.slice(beforeCanary);
      const canaryWorker = canaryExecs.find((e) => e.actorId === 'worker-1');
      const canaryRoot = canaryExecs.find((e) => e.actorId === 'root');
      assert.equal(canaryWorker?.executor, 'node');
      assert.ok(canaryWorker!.completedAt - canaryPostAt < FALLBACK_DELAY_MS);
      assert.equal(canaryRoot?.executor, 'runner');
      assert.ok(canaryRoot!.completedAt - canaryPostAt < FALLBACK_DELAY_MS);

      // Stage (c): active -> BOTH root and worker autonomously execute on NodeDaemon
      policyStore.update({ runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: FALLBACK_DELAY_MS } } }, { actorId: 'root' });
      await waitForCondition(
        () =>
          runnerPolicyModes.includes('active') &&
          gateway.config.policyStore?.getSnapshot().policy.runtimePolicy?.nodeDispatch?.mode === 'active',
        3_000,
        15,
      );

      const beforeActive = executions.length;
      const activePostAt = Date.now();
      await postMsg('root', 'active-root-msg');
      await postMsg('worker-1', 'active-worker-msg');
      await waitForCondition(() => executions.length >= beforeActive + 2, 4_000, 15);

      const activeExecs = executions.slice(beforeActive);
      assert.equal(activeExecs.find((e) => e.actorId === 'root')?.executor, 'node');
      assert.equal(activeExecs.find((e) => e.actorId === 'worker-1')?.executor, 'node');
      assert.ok(activeExecs.every((e) => e.completedAt - activePostAt < FALLBACK_DELAY_MS));
      assert.equal(fallbackEvents.length, 0);

      // Stage (d): disconnect NodeDaemon while active -> RunnerDaemon hot-fallback claims root after ~1200ms
      await nodeDaemon.stop('test_disconnect');
      nodeDaemon = null;
      await waitForCondition(() => gateway.nodeBridge.connectedNodeIds().length === 0, 2_000, 15);

      const beforeFallback = executions.length;
      const fallbackPostAt = Date.now();
      await postMsg('root', 'active-fallback-root-msg');
      await waitForCondition(() => executions.length >= beforeFallback + 1, 5_000, 20);
      const fbExec = executions[beforeFallback]!;
      assert.equal(fbExec.actorId, 'root');
      assert.equal(fbExec.executor, 'runner');
      assert.ok(fbExec.startedAt - fallbackPostAt >= FALLBACK_DELAY_MS - 150);
      assert.ok(fallbackEvents.some((e) => e.actorId === 'root' && e.nodeDispatchMode === 'active'));
    } finally {
      await nodeDaemon?.stop('test_cleanup').catch(() => {});
      await runnerDaemon?.stop('test_cleanup').catch(() => {});
      roStore.close();
      await adminClient.close().catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. B1 + B2 + E2E: dispatches agy-cli/gemini-4-neon (modelMap), bare, vendor, and settings-overridden actors on real RuntimeRegistry (agy+codex, NO default), blocks quarantined actor with 0 dispatches, and backs off no-progress actor', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3519-s3-b1b2-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const policyFilePath = path.join(dir, 'policy.json');
    const settingsPath = path.join(dir, 'settings.json');
    const seedAgy = path.join(dir, 'seed-agy');
    const seedCodex = path.join(dir, 'seed-codex');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(seedAgy, { recursive: true });
    fs.mkdirSync(seedCodex, { recursive: true });
    fs.writeFileSync(settingsPath, `${JSON.stringify({ actorRuntimes: { 'w-settings-codex': 'codex-cli' } })}\n`, 'utf8');

    const nodeSecret = 'tok-runtime-reg-e2e';
    const policyStore = new PolicyStore({ policyFilePath, env: {} });
    policyStore.update(
      {
        modelMap: { 'agy-cli/gemini-4-neon': 'agy-cli/gemini-4-carbon-high' },
        runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000 } },
      },
      { actorId: 'root' },
    );

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath, tracesDir, policyFilePath, groupCommitMs: 1, walCheckpointIntervalMs: 0, idleSweepIntervalMs: 0, env: {}, authToken: null,
    });
    await kernel.start();

    const gateway = new GatewayServer({
      stateDbPath: dbPath, tracesDir, socketPath, policyFilePath, settingsPath, host: '127.0.0.1', port: 0,
      buildId: 'test-i3519-s3-b1b2', requireAuth: false, autoDiscoverPlugins: false, ssePollMs: 50, sseHeartbeatMs: 5_000,
      nodeTokens: { 'node-reg-1': nodeSecret }, env: {},
    });
    const addr = await gateway.start();
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;
    const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await adminClient.connect();

    const profiles: RuntimeProfile[] = [
      { id: 'agy-1', agentType: 'agy', enabled: true, seedHomeDir: seedAgy, upstreamProxyUrl: 'http://127.0.0.1:18101', maxConcurrency: 2, weight: 1 },
      { id: 'codex-1', agentType: 'codex', enabled: true, seedHomeDir: seedCodex, upstreamProxyUrl: 'http://127.0.0.1:18102', maxConcurrency: 4, weight: 1 },
    ];
    const registry = new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy(), dataDir: dir });

    const assignedByActor = new Map<string, { agentType: string; count: number }>();
    const drainedActors = new Set<string>();
    let nodeDaemon: Awaited<ReturnType<typeof startNodeDaemon>> | null = null;

    try {
      for (const actor of [
        { id: 'w-mapped', kind: 'worker' as const, name: 'Mapped', model: 'agy-cli/gemini-4-neon' },
        { id: 'w-bare', kind: 'worker' as const, name: 'Bare', model: 'gemini-4-neon' },
        { id: 'w-vendor', kind: 'worker' as const, name: 'Vendor', model: 'google/gemini-4-neon' },
        { id: 'w-settings-codex', kind: 'worker' as const, name: 'SettingsCodex', model: 'gemini-4-neon' },
        { id: 'w-quarantined', kind: 'worker' as const, name: 'Quarantined', model: 'gemini-4-neon' },
        { id: 'w-noprogress', kind: 'worker' as const, name: 'NoProgress', model: 'gemini-4-neon' },
      ]) {
        await adminClient.request({ op: 'actor.upsert', actor: { ...actor, status: 'idle', workDir: dir } });
      }

      nodeDaemon = await startNodeDaemon({
        nodeId: 'node-reg-1', url: wsUrl, token: nodeSecret, mode: 'local', placement: 'server',
        dbPath, tracesDir, socketPath, policyFilePath, runtimeRegistry: registry, explicitAgents: false,
        provider: makeFastMockProvider('reg-node'),
        onEvent: (ev) => {
          if (ev.event === 'node.turn.start' && typeof ev.actorId === 'string' && typeof ev.agentType === 'string') {
            const prev = assignedByActor.get(ev.actorId);
            assignedByActor.set(ev.actorId, { agentType: ev.agentType, count: (prev?.count ?? 0) + 1 });
          }
        },
        runTurn: async (cfg) => {
          if (cfg.actorId === 'w-noprogress') {
            return {
              status: 'completed', actorId: cfg.actorId, sessionId: cfg.sessionId, turnId: cfg.turnId ?? 't-np',
              stepsCompleted: 0, drainedInboxSeqs: [], readTraceBodies: {}, sealedCalls: 0,
              storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 },
              ipcSent: {}, committedSeq: 0,
            };
          }
          const summary = await runFixtureTurn(cfg);
          if (summary.status === 'completed' && summary.drainedInboxSeqs.length > 0) drainedActors.add(cfg.actorId);
          return summary;
        },
        emitLogs: false, env: { ...cleanCtxTestEnv(), LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock', LEAF_TEST_FORCE_DRIVER: 'mock' },
      });

      // Confirm RuntimeRegistry advertises ONLY 'agy' and 'codex' (NO 'default')
      const advertisedTypes = nodeDaemon.getRuntimes().map((r) => r.agentType).sort();
      assert.deepEqual(advertisedTypes, ['agy', 'codex']);

      for (const actorId of ['w-mapped', 'w-bare', 'w-vendor', 'w-settings-codex']) {
        await adminClient.request({
          op: 'inbox.post',
          message: { targetActorId: actorId, senderId: 'user', kind: 'user_msg', readUrgency: 'now', payload: { text: `ping:${actorId}` } },
        });
      }
      await waitForCondition(() => drainedActors.size >= 4, 5_000, 20);
      assert.equal(assignedByActor.get('w-mapped')?.agentType, 'agy');
      assert.equal(assignedByActor.get('w-bare')?.agentType, 'agy');
      assert.equal(assignedByActor.get('w-vendor')?.agentType, 'agy');
      assert.equal(assignedByActor.get('w-settings-codex')?.agentType, 'codex', 'R2-NB2: settings.json actorRuntimes must route to codex');

      // B1: Quarantine actor in real Kernel -> MUST NEVER be dispatched over /ws/node (0 dispatches!)
      await adminClient.request({ op: 'actor.quarantine', actorId: 'w-quarantined', reason: 'test_quarantine', backoffMs: 10_000 });
      await adminClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-quarantined', senderId: 'user', kind: 'user_msg', readUrgency: 'now', payload: { text: 'must-not-dispatch' } },
      });
      // Independently exercise no-progress exponential actor backoff on an UNQUARANTINED actor
      await adminClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-noprogress', senderId: 'user', kind: 'user_msg', readUrgency: 'now', payload: { text: 'no-progress-backoff' } },
      });
      await new Promise((r) => setTimeout(r, 450));
      const qCount = assignedByActor.get('w-quarantined')?.count ?? 0;
      const npCount = assignedByActor.get('w-noprogress')?.count ?? 0;
      assert.equal(qCount, 0, `R2-B1: Quarantined actor must have 0 WSS dispatches while quarantined in Kernel, got ${qCount}`);
      assert.ok(npCount >= 1 && npCount <= 3, `No-progress unquarantined actor must back off exponentially (1..3 attempts in 450ms), got ${npCount}`);
    } finally {
      await nodeDaemon?.stop('test_cleanup').catch(() => {});
      await adminClient.close().catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

async function startRealControlStack(opts: {
  activeDispatch?: boolean;
  nodeTokens: Record<string, string>;
  onTurnComplete?: (f: TurnCompleteFrame) => void;
}) {
  const dir = makeTmpDir('leaf-i3519-s2-');
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const socketPath = path.join(dir, 'kernel.sock');
  const policyFilePath = path.join(dir, 'policy.json');
  fs.mkdirSync(tracesDir, { recursive: true });

  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, {
    socketPath,
    tracesDir,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
    idleSweepIntervalMs: 0,
    env: {},
    authToken: null,
  });
  await kernel.start();

  const completions: TurnCompleteFrame[] = [];
  const nodeBridge = createGatewayNodeWssBridge({
    env: {},
    nodeTokens: opts.nodeTokens,
    kernelSocketPath: socketPath,
    onTurnComplete: (f) => {
      completions.push(f);
      opts.onTurnComplete?.(f);
    },
  });

  const gateway = new GatewayServer({
    stateDbPath: dbPath,
    tracesDir,
    socketPath,
    host: '127.0.0.1',
    port: 0,
    buildId: 'test-i3519-s2',
    requireAuth: false,
    autoDiscoverPlugins: false,
    ssePollMs: 50,
    sseHeartbeatMs: 5000,
    env: {},
    ...(opts.activeDispatch ? { getNodeDispatchPolicy: () => ({ mode: 'active' as const }) } : {}),
    nodeBridge,
  });
  const addr = await gateway.start();
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;

  const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
  await adminClient.connect();

  return {
    dir,
    db,
    dbPath,
    tracesDir,
    socketPath,
    policyFilePath,
    kernel,
    gateway,
    nodeBridge,
    completions,
    addr,
    wsUrl,
    adminClient,
    async close() {
      await adminClient.close().catch(() => {});
      await gateway.close().catch(() => {});
      await nodeBridge.close().catch(() => {});
      await kernel.close().catch(() => {});
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('leaf node connect + RuntimeRegistry dynamic heartbeat + HostTurnExecutor + Stage 3 hot fallback', () => {
  it('1. validates policy runtimePolicy.nodeDispatch closed schema (mode, fallbackDelayMs, canaryActorKinds) & backward compatibility', () => {
    // Old policy.json without nodeDispatch remains 100% compatible and defaults to mode='off'
    const legacyDoc = validatePolicyDocument({ schemaVersion: 1, runnerMaxConcurrency: 8 });
    const legacyResolved = resolveNodeDispatchPolicy(legacyDoc, { env: {} });
    assert.equal(legacyResolved.mode, 'off');
    assert.equal(legacyResolved.fallbackDelayMs, 5_000);
    assert.deepEqual(legacyResolved.canaryActorKinds, ['worker']);

    // Env LEAF_RUNNER_FALLBACK_DELAY_MS applies when policy omits fallbackDelayMs
    const fromEnv = resolveNodeDispatchPolicy(legacyDoc, {
      env: { LEAF_RUNNER_FALLBACK_DELAY_MS: '2500' },
    });
    assert.equal(fromEnv.fallbackDelayMs, 2500);

    // Valid full nodeDispatch config for all 4 modes
    for (const mode of ['off', 'shadow', 'canary', 'active'] as const) {
      const doc = validatePolicyDocument({
        schemaVersion: 1,
        runtimePolicy: {
          nodeDispatch: { mode, fallbackDelayMs: 4000, canaryActorKinds: ['worker', 'command'] },
        },
      });
      const res = resolveNodeDispatchPolicy(doc, { env: { LEAF_RUNNER_FALLBACK_DELAY_MS: '9000' } });
      assert.equal(res.mode, mode);
      assert.equal(res.fallbackDelayMs, 4000); // policy takes precedence over env
      assert.deepEqual(res.canaryActorKinds, ['worker', 'command']);
    }

    // Fail-closed on invalid values & unknown keys (additionalProperties: false)
    assert.throws(
      () =>
        validatePolicyDocument({
          schemaVersion: 1,
          runtimePolicy: { nodeDispatch: { mode: 'turbo' as 'active' } },
        }),
      (err) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
    assert.throws(
      () =>
        validatePolicyDocument({
          schemaVersion: 1,
          runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: -1 } },
        }),
      (err) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
    assert.throws(
      () =>
        validatePolicyDocument({
          schemaVersion: 1,
          runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 999_999 } },
        }),
      (err) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
    assert.throws(
      () =>
        validatePolicyDocument({
          schemaVersion: 1,
          runtimePolicy: { nodeDispatch: { mode: 'canary', canaryActorKinds: [] } },
        }),
      (err) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
    assert.throws(
      () =>
        validatePolicyDocument({
          schemaVersion: 1,
          runtimePolicy: { nodeDispatch: { mode: 'active', rogueKey: true } as unknown as Record<string, unknown> },
        }),
      (err) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
  });

  it('2. validates leaf node CLI flags (--mode, --url, --token-file, --node-id, --placement), fail-closed unknown flags, and leaf.ts DI wiring', async () => {
    const dir = makeTmpDir('leaf-node-cli-');
    const tokenFile = path.join(dir, 'node.token');
    const emptyTokenFile = path.join(dir, 'empty.token');
    fs.writeFileSync(tokenFile, '  tok-from-file-secret\n', { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(emptyTokenFile, '   \n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      fs.chmodSync(tokenFile, 0o600);
      fs.chmodSync(emptyTokenFile, 0o600);
    }

    const captureCli = async (fn: () => Promise<number>) => {
      let stdout = '';
      let stderr = '';
      const origOut = process.stdout.write.bind(process.stdout);
      const origErr = process.stderr.write.bind(process.stderr);
      process.stdout.write = ((c: string | Uint8Array) => {
        stdout += typeof c === 'string' ? c : Buffer.from(c).toString('utf8');
        return true;
      }) as typeof process.stdout.write;
      process.stderr.write = ((c: string | Uint8Array) => {
        stderr += typeof c === 'string' ? c : Buffer.from(c).toString('utf8');
        return true;
      }) as typeof process.stderr.write;
      try {
        return { code: await fn(), stdout, stderr };
      } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      }
    };

    try {
      // DI connectRuntime receives parsed --mode remote-cas, --token-file, --placement desktop, --node-id, --agent
      const capturedParams: { value: NodeCliConnectParams | null } = { value: null };
      const ok = await captureCli(() =>
        runNodeCli(
          [
            'connect',
            '--mode',
            'remote-cas',
            '--url',
            'wss://example.invalid/ws/node',
            '--token-file',
            tokenFile,
            '--node-id',
            'mac-studio-01',
            '--placement',
            'desktop',
            '--agent',
            'agy-cli:4',
            '--json',
          ],
          {
            env: {},
            connectRuntime: async (params) => {
              capturedParams.value = params;
              return 0;
            },
          },
        ),
      );
      assert.equal(ok.code, 0, ok.stderr);
      assert.ok(capturedParams.value);
      assert.equal(capturedParams.value.nodeId, 'mac-studio-01');
      assert.equal(capturedParams.value.url, 'wss://example.invalid/ws/node');
      assert.equal(capturedParams.value.token, 'tok-from-file-secret');
      assert.equal(capturedParams.value.mode, 'remote-cas');
      assert.equal(capturedParams.value.transportMode, 'remote-cas');
      assert.equal(capturedParams.value.placement, 'desktop');
      assert.equal(capturedParams.value.explicitAgents, true);
      assert.equal(capturedParams.value.runtimes[0]?.agentType, 'agy-cli');
      assert.equal(capturedParams.value.runtimes[0]?.maxConcurrency, 4);

      // Fail-closed on unknown flags, bad mode, bad placement, non-ws URL, missing/empty token-file, extra positional
      for (const badArgs of [
        ['connect', '--url', 'ws://127.0.0.1:8790/ws/node', '--unknown-flag', '1'],
        ['connect', '--url', 'ws://127.0.0.1:8790/ws/node', '--mode', 'quantum'],
        ['connect', '--url', 'ws://127.0.0.1:8790/ws/node', '--placement', 'mars'],
        ['connect', '--url', 'https://127.0.0.1:8790/ws/node'],
        ['connect', '--url', 'ws://127.0.0.1:8790/ws/node', '--token-file', path.join(dir, 'nope.token')],
        ['connect', '--url', 'ws://127.0.0.1:8790/ws/node', '--token-file', emptyTokenFile],
        ['connect', 'extra-pos', '--url', 'ws://127.0.0.1:8790/ws/node'],
      ]) {
        const res = await captureCli(() => runNodeCli(badArgs, { env: {} }));
        assert.equal(res.code, 2, `Expected exit 2 for ${badArgs.join(' ')}, got ${res.code}`);
      }

      // `leaf.ts` wires `leaf node info` cleanly without crashing and rejects missing --url on connect
      const leafInfo = await captureCli(() =>
        runCli(['node', 'info', '--node-id', 'leaf-wired-1', '--mode', 'local', '--json']),
      );
      assert.equal(leafInfo.code, 0, leafInfo.stderr);
      const infoJson = JSON.parse(leafInfo.stdout.trim()) as Record<string, unknown>;
      assert.equal(infoJson.nodeId, 'leaf-wired-1');
      assert.equal(infoJson.transportMode, 'local-fs');
      assert.equal(infoJson.placement, 'server');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. E2E startNodeDaemon + RuntimeRegistry dynamic capabilities + <50ms 429/403/shift/drain heartbeat + TurnAssign -> HostTurnExecutor execution', async () => {
    const secret = 'tok-node-live-e2e';
    const stack = await startRealControlStack({ nodeTokens: { 'node-host01': secret } });
    const seedDirA = path.join(stack.dir, 'seed-a');
    const seedDirB = path.join(stack.dir, 'seed-b');
    fs.mkdirSync(seedDirA, { recursive: true });
    fs.mkdirSync(seedDirB, { recursive: true });

    const profiles: RuntimeProfile[] = [
      {
        id: 'agy-a',
        agentType: 'agy',
        enabled: true,
        seedHomeDir: seedDirA,
        upstreamProxyUrl: 'http://127.0.0.1:18081',
        maxConcurrency: 2,
        weight: 1,
      },
      {
        id: 'agy-b',
        agentType: 'agy',
        enabled: true,
        seedHomeDir: seedDirB,
        upstreamProxyUrl: 'http://127.0.0.1:18082',
        maxConcurrency: 2,
        weight: 1,
      },
    ];
    const registry = new RuntimeRegistry({
      profiles,
      policy: new DefaultFirstEnabledPolicy(),
      dataDir: stack.dir,
    });

    // Seed an actor & pending inbox message in real Kernel for HostTurnExecutor to execute
    await stack.adminClient.request({
      op: 'actor.upsert',
      actor: { id: 'actor-node-1', kind: 'worker', name: 'Node Worker 1', status: 'idle', workDir: stack.dir },
    });
    await stack.adminClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'actor-node-1',
        senderId: 'user',
        kind: 'user_msg',
        readUrgency: 'now',
        payload: { text: 'hello via leaf node connect' },
      },
    });

    const completions: TurnCompleteFrame[] = [];
    const completeDeferred = createDeferred<TurnCompleteFrame>();
    stack.gateway.nodeBridge.wssServer.leaseMachine.onTransition(() => {});

    const daemon = await startNodeDaemon({
      nodeId: 'node-host01',
      url: stack.wsUrl,
      token: secret,
      mode: 'local',
      placement: 'server',
      dbPath: stack.dbPath,
      tracesDir: stack.tracesDir,
      socketPath: stack.socketPath,
      policyFilePath: stack.policyFilePath,
      runtimeRegistry: registry,
      heartbeatIntervalMs: 60_000, // large periodic interval proves immediate <50ms push!
      emitLogs: false,
      env: cleanCtxTestEnv({ LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock' }),
    });

    try {
      // Verify registered in Kernel NodeRegistry with protocol hygiene (zero proxy/account/quota fields)
      const listRes = await stack.adminClient.request<{ nodes: Array<Record<string, unknown>> }>({
        op: 'node.list',
      });
      const nodeRow = listRes.nodes.find((n) => n.nodeId === 'node-host01');
      assert.ok(nodeRow, 'node-host01 must be registered in Kernel NodeRegistry');
      assertProtocolHygiene(nodeRow, 'kernel.node_row');
      const rtList = nodeRow.runtimes as Array<{ agentType: string; maxConcurrency: number; availableConcurrency: number; health: string }>;
      assert.equal(rtList[0]?.agentType, 'agy');
      assert.equal(rtList[0]?.maxConcurrency, 4);
      assert.equal(rtList[0]?.availableConcurrency, 4);
      assert.equal(rtList[0]?.health, 'healthy');

      // 3a. 429 rate-limit on agy-a -> <50ms immediate heartbeat push updates Kernel availableConcurrency 4 -> 2 (degraded)
      const t429Start = performance.now();
      registry.recordRateLimit429('agy-a', { reason: 'rate_limited_429' });
      await waitForCondition(async () => {
        const cur = await stack.adminClient.request<{ nodes: Array<{ nodeId: string; runtimes: Array<{ availableConcurrency: number; health: string }> }> }>({
          op: 'node.list',
        });
        const r = cur.nodes.find((n) => n.nodeId === 'node-host01')?.runtimes[0];
        return r?.availableConcurrency === 2 && r?.health === 'degraded';
      }, 2_000, 5);
      const t429Elapsed = performance.now() - t429Start;
      assert.ok(t429Elapsed < 500, `429 heartbeat propagation should be fast (<500ms CI budget), got ${t429Elapsed.toFixed(1)}ms`);

      // 3b. 403 fatal halt on agy-a -> maxConcurrency drops 4 -> 2 immediately
      registry.recordAccountFatal403('agy-a', { reason: 'account_suspended_test' });
      await waitForCondition(async () => {
        const cur = await stack.adminClient.request<{ nodes: Array<{ nodeId: string; runtimes: Array<{ maxConcurrency: number; availableConcurrency: number }> }> }>({
          op: 'node.list',
        });
        const r = cur.nodes.find((n) => n.nodeId === 'node-host01')?.runtimes[0];
        return r?.maxConcurrency === 2 && r?.availableConcurrency === 2;
      }, 2_000, 5);

      // 3c. Policy/shift change via setPolicy triggers immediate heartbeat push
      registry.setPolicy(new StickyWeightedRendezvousPolicy());
      const hbStart = performance.now();
      const acked = await daemon.triggerHeartbeat('online');
      const hbMs = performance.now() - hbStart;
      assert.equal(acked, true);
      assert.ok(hbMs < 250, `Expected immediate sendHeartbeatNow <250ms CI budget, got ${hbMs.toFixed(2)}ms`);

      // 3d. Dispatch real TurnAssign -> LocalFsTurnTransportAdapter -> HostTurnExecutor -> runTurnLoop -> TurnComplete
      const onCompleteOrig = stack.gateway.nodeBridge.wssServer;
      assert.ok(onCompleteOrig);
      const leaseDone = waitForCondition(
        () => stack.gateway.nodeBridge.getTurnLease('turn-e2e-1')?.state === 'completed',
        5_000,
        15,
      );
      const dispatched = stack.gateway.nodeBridge.dispatchTurn('node-host01', {
        turnId: 'turn-e2e-1',
        agentType: 'agy',
        actorId: 'actor-node-1',
        actionScope: makeScope('execute real turn via HostTurnExecutor'),
      });
      assert.equal(dispatched.ok, true);
      await leaseDone;

      const lease = stack.gateway.nodeBridge.getTurnLease('turn-e2e-1');
      assert.equal(lease?.state, 'completed');
      assert.equal(lease?.outcome, 'ok');
      const completeFrame = stack.completions.find((c) => c.turnId === 'turn-e2e-1');
      assert.ok(completeFrame?.outputSha256 && /^[0-9a-f]{64}$/.test(completeFrame.outputSha256));

      // Verify Kernel actor actually drained its inbox!
      const roStore = new ReadOnlyLocalStore({ dbPath: stack.dbPath, tracesDir: stack.tracesDir });
      try {
        assert.equal(roStore.inbox.peek('actor-node-1', 10).length, 0, 'HostTurnExecutor must have drained actor inbox via real runTurnLoop');
      } finally {
        roStore.close();
      }

      // 3e. Explicit draining heartbeat propagates <50ms
      const drainStart = performance.now();
      const drainAcked = await daemon.triggerHeartbeat('draining', 'stage1_drain_test');
      const drainMs = performance.now() - drainStart;
      assert.equal(drainAcked, true);
      assert.ok(drainMs < 50, `Expected draining heartbeat <50ms, got ${drainMs.toFixed(2)}ms`);
      assert.equal(daemon.client.isDraining(), true);

      void completions;
      void completeDeferred;
    } finally {
      await daemon.stop('test_done');
      await stack.close();
    }
  });

  it('repeated service node SIGTERM/SIGINT through WSS leaves the original input runnable', { timeout: 20000 }, async t => {
    const nodeId = 'node-shutdown';
    const actorId = 'shutdown-worker';
    const stack = await startRealControlStack({ nodeTokens: { [nodeId]: 'tok-stop' }, activeDispatch: true });
    t.after(() => stack.close());
    await stack.adminClient.upsertActor({ id: 'root', kind: 'root', name: 'Root', status: 'idle' });
    await stack.adminClient.upsertActor({ id: actorId, kind: 'worker', name: actorId, status: 'idle', workDir: stack.dir });
    const msg = await stack.adminClient.postInbox({
      targetActorId: actorId, senderId: 'user', kind: 'user_message', payload: { text: 'continue across upgrades' },
    });
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGTERM']) {
      const started = createDeferred<void>();
      const result = createDeferred<Awaited<ReturnType<typeof runTurnLoop>>>();
      const daemon = await startNodeDaemon({
        nodeId, url: stack.wsUrl, token: 'tok-stop', mode: 'local', placement: 'server',
        dbPath: stack.dbPath, tracesDir: stack.tracesDir, socketPath: stack.socketPath,
        drainGraceMs: 0, abortGraceMs: 2000, explicitAgents: true, emitLogs: false,
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        env: cleanCtxTestEnv({ LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock' }),
        runTurn: async cfg => {
          const summary = await runFixtureTurn({
            ...cfg, runtimeMode: 'api', retryBackoffMs: [5000],
            provider: {
              kind: 'openai',
              generate: async (_, abortSignal) => {
                started.resolve();
                return new Promise<never>((_, reject) => {
                  const abort = () => reject(new DOMException('aborted', 'AbortError'));
                  if (abortSignal?.aborted) abort();
                  else abortSignal?.addEventListener('abort', abort, { once: true });
                });
              },
            },
          });
          result.resolve(summary);
          return summary;
        },
      });
      try {
        stack.gateway.nodeTurnDispatcher.wake();
        await Promise.race([started.promise, result.promise.then(s => assert.fail(`Early exit: ${s.reason}`))]);
      } finally {
        await daemon.stop(signal);
      }
      const summary = await result.promise;
      assert.equal(summary.reason, `node_${signal.toLowerCase()}`);
      assert.equal(summary.retryAfterMs, undefined);
      assert.equal(summary.quarantinedBackoffMs, undefined);
      assert.deepEqual(summary.drainedInboxSeqs, []);
      assert.equal(stack.db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(msg.inboxSeq)?.drained_at, null);
    }
    const db = stack.db.raw;
    assert.deepEqual(db.prepare('SELECT attempt_num FROM turn_attempts').all().map(r => r.attempt_num), [1, 1, 1]);
    assert.deepEqual(db.prepare('SELECT outcome_class FROM release_turn_outcomes').all().map(r => r.outcome_class),
      ['user_abort', 'user_abort', 'user_abort']);
    assert.equal(db.prepare("SELECT seq FROM inbox WHERE kind = 'alert'").get(), undefined);
    const diagnostics = await stack.adminClient.request<{
      selfAudit: { invariants: { checks: { law: string; status: string }[] } };
    }>({ op: 'system.diagnostics', actorId: 'root', probeGateway: false, probeExecd: false, refresh: true });
    assert.equal(diagnostics.selfAudit.invariants.checks.find(c => c.law === 'restart_failure_storm')?.status, 'ok');
    const retry = await stack.adminClient.acquireTurn(actorId, 'resume');
    assert.equal(retry.ok, true);
    assert.deepEqual(retry.claimedInboxSeqs, [msg.inboxSeq]);
    assert.equal(retry.attemptNum, 1);
    await stack.adminClient.releaseTurn(actorId, 'resume', retry.leaseEpoch);
  });

  for (const reason of ['user_stop', 'turn_timeout', 'turn_cancelled', 'runner_sigterm']) {
    it(`turn.cancel preserves ${reason} through WSS, host execution and settlement`, { timeout: 10000 }, async (t) => {
      const nodeId = 'node-cancel';
      const actorId = 'actor-cancel';
      const stack = await startRealControlStack({ nodeTokens: { [nodeId]: 'tok-cancel' }, activeDispatch: true });
      let daemon: Awaited<ReturnType<typeof startNodeDaemon>> | undefined;
      t.after(async () => {
        try { await daemon?.stop('test_done'); } finally { await stack.close(); }
      });
      await stack.adminClient.upsertActor({
        id: actorId, kind: 'worker', name: 'Cancel Worker', status: 'idle', workDir: stack.dir,
      });
      const started = createDeferred<void>();
      const result = createDeferred<Awaited<ReturnType<typeof runTurnLoop>>>();
      daemon = await startNodeDaemon({
        nodeId, url: stack.wsUrl, token: 'tok-cancel', mode: 'local', placement: 'server',
        dbPath: stack.dbPath, tracesDir: stack.tracesDir, socketPath: stack.socketPath,
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        explicitAgents: true, emitLogs: false,
        env: cleanCtxTestEnv({ LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock' }),
        runTurn: async cfg => {
          const summary = await runFixtureTurn({
            ...cfg, runtimeMode: 'api', retryBackoffMs: [5000, 15000, 45000],
            provider: {
              kind: 'openai',
              generate: async (_, signal) => {
                started.resolve();
                return new Promise<never>((_, reject) => {
                  const abort = () => reject(new DOMException('aborted', 'AbortError'));
                  if (signal?.aborted) abort();
                  else signal?.addEventListener('abort', abort, { once: true });
                });
              },
            },
          });
          result.resolve(summary);
          return summary;
        },
      });
      const msg = await stack.adminClient.postInbox({
        targetActorId: actorId, senderId: 'user', kind: 'user_message', readUrgency: 'now', payload: { text: 'test cancellation' },
      });
      stack.gateway.nodeTurnDispatcher.wake();
      await Promise.race([started.promise, result.promise.then(s => assert.fail(`Turn ended before generation: ${s.status} ${s.reason}`))]);
      const { cancelled, turnId } = stack.gateway.nodeTurnDispatcher.cancelActorTurn(actorId, reason);
      assert.ok(cancelled && turnId);
      const summary = await result.promise;
      assert.equal(summary.status, 'interrupted');
      assert.equal(summary.reason, reason);
      const attempt = stack.db.raw.prepare('SELECT failure_reason FROM turn_attempts WHERE turn_id = ?').get(turnId);
      assert.equal(attempt?.failure_reason, reason);
      assert.deepEqual(summary.drainedInboxSeqs, reason === 'user_stop' ? [msg.inboxSeq] : []);
      const inbox = stack.db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(msg.inboxSeq);
      assert.equal(inbox?.drained_at != null, reason === 'user_stop');
      if (reason === 'user_stop') assert.equal(summary.retryAfterMs, undefined);
      const backoff = reason === 'turn_timeout' || reason === 'turn_cancelled';
      assert.equal(summary.quarantinedBackoffMs, backoff ? 5000 : undefined);
    });
  }

  it('4. handles mid-turn real-TCP disconnect (90s grace waiting_node), reconnect without duplicate run, and stale-epoch cancel_stale abort', async () => {
    const secret = 'tok-reconnect-s2';
    const stack = await startRealControlStack({ nodeTokens: { 'node-reconn': secret } });
    const proxy = await createTcpProxy(stack.addr.port);

    await stack.adminClient.request({
      op: 'actor.upsert',
      actor: { id: 'actor-reconn-1', kind: 'worker', name: 'Reconnect Worker', status: 'idle', workDir: stack.dir },
    });
    await stack.adminClient.request({
      op: 'actor.upsert',
      actor: { id: 'actor-stale-1', kind: 'worker', name: 'Stale Worker', status: 'idle', workDir: stack.dir },
    });

    const turn1Started = createDeferred<void>();
    const turn1Release = createDeferred<void>();
    const turn2Started = createDeferred<void>();
    const turn2Aborted = createDeferred<void>();
    let turn1Runs = 0;

    let disconnectedEvents = 0;
    let reconnectedEvents = 0;
    const staleDirectives: string[] = [];

    const daemon = await startNodeDaemon({
      nodeId: 'node-reconn',
      url: proxy.url,
      token: secret,
      mode: 'local',
      dbPath: stack.dbPath,
      tracesDir: stack.tracesDir,
      socketPath: stack.socketPath,
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      explicitAgents: true,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
      emitLogs: false,
      onDisconnected: () => {
        disconnectedEvents += 1;
      },
      onConnected: () => {
        reconnectedEvents += 1;
      },
      onReconcileDirective: (d) => {
        if (d.action === 'cancel_stale') staleDirectives.push(d.turnId);
      },
      runTurn: async (cfg) => {
        if (cfg.actorId === 'actor-reconn-1') {
          turn1Runs += 1;
          turn1Started.resolve();
          await turn1Release.promise;
          return {
            status: 'completed',
            actorId: cfg.actorId,
            sessionId: cfg.sessionId,
            turnId: cfg.turnId ?? 't1',
            stepsCompleted: 1,
            drainedInboxSeqs: [],
            readTraceBodies: {},
            sealedCalls: 0,
            finalReplyText: 'completed-after-reconnect',
            storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 },
            ipcSent: {},
            committedSeq: 1,
          };
        }
        turn2Started.resolve();
        await new Promise<void>((res) => {
          if (cfg.externalSignal?.aborted) {
            turn2Aborted.resolve();
            res();
            return;
          }
          cfg.externalSignal?.addEventListener('abort', () => {
            turn2Aborted.resolve();
            res();
          });
        });
        return {
          status: 'interrupted',
          reason: 'cancel_stale',
          actorId: cfg.actorId,
          sessionId: cfg.sessionId,
          turnId: cfg.turnId ?? 't2',
          stepsCompleted: 0,
          drainedInboxSeqs: [],
          readTraceBodies: {},
          sealedCalls: 0,
          storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 },
          ipcSent: {},
          committedSeq: 0,
        };
      },
      env: cleanCtxTestEnv({ LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock' }),
    });

    try {
      // Part A: Mid-turn disconnect -> 90s grace (grace_disconnected) -> reconnect -> zero duplicate run -> complete
      // The mock runner does not claim a kernel turn. Give the gateway a live
      // worktree lease so it can verify ownership when the node reconnects.
      await stack.gateway.nodeBridge.whenIdle('node-reconn');
      const acquired = await stack.adminClient.request<{ ok: true; lease: { leaseId: string; leaseEpoch: number } }>({
        op: 'worktree_lease.acquire',
        nodeId: 'node-reconn',
        actorId: 'actor-reconn-1',
        turnId: 'turn-grace-1',
        worktreePath: stack.dir,
        branch: 'test/reconnect',
      });
      assert.equal(acquired.ok, true);
      assert.equal(
        stack.gateway.nodeBridge.dispatchTurn('node-reconn', {
          turnId: 'turn-grace-1',
          worktreeLeaseId: acquired.lease.leaseId,
          leaseEpoch: acquired.lease.leaseEpoch,
          worktreePath: stack.dir,
          agentType: 'default',
          actorId: 'actor-reconn-1',
          actionScope: makeScope('survive drop within 90s grace'),
        }).ok,
        true,
      );
      await turn1Started.promise;

      proxy.setAllowed(false);
      proxy.dropAll();
      await waitForCondition(() => disconnectedEvents >= 1, 3_000, 10);
      await waitForCondition(
        () => stack.gateway.nodeBridge.getTurnLease('turn-grace-1')?.state === 'grace_disconnected',
        3_000,
        10,
      );

      proxy.setAllowed(true);
      await waitForCondition(() => reconnectedEvents >= 2, 3_000, 10);
      assert.equal(stack.gateway.nodeBridge.getTurnLease('turn-grace-1')?.state, 'connected');

      turn1Release.resolve();
      await waitForCondition(
        () => stack.gateway.nodeBridge.getTurnLease('turn-grace-1')?.state === 'completed',
        3_000,
        10,
      );
      assert.equal(turn1Runs, 1, 'Turn must execute exactly once across disconnect/reconnect');

      // Part B: Disconnect mid-turn + server cancels turn while offline -> reconnect receives cancel_stale & aborts local turn
      assert.equal(
        stack.gateway.nodeBridge.dispatchTurn('node-reconn', {
          turnId: 'turn-stale-2',
          agentType: 'default',
          actorId: 'actor-stale-1',
          actionScope: makeScope('abort stale epoch after outage'),
        }).ok,
        true,
      );
      await turn2Started.promise;

      const prevDisc = disconnectedEvents;
      const prevConn = reconnectedEvents;
      proxy.setAllowed(false);
      proxy.dropAll();
      await waitForCondition(() => disconnectedEvents > prevDisc, 3_000, 10);

      assert.equal(stack.gateway.nodeBridge.cancelTurn('node-reconn', 'turn-stale-2', 'cancelled_during_outage').cancelled, true);
      proxy.setAllowed(true);
      await waitForCondition(() => reconnectedEvents > prevConn, 3_000, 10);
      await turn2Aborted.promise;
      assert.ok(staleDirectives.includes('turn-stale-2'));
    } finally {
      turn1Release.resolve();
      await daemon.stop('test_done');
      await proxy.close();
      await stack.close();
    }
  });

  it('5. supports --mode remote-cas via pluggable RemoteCasTurnTransportAdapter & LocalCasBlobStore', async () => {
    const secret = 'tok-remote-cas';
    const stack = await startRealControlStack({ nodeTokens: { 'mac-desktop-01': secret } });
    const remoteBlobs = new Map<string, Buffer>();
    const inputPayload = Buffer.from(JSON.stringify({ prompt: 'desktop cas task' }), 'utf8');
    const inputSha = computeSha256(inputPayload);
    remoteBlobs.set(inputSha, inputPayload);
    const pushedBlobs = new Map<string, Buffer>();

    const remoteBlobSync: RemoteBlobSyncAdapter = {
      async pull(sha256: string) {
        const hit = remoteBlobs.get(sha256);
        return hit ? { data: hit, codec: 'raw' } : null;
      },
      async push(sha256: string, data: Buffer): Promise<void> {
        pushedBlobs.set(sha256, data);
      },
    };

    const daemon = await startNodeDaemon({
      nodeId: 'mac-desktop-01',
      url: stack.wsUrl,
      token: secret,
      mode: 'remote-cas',
      placement: 'desktop',
      dataDir: path.join(stack.dir, 'desktop-data'),
      runtimes: [{ agentType: 'agy-cli', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
      explicitAgents: true,
      remoteBlobSync,
      emitLogs: false,
      executeRemoteTurn: async (_turn, prepared, _signal, blobStore) => {
        const hydratedPath = prepared.hydratedBlobPaths?.get(inputSha);
        assert.ok(hydratedPath && fs.existsSync(hydratedPath), 'input blob must be hydrated locally');
        const outBytes = Buffer.from('desktop-turn-output', 'utf8');
        const outRes = blobStore.putSync(outBytes);
        return { outcome: 'ok', outputSha256: outRes.sha256 };
      },
    });

    try {
      assert.equal(daemon.transportMode, 'remote-cas');
      const d = stack.gateway.nodeBridge.dispatchTurn('mac-desktop-01', {
        turnId: 'turn-cas-1',
        agentType: 'agy-cli',
        actionScope: makeScope('remote desktop cas turn'),
        blobRefs: [inputSha],
      });
      assert.equal(d.ok, true);

      await waitForCondition(
        () => stack.gateway.nodeBridge.getTurnLease('turn-cas-1')?.state === 'completed',
        3_000,
        15,
      );
      const lease = stack.gateway.nodeBridge.getTurnLease('turn-cas-1')!;
      assert.equal(lease.outcome, 'ok');
      const expectedOutSha = computeSha256(Buffer.from('desktop-turn-output', 'utf8'));
      const completeFrame = stack.completions.find((c) => c.turnId === 'turn-cas-1');
      assert.equal(completeFrame?.outputSha256, expectedOutSha);
      assert.ok(pushedBlobs.has(expectedOutSha), 'remote-cas finalizeTurn must push output blob');
    } finally {
      await daemon.stop('test_done');
      await stack.close();
    }
  });

  it('6. runner-daemon Stage 3 hot-standby fallback (off/shadow/canary/active + fallbackDelayMs + instant rollback without self-bricking)', async () => {
    // Unit verification of pure eligibility helper across all 4 modes
    assert.equal(
      computeActorInboxWaitMs(
        [
          {
            readUrgency: 'now',
            deliverAt: 1000,
            drainedAt: null,
            createdAt: 1000,
          },
        ],
        1300,
      ),
      300,
    );
    assert.equal(
      evaluateRunnerFallbackEligibility({
        actorKind: 'worker',
        waitMs: 50,
        nodeDispatch: { mode: 'shadow', fallbackDelayMs: 5000, canaryActorKinds: ['worker'] },
      }).claim,
      true,
    );
    assert.equal(
      evaluateRunnerFallbackEligibility({
        actorKind: 'root',
        waitMs: 50,
        nodeDispatch: { mode: 'canary', fallbackDelayMs: 5000, canaryActorKinds: ['worker'] },
      }).claim,
      true,
    );
    assert.equal(
      evaluateRunnerFallbackEligibility({
        actorKind: 'worker',
        waitMs: 50,
        nodeDispatch: { mode: 'canary', fallbackDelayMs: 5000, canaryActorKinds: ['worker'] },
      }).claim,
      false,
    );
    assert.equal(
      evaluateRunnerFallbackEligibility({
        actorKind: 'worker',
        waitMs: 5000,
        nodeDispatch: { mode: 'canary', fallbackDelayMs: 5000, canaryActorKinds: ['worker'] },
      }).isFallback,
      true,
    );

    // Live Kernel + PolicyStore + startRunnerLoop verification
    const stack = await startRealControlStack({ nodeTokens: {} });
    let runner: Awaited<ReturnType<typeof startRunnerLoop>> | null = null;
    try {
      const policyStore = new PolicyStore({ policyFilePath: stack.policyFilePath, env: {} });
      policyStore.update(
        {
          runtimePolicy: {
            nodeDispatch: { mode: 'canary', fallbackDelayMs: 220, canaryActorKinds: ['worker'] },
          },
        },
        { actorId: 'root' },
      );

      await stack.adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: stack.dir },
      });
      await stack.adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-canary', kind: 'worker', name: 'Canary Worker', status: 'idle', workDir: stack.dir },
      });

      const slot = { id: 'standby-test', agentType: 'codex', enabled: true, weight: 1, maxConcurrency: 1, seedHomeDir: stack.dir };
      const node = new RuntimeRegistry({ profiles: [slot], dataDir: stack.dir });
      const occupied = node.acquire({
        actorId: 'node-worker', actorKind: 'worker', agentType: 'codex', nowMs: Date.now(),
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false,
      });
      assert.ok(occupied.ok);
      await stack.adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-full', kind: 'worker', name: 'Queued', status: 'idle', model: 'delegate:codex', workDir: stack.dir },
      });
      const claimedAt = new Map<string, number[]>();
      const fallbackEvents: Array<Record<string, unknown>> = [];

      runner = await startRunnerLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        runnerId: 'runner-fallback-1',
        policyFilePath: stack.policyFilePath,
        autoDispatch: true,
        pollMs: 25,
        emitLogs: false,
        onEvent: (ev) => {
          if (ev.event === 'runner.node_fallback_claim') fallbackEvents.push(ev);
        },
        runTurn: async (cfg) => {
          const list = claimedAt.get(cfg.actorId) ?? [];
          list.push(Date.now());
          claimedAt.set(cfg.actorId, list);
          // Drain actor's inbox so runner does not re-claim immediately
          const pending = cfg.existingStore?.inbox.peek(cfg.actorId, 256) ?? [];
          if (pending.length > 0 && cfg.existingClient) {
            await cfg.existingClient.request({ op: 'inbox.drain', seqs: pending.map((i) => i.seq) });
          }
          return {
            status: 'completed',
            actorId: cfg.actorId,
            sessionId: cfg.sessionId,
            turnId: cfg.turnId ?? 't',
            stepsCompleted: 1,
            drainedInboxSeqs: pending.map((i) => i.seq),
            readTraceBodies: {},
            sealedCalls: 0,
            storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 },
            ipcSent: {},
            committedSeq: 1,
          };
        },
        env: cleanCtxTestEnv({
          LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock', LEAF_DELEGATE_CODEX_ACCOUNTS_JSON: JSON.stringify([slot]),
        }),
      });

      // a full peek window of next messages must neither wake the
      // actor nor conceal the later now message from the fallback timer.
      async function queueNext(targetActorId: string, count: number) {
        for (let i = 0; i < count; i++) {
          await stack.adminClient.request({
            op: 'inbox.post',
            message: { targetActorId, senderId: 'user', kind: 'user_msg', readUrgency: 'next', payload: { text: String(i) } },
          });
        }
      }
      await queueNext('worker-canary', 64);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(claimedAt.has('worker-canary'), false, 'next alone must not wake the worker');

      // 6a. Canary mode: post to BOTH root and worker-canary simultaneously
      await stack.adminClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-full', senderId: 'root', kind: 'user_msg', readUrgency: 'now', payload: { text: 'queued' } },
      });
      const postCanaryAt = Date.now();
      await stack.adminClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'root', senderId: 'user', kind: 'user_msg', readUrgency: 'now', payload: { text: 'master-canary' } },
      });
      await stack.adminClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-canary', senderId: 'root', kind: 'user_msg', readUrgency: 'now', payload: { text: 'worker-canary' } },
      });

      await waitForCondition(() => (claimedAt.get('root')?.length ?? 0) >= 1, 2_000, 15);
      await waitForCondition(() => (claimedAt.get('worker-canary')?.length ?? 0) >= 1, 2_000, 15);

      const rootDelay = claimedAt.get('root')![0]! - postCanaryAt;
      const workerDelay = claimedAt.get('worker-canary')![0]! - postCanaryAt;
      assert.ok(workerDelay >= 200, `Canary worker must wait >= fallbackDelayMs (220ms), got ${workerDelay}ms`);
      assert.ok(workerDelay > rootDelay, `Canary mode must claim root (${rootDelay}ms) before worker fallback (${workerDelay}ms)`);
      assert.ok(fallbackEvents.some((e) => e.actorId === 'worker-canary' && e.nodeDispatchMode === 'canary'));

      // the older Codex task stays queued without a fallback claim.
      assert.ok(!fallbackEvents.some((e) => e.actorId === 'worker-full'));
      occupied.lease.release();
      await waitForCondition(() => claimedAt.has('worker-full'), 2_000, 15);
      assert.ok(fallbackEvents.some((e) => e.actorId === 'worker-full'));

      // 6b. Switch policy to mode='active' (fallbackDelayMs=250) -> Master waits >=250ms then runner hot-fallback claims it (zero self-brick!)
      policyStore.update(
        {
          runtimePolicy: {
            nodeDispatch: { mode: 'active', fallbackDelayMs: 250 },
          },
        },
        { actorId: 'root' },
      );
      // Wait for 250ms policy hot-reload stat cache
      await new Promise((r) => setTimeout(r, 350));

      await queueNext('root', 129);
      const postActiveAt = Date.now();
      await stack.adminClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'root', senderId: 'user', kind: 'user_msg', readUrgency: 'now', payload: { text: 'master-active-fallback' } },
      });
      await waitForCondition(() => (claimedAt.get('root')?.length ?? 0) >= 2, 2_000, 15);
      const activeFallbackDelay = claimedAt.get('root')![1]! - postActiveAt;
      assert.ok(activeFallbackDelay >= 220, `Active mode must wait ~fallbackDelayMs (250ms) before hot fallback, got ${activeFallbackDelay}ms`);
      assert.ok(fallbackEvents.some((e) => e.actorId === 'root' && e.nodeDispatchMode === 'active'));

      // 6c. Instant rollback to mode='off' via policy patch (even with large fallbackDelayMs still set) -> claims immediately!
      policyStore.update(
        {
          runtimePolicy: {
            nodeDispatch: { mode: 'off', fallbackDelayMs: 60_000 },
          },
        },
        { actorId: 'root' },
      );
      await new Promise((r) => setTimeout(r, 350));

      const postRollbackAt = Date.now();
      await stack.adminClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'root', senderId: 'user', kind: 'user_msg', readUrgency: 'now', payload: { text: 'master-rollback' } },
      });
      await waitForCondition(() => (claimedAt.get('root')?.length ?? 0) >= 3, 2_000, 15);
      const rollbackDelay = claimedAt.get('root')![2]! - postRollbackAt;
      assert.ok(rollbackDelay < 500, `Rollback to mode=off must claim immediately (<500ms, ignoring 60s fallbackDelayMs), got ${rollbackDelay}ms`);

      // Sanity check buildPolicyPatchFromPath works for ctx policy set runtimePolicy.nodeDispatch.mode '"off"'
      const patch = buildPolicyPatchFromPath('runtimePolicy.nodeDispatch.mode', 'off');
      assert.deepEqual(patch, { runtimePolicy: { nodeDispatch: { mode: 'off' } } });
    } finally {
      await runner?.stop('test_done');
      await stack.close();
    }
  });

  it('7. enforces pendingDispatchCountByAgent + inFlight race guard', async () => {
    const secret = 'tok-race-guard';
    const stack = await startRealControlStack({ nodeTokens: { 'node-cap1': secret } });
    const releaseFirst = createDeferred<void>();
    const firstStarted = createDeferred<void>();
    let executed = 0;

    const daemon = await startNodeDaemon({
      nodeId: 'node-cap1',
      url: stack.wsUrl,
      token: secret,
      mode: 'remote-cas',
      placement: 'desktop',
      dataDir: path.join(stack.dir, 'cap1-data'),
      runtimes: [{ agentType: 'agy', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      explicitAgents: true,
      emitLogs: false,
      executeRemoteTurn: async () => {
        executed += 1;
        firstStarted.resolve();
        await releaseFirst.promise;
        return { outcome: 'ok' };
      },
    });

    try {
      const d1 = stack.nodeBridge.dispatchTurn('node-cap1', {
        turnId: 'turn-cap-1',
        agentType: 'agy',
        actionScope: makeScope('occupy single slot'),
      });
      assert.equal(d1.ok, true);
      await firstStarted.promise;

      // While first turn is running, dynamic getRuntimes() must advertise availableConcurrency === 0
      const rtDuring = daemon.getRuntimes().find((r) => r.agentType === 'agy');
      assert.equal(rtDuring?.availableConcurrency, 0);

      // Dispatching a second turn while slot is occupied must be NACKed and never double-booked
      const d2 = stack.nodeBridge.dispatchTurn('node-cap1', {
        turnId: 'turn-cap-2',
        agentType: 'agy',
        actionScope: makeScope('must nack no_capacity'),
      });
      assert.equal(d2.ok, true);
      await waitForCondition(
        () => stack.nodeBridge.getTurnLease('turn-cap-2')?.state === 'cancelled',
        3_000,
        15,
      );
      assert.equal(executed, 1, 'Race guard must prevent second concurrent execution on maxConcurrency=1');

      releaseFirst.resolve();
      await waitForCondition(
        () => stack.nodeBridge.getTurnLease('turn-cap-1')?.state === 'completed',
        3_000,
        15,
      );
      await waitForCondition(
        () => daemon.getRuntimes().find((r) => r.agentType === 'agy')?.availableConcurrency === 1,
        2_000,
        10,
      );
    } finally {
      await daemon.stop('test_done');
      await stack.close();
    }
  });
});

const makeReviewScope = (goal: string) => makeWorkerScope(goal, '7424608');

async function startControlStack(nodeTokens: Record<string, string>) {
  const dir = makeTmpDir('leaf-i3519-fix-');
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const socketPath = path.join(dir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });

  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, {
    socketPath,
    tracesDir,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
    idleSweepIntervalMs: 0,
    env: {},
    authToken: null,
  });
  await kernel.start();

  const nodeBridge = createGatewayNodeWssBridge({
    env: {},
    nodeTokens,
    kernelSocketPath: socketPath,
  });

  const gateway = new GatewayServer({
    stateDbPath: dbPath,
    tracesDir,
    socketPath,
    host: '127.0.0.1',
    port: 0,
    buildId: 'test-i3519-fixes',
    requireAuth: false,
    autoDiscoverPlugins: false,
    ssePollMs: 50,
    sseHeartbeatMs: 5000,
    env: {},
    nodeBridge,
  });
  const addr = await gateway.start();
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;

  const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
  await adminClient.connect();

  return {
    dir,
    db,
    dbPath,
    tracesDir,
    socketPath,
    kernel,
    gateway,
    nodeBridge,
    addr,
    wsUrl,
    adminClient,
    async close() {
      await adminClient.close().catch(() => {});
      await gateway.close().catch(() => {});
      await nodeBridge.close().catch(() => {});
      await kernel.close().catch(() => {});
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('review fixes (2 P1 + 4 P2)', () => {
  it('P1-1: hardens --token-file (O_NOFOLLOW/regular/<=16KB/0o007/no whitespace or control chars), rejects empty CLI args, and redacts URL & leaf.ts errors', async () => {
    const dir = makeTmpDir('leaf-p1-1-');
    try {
      const validFile = path.join(dir, 'valid.token');
      fs.writeFileSync(validFile, '  tok-valid-600\n', { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(validFile, 0o600);

      // Valid 0600 regular file succeeds
      const captured: { value: NodeCliConnectParams | null } = { value: null };
      const ok = await captureStdio(() =>
        runNodeCli(['connect', '--url', 'wss://example.invalid/ws/node', '--token-file', validFile], {
          env: {},
          connectRuntime: async (params) => {
            captured.value = params;
            return 0;
          },
        }),
      );
      assert.equal(ok.code, 0, ok.stderr);
      assert.equal(captured.value?.token, 'tok-valid-600');

      // Symlink rejected (O_NOFOLLOW)
      const symlinkFile = path.join(dir, 'link.token');
      fs.symlinkSync(validFile, symlinkFile);
      const symRes = await captureStdio(() =>
        runNodeCli(['connect', '--url', 'wss://example.invalid/ws/node', '--token-file', symlinkFile], { env: {} }),
      );
      assert.equal(symRes.code, 2, 'Symlink --token-file must fail with exit 2');

      // Directory rejected (!isFile)
      const subDir = path.join(dir, 'dir.token');
      fs.mkdirSync(subDir, { mode: 0o700 });
      const dirRes = await captureStdio(() =>
        runNodeCli(['connect', '--url', 'wss://example.invalid/ws/node', '--token-file', subDir], { env: {} }),
      );
      assert.equal(dirRes.code, 2, 'Directory --token-file must fail with exit 2');

      // Oversized file (>16_384 bytes) rejected
      const bigFile = path.join(dir, 'big.token');
      fs.writeFileSync(bigFile, 'a'.repeat(16_385), { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(bigFile, 0o600);
      const bigRes = await captureStdio(() =>
        runNodeCli(['connect', '--url', 'wss://example.invalid/ws/node', '--token-file', bigFile], { env: {} }),
      );
      assert.equal(bigRes.code, 2, 'Oversized --token-file must fail with exit 2');

      // World-readable file rejected on POSIX
      if (process.platform !== 'win32') {
        const worldFile = path.join(dir, 'world.token');
        fs.writeFileSync(worldFile, 'tok-world\n', 'utf8');
        fs.chmodSync(worldFile, 0o644);
        const worldRes = await captureStdio(() =>
          runNodeCli(['connect', '--url', 'wss://example.invalid/ws/node', '--token-file', worldFile], { env: {} }),
        );
        assert.equal(worldRes.code, 2, 'World-readable --token-file must fail with exit 2');
        assert.match(worldRes.stderr, /world permissions/i);
      }

      // Internal whitespace, CRLF, newline, NUL, and control chars rejected
      for (const [name, content] of [
        ['space', 'tok part2\n'],
        ['crlf', 'tok1\r\nX-Evil: 1\n'],
        ['newline', 'tok1\ntok2\n'],
        ['nul', 'tok\x00evil'],
        ['ctrl', 'tok\x1b[31m'],
        ['del', 'tok\x7fevil'],
      ] as const) {
        const badTokFile = path.join(dir, `bad-${name}.token`);
        fs.writeFileSync(badTokFile, content, { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') fs.chmodSync(badTokFile, 0o600);
        const res = await captureStdio(() =>
          runNodeCli(['connect', '--url', 'wss://example.invalid/ws/node', '--token-file', badTokFile], { env: {} }),
        );
        assert.equal(res.code, 2, `Expected exit 2 for bad token content (${name})`);
      }

      // Explicit empty string CLI args fail closed with exit 2 (never fall back to env/defaults)
      const fullEnv: NodeJS.ProcessEnv = {
        LEAF_NODE_ID: 'env-node',
        LEAF_CONTROL_PLANE_URL: 'wss://env.example.invalid/ws/node',
        LEAF_NODE_MODE: 'local',
        LEAF_NODE_PLACEMENT: 'server',
        LEAF_NODE_TOKEN_FILE: validFile,
        LEAF_NODE_TOKEN: 'env-tok',
        LEAF_NODE_DRAIN_MS: '5000',
      };
      let invoked = false;
      for (const flag of [
        '--mode',
        '--placement',
        '--token-file',
        '--url',
        '--node-id',
        '--drain-ms',
        '--token',
        '--data-dir',
        '--state-db',
        '--traces-dir',
        '--socket',
        '--policy-file',
      ] as const) {
        const res = await captureStdio(() =>
          runNodeCli(['connect', flag, '   '], {
            env: fullEnv,
            connectRuntime: async () => {
              invoked = true;
              return 0;
            },
          }),
        );
        assert.equal(res.code, 2, `Expected exit 2 for explicit empty ${flag}`);
        assert.match(res.stderr, /must not be empty/i);
      }
      assert.equal(invoked, false, 'Empty CLI option must never invoke connectRuntime');

      // validateWsUrl strips embedded credentials and query tokens in error output
      const badProto = await captureStdio(() =>
        runNodeCli(['connect', '--url', 'https://alice:SuperSecretPass99@example.com/ws/node?token=QuerySecretXYZ#frag'], {
          env: {},
        }),
      );
      assert.equal(badProto.code, 2);
      assert.doesNotMatch(badProto.stderr, /alice|SuperSecretPass99|QuerySecretXYZ|frag/);
      assert.match(badProto.stderr, /credentials-redacted/);
      assert.match(badProto.stderr, /query-redacted/);

      const badParse = await captureStdio(() =>
        runNodeCli(['connect', '--url', 'ws://bob:BadPass77@bad host/ws?api_key=sk-ant-' + 'api03-secret12345678901234567890'], {
          env: {},
        }),
      );
      assert.equal(badParse.code, 2);
      assert.doesNotMatch(badParse.stderr, new RegExp('bob|BadPass77|sk-ant-' + 'api03-secret12345678901234567890'));

      // Node CLI redacts the node ID echoed by failed identity bootstrap
      const secretVal = 'sk-ant-' + 'api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456';
      const leafErr = spawnSync(process.execPath, [
        path.resolve(import.meta.dirname, '../src/leaf.ts'),
        'node', 'connect', '--mode', 'local', '--node-id', secretVal,
        '--url', 'ws://127.0.0.1:1/ws/node', '--data-dir', path.join(dir, 'leaf-err-data'),
      ], { encoding: 'utf8', env: cleanCtxTestEnv(), timeout: 15_000 });
      assert.equal(leafErr.status, 2, leafErr.stderr);
      assert.match(leafErr.stderr, /^leaf node: Failed to bootstrap local LeafSig identity/);
      assert.doesNotMatch(leafErr.stderr, new RegExp(secretVal));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-2: coalesces concurrent heartbeat bursts (leading <50ms + single trailing) and deduplicates capabilityTimer via lastCapSignature', async () => {
    const secret = 'tok-p1-2-hb';
    const stack = await startControlStack({ 'node-hb-coalesce': secret });
    const seedA = path.join(stack.dir, 'seed-a');
    fs.mkdirSync(seedA, { recursive: true });
    const profiles: RuntimeProfile[] = [
      {
        id: 'agy-1',
        agentType: 'agy',
        seedHomeDir: seedA,
        maxConcurrency: 2,
        weight: 1,
        enabled: true,
        upstreamProxyUrl: 'http://127.0.0.1:18101',
      },
    ];
    const registry = new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy() });
    const pushedEvents: Array<{ ts: number; reason: string }> = [];

    const daemon = await startNodeDaemon({
      env: cleanCtxTestEnv(),
      nodeId: 'node-hb-coalesce',
      url: stack.wsUrl,
      token: secret,
      mode: 'local',
      dbPath: stack.dbPath,
      tracesDir: stack.tracesDir,
      socketPath: stack.socketPath,
      runtimeRegistry: registry,
      heartbeatIntervalMs: 60_000,
      capabilityCheckMs: 50,
      emitLogs: false,
      onEvent: (ev) => {
        if (ev.event === 'node.heartbeat.pushed') {
          pushedEvents.push({ ts: Number(ev.ts), reason: String(ev.reason) });
        }
      },
    });

    try {
      // Trigger a rapid burst of 20 state changes in ~10ms
      const burstStart = Date.now();
      for (let i = 0; i < 20; i += 1) {
        registry.setPolicy(i % 2 === 0 ? new StickyWeightedRendezvousPolicy() : new DefaultFirstEnabledPolicy());
        if (i === 5) registry.recordRateLimit429('agy-1', { retryAfterMs: 60_000, reason: 'burst 429' });
        if (i === 10) await new Promise((r) => setTimeout(r, 5));
      }

      // Leading edge fires promptly (<50ms) and burst folds into at most 2-3 heartbeats (not 20!)
      await waitForCondition(() => pushedEvents.length >= 1, 1_000, 5);
      const firstLatencyMs = pushedEvents[0]!.ts - burstStart;
      assert.ok(firstLatencyMs < 100, `Expected leading edge <100ms, got ${firstLatencyMs}ms`);

      await new Promise((r) => setTimeout(r, 120));
      assert.ok(
        pushedEvents.length <= 3,
        `Expected coalesced heartbeats <= 3 for 20-event burst, got ${pushedEvents.length}`,
      );

      // Wait multiple capabilityCheckMs ticks (50ms x 4 = 200ms): capabilityTimer must NOT emit duplicates
      const countBeforeIdle = pushedEvents.length;
      await new Promise((r) => setTimeout(r, 200));
      const shiftDupes = pushedEvents.slice(countBeforeIdle).filter((e) => e.reason === 'capability_shift_changed');
      assert.equal(shiftDupes.length, 0, 'lastCapSignature sync must prevent duplicate capabilityTimer heartbeats');

      // Stop cleans up all timers so no post-stop heartbeats fire
      registry.setPolicy(new StickyWeightedRendezvousPolicy());
      await daemon.stop('test_stop');
      const countAtStop = pushedEvents.length;
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(pushedEvents.length, countAtStop, 'No heartbeat should fire after stop()');
    } finally {
      await daemon.stop('cleanup').catch(() => {});
      await stack.close();
    }
  });

  it('P2-1: HostTurnExecutor.close() unsubscribes runtimeRegistry.onStateChange listener', async () => {
    const dir = makeTmpDir('leaf-p2-1-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const seedA = path.join(dir, 'seed-a');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(seedA, { recursive: true });
    const db = openKernelDb(dbPath);
    db.close();

    const registry = new RuntimeRegistry({
      profiles: [{ id: 'agy-1', agentType: 'agy', seedHomeDir: seedA, maxConcurrency: 1, weight: 1, enabled: true }],
      policy: new DefaultFirstEnabledPolicy(),
    });
    let stateChanges = 0;

    const host = await createHostTurnExecutor({
      dbPath,
      tracesDir,
      socketPath,
      workerId: 'w-p2-1',
      runtimeRegistry: registry,
      onRuntimeStateChange: () => {
        stateChanges += 1;
      },
      env: {},
    });

    try {
      registry.setPolicy(new StickyWeightedRendezvousPolicy());
      assert.equal(stateChanges, 1);

      await host.close();

      registry.setPolicy(new DefaultFirstEnabledPolicy());
      registry.recordRateLimit429('agy-1', { retryAfterMs: 60_000, reason: 'post-close 429' });
      assert.equal(stateChanges, 1, 'onRuntimeStateChange must not fire after HostTurnExecutor.close()');
    } finally {
      await host.close().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2-2: LeafNodeClient rolls back runtime slot, pendingDispatch, and activeTurns if turn.ack conn.send throws synchronously', () => {
    let onTurnCalls = 0;
    const client = new LeafNodeClient({
      nodeId: 'node-p2-2',
      url: 'ws://127.0.0.1:1/ws/node',
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => {
        onTurnCalls += 1;
        return { outcome: 'ok' };
      },
    });

    let shouldThrow = true;
    const fakeConn = {
      isOpen: () => true,
      send: () => {
        if (shouldThrow) throw new Error('EPIPE simulated send failure');
      },
      close: () => {},
      onMessage: () => {},
      onClose: () => {},
    };

    const internal = client as unknown as {
      conn: typeof fakeConn;
      handshakeComplete: boolean;
      handleTurnAssign(conn: typeof fakeConn, frame: TurnAssignFrame): void;
    };
    internal.conn = fakeConn;
    internal.handshakeComplete = true;

    const frame: TurnAssignFrame = {
      type: 'turn.assign',
      turnId: 'turn-throw-1',
      leaseEpoch: 1,
      agentType: 'default',
      actionScope: makeReviewScope('simulate ack throw'),
      ts: Date.now(),
    };

    // Must not throw and must roll back all slot reservations
    internal.handleTurnAssign(fakeConn, frame);

    assert.equal(client.getRuntimes()[0]?.availableConcurrency, 1, 'availableConcurrency must be rolled back');
    assert.equal(client.getPendingDispatchCount('default'), 0, 'pendingDispatchCountByAgent must be rolled back');
    assert.equal(client.getActiveTurnCount(), 0, 'activeTurns must be rolled back');
    assert.equal(onTurnCalls, 0, 'onTurn must not launch when turn.ack send threw');

    // An ACK send failure forces a reconnect. Simulate the new handshake
    // before assigning another turn on the recovered transport.
    assert.equal(internal.handshakeComplete, false);
    assert.equal(internal.conn, null);
    shouldThrow = false;
    internal.conn = fakeConn;
    internal.handshakeComplete = true;
    internal.handleTurnAssign(fakeConn, { ...frame, turnId: 'turn-ok-2' });
    assert.equal(client.getActiveTurnCount(), 1);
    void client.close();
  });

  it('P2-3: cancel_stale marks active.staleCancelled so finishLocalTurn skips pendingCompletions and stop() exits fast', async () => {
    const secret = 'tok-p2-3';
    const stack = await startControlStack({ 'node-p2-3': secret });
    const proxy = await createTcpProxy(stack.addr.port);

    const turnStarted = createDeferred<void>();
    const turnAborted = createDeferred<void>();
    let disconnected = 0;
    let reconnected = 0;

    const daemon = await startNodeDaemon({
      env: cleanCtxTestEnv(),
      nodeId: 'node-p2-3',
      url: proxy.url,
      token: secret,
      mode: 'remote-cas',
      dataDir: path.join(stack.dir, 'p2-3-data'),
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      explicitAgents: true,
      reconnectBaseMs: 40,
      reconnectMaxMs: 100,
      emitLogs: false,
      onConnected: () => {
        reconnected += 1;
      },
      onDisconnected: () => {
        disconnected += 1;
      },
      executeRemoteTurn: async (_turn, _prep, signal) => {
        turnStarted.resolve();
        await new Promise<void>((res) => {
          if (signal.aborted) {
            turnAborted.resolve();
            res();
            return;
          }
          signal.addEventListener('abort', () => {
            turnAborted.resolve();
            res();
          });
        });
        return { outcome: 'cancelled', error: 'stale_aborted' };
      },
    });

    try {
      assert.equal(
        stack.nodeBridge.dispatchTurn('node-p2-3', {
          turnId: 'turn-p2-3-stale',
          agentType: 'default',
          actionScope: makeReviewScope('verify no ghost pendingCompletion'),
        }).ok,
        true,
      );
      await turnStarted.promise;

      const prevDisc = disconnected;
      const prevConn = reconnected;
      proxy.setAllowed(false);
      proxy.dropAll();
      await waitForCondition(() => disconnected > prevDisc, 3_000, 10);

      // Server cancels while offline -> reconnect yields cancel_stale
      assert.equal(stack.nodeBridge.cancelTurn('node-p2-3', 'turn-p2-3-stale', 'offline_cancel').cancelled, true);
      proxy.setAllowed(true);
      await waitForCondition(() => reconnected > prevConn, 3_000, 10);
      await turnAborted.promise;

      // Allow finishLocalTurn microtask to settle
      await waitForCondition(() => daemon.client.getActiveTurnCount() === 0, 1_000, 10);
      assert.equal(
        daemon.client.getPendingCompletionCount(),
        0,
        'cancel_stale must not leave ghost completing entry in pendingCompletions',
      );

      // stop() must not stall 1000ms waiting for turn.complete_ack
      const stopStart = Date.now();
      await daemon.stop('fast_exit_check');
      const stopMs = Date.now() - stopStart;
      assert.ok(stopMs < 500, `Expected stop() < 500ms without ghost completion hang, got ${stopMs}ms`);
    } finally {
      await daemon.stop('cleanup').catch(() => {});
      await proxy.close();
      await stack.close();
    }
  });

  it('P2-4: respects turn.sandboxMode="read_only", aborts local turns on Kernel UDS disconnect, and validates LEAF_RUNNER_FALLBACK_DELAY_MS with /^\\d+$/', async () => {
    // Part A: strict /^\d+$/ validation in resolveNodeDispatchPolicy()
    const baseDoc = validatePolicyDocument({ schemaVersion: 1 });
    assert.equal(resolveNodeDispatchPolicy(baseDoc, { env: { LEAF_RUNNER_FALLBACK_DELAY_MS: '0' } }).fallbackDelayMs, 0);
    assert.equal(
      resolveNodeDispatchPolicy(baseDoc, { env: { LEAF_RUNNER_FALLBACK_DELAY_MS: ' 2500 ' } }).fallbackDelayMs,
      2500,
    );
    assert.equal(
      resolveNodeDispatchPolicy(baseDoc, { env: { LEAF_RUNNER_FALLBACK_DELAY_MS: '999999' } }).fallbackDelayMs,
      300_000,
    );
    for (const bad of ['2500ms', '100abc', '-50', '12.5', '1e3', '0x10', 'abc', '']) {
      assert.equal(
        resolveNodeDispatchPolicy(baseDoc, { env: { LEAF_RUNNER_FALLBACK_DELAY_MS: bad } }).fallbackDelayMs,
        5_000,
        `Invalid LEAF_RUNNER_FALLBACK_DELAY_MS="${bad}" must fall back to default 5000`,
      );
    }

    // Part B: HostTurnExecutor respects turn.sandboxMode === "read_only" + node-daemon aborts in-flight turn on Kernel UDS disconnect
    const secret = 'tok-p2-4';
    const stack = await startControlStack({ 'node-p2-4': secret });
    await stack.adminClient.upsertActor({
      id: 'actor-p2-4',
      name: 'Writable Actor',
      kind: 'worker',
      workDir: stack.dir,
    });

    const observedWriteScopes: Array<{ turnId: string; writeScope: string[] }> = [];
    const blockingTurnStarted = createDeferred<void>();
    const blockingTurnAborted = createDeferred<string>();
    const udsDisconnectEvents: Array<Record<string, unknown>> = [];

    const daemon = await startNodeDaemon({
      env: cleanCtxTestEnv(),
      nodeId: 'node-p2-4',
      url: stack.wsUrl,
      token: secret,
      mode: 'local',
      dbPath: stack.dbPath,
      tracesDir: stack.tracesDir,
      socketPath: stack.socketPath,
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      explicitAgents: true,
      emitLogs: false,
      onEvent: (ev) => {
        if (ev.event === 'node.uds_disconnected') udsDisconnectEvents.push(ev);
      },
      runTurn: async (opts) => {
        const te = (opts.toolExecutor ?? opts.createToolExecutor?.()) as { runtime?: { writeScope?: string[] } } | undefined;
        assert.ok(te, 'HostTurnExecutor must provide toolExecutor or createToolExecutor');
        observedWriteScopes.push({
          turnId: opts.turnId ?? '',
          writeScope: [...(te?.runtime?.writeScope ?? [])],
        });
        const summary = {
          actorId: opts.actorId,
          turnId: opts.turnId ?? 't',
          sessionId: opts.sessionId,
          drainedInboxSeqs: [],
          readTraceBodies: {},
          sealedCalls: 0,
          storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
          ipcSent: {},
          committedSeq: 0,
        };
        if (opts.turnId === 'turn-uds-block') {
          blockingTurnStarted.resolve();
          await new Promise<void>((res) => {
            const sig = opts.externalSignal;
            if (sig?.aborted) {
              blockingTurnAborted.resolve(String(sig.reason ?? 'aborted'));
              res();
              return;
            }
            sig?.addEventListener('abort', () => {
              blockingTurnAborted.resolve(String(sig.reason ?? 'aborted'));
              res();
            });
          });
          return {
            ...summary,
            status: 'interrupted',
            reason: 'uds_aborted',
            stepsCompleted: 0,
          };
        }
        return {
          ...summary,
          status: 'completed',
          stepsCompleted: 1,
          finalReplyText: 'ok',
        };
      },
    });

    try {
      // Turn 1: sandboxMode = read_only forces writeScope = [] even for writable actor
      assert.equal(
        stack.nodeBridge.dispatchTurn('node-p2-4', {
          turnId: 'turn-ro-1',
          agentType: 'default',
          actorId: 'actor-p2-4',
          sandboxMode: 'read_only',
          actionScope: makeReviewScope('read-only turn'),
        }).ok,
        true,
      );
      await waitForCondition(() => stack.nodeBridge.getTurnLease('turn-ro-1')?.state === 'completed', 3_000, 15);
      assert.deepEqual(
        observedWriteScopes.find((x) => x.turnId === 'turn-ro-1')?.writeScope,
        [],
        'turn.sandboxMode="read_only" must enforce empty writeScope []',
      );

      // Turn 2: sandboxMode = workspace_write preserves writable scope ['.']
      assert.equal(
        stack.nodeBridge.dispatchTurn('node-p2-4', {
          turnId: 'turn-rw-2',
          agentType: 'default',
          actorId: 'actor-p2-4',
          sandboxMode: 'workspace_write',
          actionScope: makeReviewScope('workspace-write turn'),
        }).ok,
        true,
      );
      await waitForCondition(() => stack.nodeBridge.getTurnLease('turn-rw-2')?.state === 'completed', 3_000, 15);
      assert.deepEqual(
        observedWriteScopes.find((x) => x.turnId === 'turn-rw-2')?.writeScope,
        ['.'],
        'turn.sandboxMode="workspace_write" must keep writable scope',
      );

      // Turn 3: Local Kernel UDS disconnect immediately aborts in-flight local turn
      assert.equal(
        stack.nodeBridge.dispatchTurn('node-p2-4', {
          turnId: 'turn-uds-block',
          agentType: 'default',
          actorId: 'actor-p2-4',
          actionScope: makeReviewScope('abort on kernel uds disconnect'),
        }).ok,
        true,
      );
      await blockingTurnStarted.promise;

      // Shut down KernelServer to force local UDS socket disconnect
      await stack.kernel.close();

      const abortReason = await Promise.race([
        blockingTurnAborted.promise,
        new Promise<string>((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for UDS abort')), 3_000)),
      ]);
      assert.match(abortReason, /^kernel_uds_disconnected:/);
      assert.ok(udsDisconnectEvents.length >= 1, 'Expected node.uds_disconnected event');
      assert.deepEqual(udsDisconnectEvents[0]?.abortedTurns, ['turn-uds-block']);
    } finally {
      await daemon.stop('cleanup').catch(() => {});
      await stack.close();
    }
  });
});

const LEAF_CLI_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/leaf.ts');


const makeLeafSigScope = (goal: string) => makeWorkerScope(goal, 'cb6330e');

async function startZeroTokenStack(customDir?: string) {
  const dir = customDir ?? makeTmpDir('leaf-i3519-zc-');
  const v4Dir = path.join(dir, 'v4');
  const dbPath = path.join(v4Dir, 'state.db');
  const tracesDir = path.join(v4Dir, 'traces');
  const socketPath = path.join(dir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });

  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, {
    socketPath,
    tracesDir,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
    idleSweepIntervalMs: 0,
    env: {},
    authToken: null,
  });
  await kernel.start();

  const gateway = await startGateway({
    host: '127.0.0.1',
    port: 0,
    stateDbPath: dbPath,
    socketPath,
    tracesDir,
    settingsPath: path.join(v4Dir, 'settings.json'),
    consoleDistDir: null,
    authPassphrase: 'test-owner-passphrase',
    requireAuth: true,
    autoDiscoverPlugins: false,
    env: {},
  });

  const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
  await adminClient.connect();
  const addr = gateway.address();
  return {
    dir,
    dbPath,
    tracesDir,
    socketPath,
    db,
    kernel,
    gateway,
    adminClient,
    baseUrl: addr.url,
    wsUrl: `ws://127.0.0.1:${addr.port}/ws/node`,
    async close(keepDir = false) {
      await adminClient.close().catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      if (!keepDir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Zero-config local LeafSig Stage 1 bootstrap & paired Desktop --private-key-file CLI', () => {
  it('1. resolveLocalPaths derives dataDir from env.LEAF_STATE_DB when dataDir/LEAF_DATA_DIR are omitted', () => {
    const v4Db = path.resolve('/tmp/leaf-stage1-inst/v4/state.db');
    const fromEnvDb = resolveLocalPaths({}, { LEAF_STATE_DB: `  ${v4Db}  ` });
    assert.equal(fromEnvDb.dbPath, v4Db);
    assert.equal(fromEnvDb.dataDir, path.dirname(v4Db));
    assert.equal(fromEnvDb.tracesDir, path.join(path.dirname(v4Db), 'traces'));

    const optDb = path.resolve('/tmp/leaf-opt-inst/custom/state.db');
    const fromOptDb = resolveLocalPaths({ dbPath: optDb }, { LEAF_STATE_DB: v4Db });
    assert.equal(fromOptDb.dbPath, optDb);
    assert.equal(fromOptDb.dataDir, path.dirname(optDb));

    const explicitDataDir = path.resolve('/tmp/leaf-explicit-data');
    const withExplicitData = resolveLocalPaths({ dataDir: explicitDataDir }, { LEAF_STATE_DB: v4Db });
    assert.equal(withExplicitData.dataDir, explicitDataDir);
    assert.equal(withExplicitData.dbPath, v4Db);

    const winPipe = resolveLocalPaths({ socketPath: '//./pipe/leaf-kernel-v4' }, { LEAF_STATE_DB: v4Db });
    assert.equal(winPipe.socketPath, '\\\\.\\pipe\\leaf-kernel-v4');
  });

  it('2. @leaf/node CLI validates --private-key-file / LEAF_NODE_PRIVATE_KEY_FILE strictly and rejects dual token+key auth', async () => {
    const dir = makeTmpDir('leaf-i3519-pkcli-');
    try {
      const kp = generateNodeEd25519Keypair();
      const validPemPath = path.join(dir, 'node-ed25519.pem');
      fs.writeFileSync(validPemPath, kp.privateKeyPem, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(validPemPath, 0o600);

      // HELP documents --private-key-file and LEAF_NODE_PRIVATE_KEY_FILE
      const helpRes = await captureStdio(() => runNodeCli(['--help'], { env: {} }));
      assert.equal(helpRes.code, 0);
      assert.match(helpRes.stdout, /--private-key-file <path>\s+Read Ed25519 LeafSig private key PEM from 0600 file \(or LEAF_NODE_PRIVATE_KEY_FILE\)/);

      // Valid 0600 Ed25519 PEM via --private-key-file
      const captured: { value: NodeCliConnectParams | null } = { value: null };
      const okFlag = await captureStdio(() =>
        runNodeCli(['connect', '--mode', 'remote-cas', '--url', 'wss://cp.example.invalid/ws/node', '--private-key-file', validPemPath], {
          env: {},
          connectRuntime: async (params) => { captured.value = params; return 0; },
        }),
      );
      assert.equal(okFlag.code, 0, okFlag.stderr);
      assert.equal(captured.value?.privateKeyPem?.trim(), kp.privateKeyPem.trim());
      assert.equal(captured.value?.token, undefined);

      // Valid 0600 Ed25519 PEM via LEAF_NODE_PRIVATE_KEY_FILE
      const fromEnv: { value: NodeCliConnectParams | null } = { value: null };
      const okEnv = await captureStdio(() =>
        runNodeCli(['connect', '--mode', 'remote-cas', '--url', 'wss://cp.example.invalid/ws/node'], {
          env: { LEAF_NODE_PRIVATE_KEY_FILE: validPemPath },
          connectRuntime: async (params) => { fromEnv.value = params; return 0; },
        }),
      );
      assert.equal(okEnv.code, 0, okEnv.stderr);
      assert.equal(fromEnv.value?.privateKeyPem?.trim(), kp.privateKeyPem.trim());

      // Empty --private-key-file rejected
      const emptyOpt = await captureStdio(() =>
        runNodeCli(['connect', '--url', 'wss://cp.example.invalid/ws/node', '--private-key-file', '   '], { env: {} }),
      );
      assert.equal(emptyOpt.code, 2);
      assert.match(emptyOpt.stderr, /must not be empty/i);

      // Mutual exclusion: --token / --token-file / LEAF_NODE_TOKEN with --private-key-file / LEAF_NODE_PRIVATE_KEY_FILE
      const tokPath = path.join(dir, 'node.tok');
      fs.writeFileSync(tokPath, 'tok-secret-123\n', { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(tokPath, 0o600);

      for (const [args, env] of [
        [['connect', '--url', 'wss://cp.example.invalid/ws/node', '--token', 'tok-1', '--private-key-file', validPemPath], {}],
        [['connect', '--url', 'wss://cp.example.invalid/ws/node', '--token-file', tokPath, '--private-key-file', validPemPath], {}],
        [['connect', '--url', 'wss://cp.example.invalid/ws/node', '--private-key-file', validPemPath], { LEAF_NODE_TOKEN: 'tok-env' }],
        [['connect', '--url', 'wss://cp.example.invalid/ws/node', '--token', 'tok-1'], { LEAF_NODE_PRIVATE_KEY_FILE: validPemPath }],
      ] as const) {
        const dual = await captureStdio(() => runNodeCli([...args], { env }));
        assert.equal(dual.code, 2);
        assert.match(dual.stderr, /cannot specify both/i);
      }

      // Symlink rejected
      const symPem = path.join(dir, 'sym.pem');
      fs.symlinkSync(validPemPath, symPem);
      assert.equal((await captureStdio(() => runNodeCli(['connect', '--url', 'wss://cp.example.invalid/ws/node', '--private-key-file', symPem], { env: {} }))).code, 2);

      // Directory rejected
      const dirPem = path.join(dir, 'dir.pem');
      fs.mkdirSync(dirPem, { mode: 0o700 });
      assert.equal((await captureStdio(() => runNodeCli(['connect', '--url', 'wss://cp.example.invalid/ws/node', '--private-key-file', dirPem], { env: {} }))).code, 2);

      // Hardlink (nlink === 2) rejected
      const hlTarget = path.join(dir, 'hl-orig.pem');
      const hlAlias = path.join(dir, 'hl-alias.pem');
      fs.writeFileSync(hlTarget, kp.privateKeyPem, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(hlTarget, 0o600);
      fs.linkSync(hlTarget, hlAlias);
      const hlRes = await captureStdio(() =>
        runNodeCli(['connect', '--url', 'wss://cp.example.invalid/ws/node', '--private-key-file', hlAlias], { env: {} }),
      );
      assert.equal(hlRes.code, 2);
      assert.match(hlRes.stderr, /hardlink/i);

      // Group/world-readable permissions rejected on POSIX
      if (process.platform !== 'win32') {
        for (const badMode of [0o640, 0o604, 0o644]) {
          const permPath = path.join(dir, `perm-${badMode.toString(8)}.pem`);
          fs.writeFileSync(permPath, kp.privateKeyPem, 'utf8');
          fs.chmodSync(permPath, badMode);
          const permRes = await captureStdio(() =>
            runNodeCli(['connect', '--url', 'wss://cp.example.invalid/ws/node', '--private-key-file', permPath], { env: {} }),
          );
          assert.equal(permRes.code, 2);
          assert.match(permRes.stderr, /permissions forbidden/i);
        }
      }

      // Oversized (>16 KB), empty, bad header, multi-block, garbage, and non-Ed25519 (RSA) keys rejected without leaking key content
      const rsaPriv = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      }).privateKey;

      for (const [label, content] of [
        ['empty', '   \n'],
        ['oversized', `${'-----BEGIN '}PRIVATE KEY-----\n${'A'.repeat(16_400)}\n-----END PRIVATE KEY-----\n`],
        ['bad-header', 'not-a-pem-secret-payload'],
        ['multi-block', `${kp.privateKeyPem}\n${kp.privateKeyPem}`],
        ['corrupt-der', '-----BEGIN ' + 'PRIVATE KEY-----\nZZZZZZZZ\n-----END PRIVATE KEY-----\n'],
        ['rsa-key', rsaPriv],
      ] as const) {
        const badFile = path.join(dir, `bad-${label}.pem`);
        fs.writeFileSync(badFile, content, { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') fs.chmodSync(badFile, 0o600);
        const badRes = await captureStdio(() =>
          runNodeCli(['connect', '--url', 'wss://cp.example.invalid/ws/node', '--private-key-file', badFile], { env: {} }),
        );
        assert.equal(badRes.code, 2, `Expected exit 2 for ${label}`);
        assert.equal(badRes.stderr.includes('not-a-pem-secret-payload'), false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. zero-config Stage 1 local LeafSig bootstrap E2E: mints 0600 identity next to LEAF_STATE_DB, executes real turn, and reuses credential on restart', async () => {
    const stack = await startZeroTokenStack();
    try {
      // Unauthenticated local daemon with autoBootstrapLocalIdentity: false MUST fail closed against zero-token Gateway
      await assert.rejects(
        startNodeDaemon({
          nodeId: 'unauth-local',
          url: stack.wsUrl,
          mode: 'local',
          autoBootstrapLocalIdentity: false,
          connectTimeoutMs: 400,
          reconnectBaseMs: 5_000,
          emitLogs: false,
          env: { LEAF_STATE_DB: stack.dbPath, LEAF_KERNEL_SOCK: stack.socketPath, LEAF_TRACES_DIR: stack.tracesDir },
        }),
      );

      // Seed real actor & inbox message in Kernel
      await stack.adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'actor-zc-1', kind: 'worker', name: 'ZeroConfig Worker', status: 'idle', workDir: stack.dir },
      });
      await stack.adminClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-zc-1',
          senderId: 'user',
          kind: 'user_msg',
          readUrgency: 'now',
          payload: { text: 'hello zero-config stage 1' },
        },
      });

      const localEnv: NodeJS.ProcessEnv = {
        LEAF_MODE: 'server',
        LEAF_STATE_DB: stack.dbPath,
        LEAF_KERNEL_SOCK: stack.socketPath,
        LEAF_TRACES_DIR: stack.tracesDir,
        LEAF_MODEL_PROVIDER: 'mock',
      };

      // Boot 1: zero token, zero privateKeyPem, zero dataDir -> co-locates in dirname(LEAF_STATE_DB)
      const daemon1 = await startNodeDaemon({
        nodeId: 'stage1-host',
        url: stack.wsUrl,
        mode: 'local',
        placement: 'server',
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        explicitAgents: true,
        emitLogs: false,
        env: localEnv,
      });

      let firstCredentialId = '';
      let firstPrivateKeyPem = '';
      const expectedIdentityPath = path.join(path.dirname(stack.dbPath), LOCAL_NODE_IDENTITY_FILENAME);
      try {
        assert.equal(fs.existsSync(expectedIdentityPath), true, 'identity file must co-locate with LEAF_STATE_DB');
        if (process.platform !== 'win32') {
          assert.equal(fs.lstatSync(expectedIdentityPath).mode & 0o777, 0o600);
        }
        const savedJson = JSON.parse(fs.readFileSync(expectedIdentityPath, 'utf8')) as {
          nodeId: string;
          privateKeyPem: string;
          publicKeyPem: string;
          updatedAt: number;
        };
        assert.equal(savedJson.nodeId, 'stage1-host');
        assert.ok(savedJson.privateKeyPem.startsWith('-----BEGIN ' + 'PRIVATE KEY-----'));
        assert.ok(savedJson.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----'));
        assert.ok(savedJson.updatedAt > 0);
        firstPrivateKeyPem = savedJson.privateKeyPem;

        const credRes = await stack.adminClient.request<{
          credential: { nodeId: string; credentialId: string; status: string; publicKeyPem: string } | null;
        }>({ op: 'node_credential.get', nodeId: 'stage1-host' });
        assert.ok(credRes.credential);
        assert.equal(credRes.credential.status, 'active');
        assert.equal(credRes.credential.publicKeyPem.trim(), savedJson.publicKeyPem.trim());
        firstCredentialId = credRes.credential.credentialId;

        // Dispatch real turn and verify HostTurnExecutor drains inbox
        const dispatched = stack.gateway.nodeBridge.dispatchTurn('stage1-host', {
          turnId: 'turn-zc-1',
          agentType: 'default',
          actorId: 'actor-zc-1',
          actionScope: makeLeafSigScope('execute turn over zero-config LeafSig local node'),
        });
        assert.equal(dispatched.ok, true);
        await waitForCondition(() => stack.gateway.nodeBridge.getTurnLease('turn-zc-1')?.state === 'completed', 5_000, 15);
        assert.equal(stack.gateway.nodeBridge.getTurnLease('turn-zc-1')?.outcome, 'ok');

        const roStore = new ReadOnlyLocalStore({ dbPath: stack.dbPath, tracesDir: stack.tracesDir });
        try {
          assert.equal(roStore.inbox.peek('actor-zc-1', 10).length, 0);
        } finally {
          roStore.close();
        }
      } finally {
        await daemon1.stop('restart_test');
      }

      // Boot 2: restart with same nodeId & DB -> reuses existing 0600 identity without minting new credential
      const daemon2 = await startNodeDaemon({
        nodeId: 'stage1-host',
        url: stack.wsUrl,
        mode: 'local',
        placement: 'server',
        emitLogs: false,
        env: localEnv,
      });
      try {
        const savedAfter = JSON.parse(fs.readFileSync(expectedIdentityPath, 'utf8')) as { privateKeyPem: string };
        assert.equal(savedAfter.privateKeyPem, firstPrivateKeyPem);
        const credAfter = await stack.adminClient.request<{
          credential: { credentialId: string; status: string } | null;
        }>({ op: 'node_credential.get', nodeId: 'stage1-host' });
        assert.equal(credAfter.credential?.credentialId, firstCredentialId);
        const allCreds = await stack.adminClient.request<{ credentials: unknown[] }>({ op: 'node_credential.list' });
        assert.equal(allCreds.credentials.length, 1, 'Restart must reuse active credential without minting duplicates');
      } finally {
        await daemon2.stop('done');
      }
    } finally {
      await stack.close();
    }
  });

  it('4. re-bootstraps on DB wipe, nodeId change, revocation, key-mismatch, or unsafe file; handles unwritable/missing dataDir & standalone WSS compat', async () => {
    const baseDir = makeTmpDir('leaf-i3519-edge-');
    let stack = await startZeroTokenStack(baseDir);
    const dataDir = path.dirname(stack.dbPath);
    const idPath = path.join(dataDir, LOCAL_NODE_IDENTITY_FILENAME);

    try {
      // Initial bootstrap
      const boot1 = await bootstrapLocalNodeIdentity({
        nodeId: 'edge-node',
        dataDir,
        socketPath: stack.socketPath,
      });
      assert.equal(boot1.reused, false);
      assert.equal(boot1.persisted, true);
      assert.equal(boot1.nodeId, 'edge-node');

      // Direct reuse check
      const boot1Reuse = await bootstrapLocalNodeIdentity({
        nodeId: 'edge-node',
        dataDir,
        socketPath: stack.socketPath,
      });
      assert.equal(boot1Reuse.reused, true);
      assert.equal(boot1Reuse.privateKeyPem, boot1.privateKeyPem);

      // Case A: nodeId changed -> mints fresh identity for new nodeId
      const bootRenamed = await bootstrapLocalNodeIdentity({
        nodeId: 'edge-node-v2',
        dataDir,
        socketPath: stack.socketPath,
      });
      assert.equal(bootRenamed.reused, false);
      assert.equal(bootRenamed.nodeId, 'edge-node-v2');
      assert.notEqual(bootRenamed.privateKeyPem, boot1.privateKeyPem);

      // Case B: DB wiped while local-node-identity.json remains on disk -> detects missing DB credential & re-mints
      await stack.close(true);
      fs.rmSync(stack.dbPath, { force: true });
      fs.rmSync(`${stack.dbPath}-wal`, { force: true });
      fs.rmSync(`${stack.dbPath}-shm`, { force: true });
      stack = await startZeroTokenStack(baseDir);

      const afterWipe = await bootstrapLocalNodeIdentity({
        nodeId: 'edge-node-v2',
        dataDir,
        socketPath: stack.socketPath,
      });
      assert.equal(afterWipe.reused, false);
      assert.equal(afterWipe.nodeId, 'edge-node-v2');
      assert.notEqual(afterWipe.privateKeyPem, bootRenamed.privateKeyPem);

      // Case C: Credential revoked in Kernel -> rotates cleanly, connects over WSS, and subsequent restart reuses rotated identity
      await stack.adminClient.request({ op: 'node_credential.revoke', nodeId: 'edge-node-v2', reason: 'test_rotate' });
      const rotatedDaemon = await startNodeDaemon({
        nodeId: 'edge-node-v2',
        url: stack.wsUrl,
        mode: 'local',
        emitLogs: false,
        env: { LEAF_STATE_DB: stack.dbPath, LEAF_KERNEL_SOCK: stack.socketPath, LEAF_TRACES_DIR: stack.tracesDir },
      });
      const rotatedId = rotatedDaemon.nodeId;
      try {
        // Kernel permits reuse of a revoked ID only with a fresh key.
        assert.equal(rotatedId, 'edge-node-v2');
        assert.ok(stack.gateway.nodeBridge.connectedNodeIds().includes(rotatedId));
      } finally {
        await rotatedDaemon.stop('rotated_check');
      }
      const rotatedReuse = await bootstrapLocalNodeIdentity({
        nodeId: 'edge-node-v2',
        dataDir,
        socketPath: stack.socketPath,
      });
      assert.equal(rotatedReuse.reused, true);
      assert.equal(rotatedReuse.nodeId, rotatedId);
      assert.notEqual(rotatedReuse.publicKeyPem, afterWipe.publicKeyPem);

      // Case D: Key mismatch on disk (valid keypair in file, different publicKeyPem than Kernel DB) -> re-bootstraps
      const rogueKp = generateNodeEd25519Keypair();
      fs.writeFileSync(
        idPath,
        JSON.stringify({ nodeId: rotatedId, requestedNodeId: 'edge-node-v2', ...rogueKp, updatedAt: Date.now() }),
        { mode: 0o600 },
      );
      if (process.platform !== 'win32') fs.chmodSync(idPath, 0o600);
      const afterMismatch = await bootstrapLocalNodeIdentity({
        nodeId: 'edge-node-v2',
        dataDir,
        socketPath: stack.socketPath,
      });
      assert.equal(afterMismatch.reused, false);
      assert.notEqual(afterMismatch.privateKeyPem.trim(), rogueKp.privateKeyPem.trim());

      // Case D2: Insecure 0644 permissions on local-node-identity.json rejected on POSIX & re-bootstrapped to 0600
      if (process.platform !== 'win32') {
        fs.chmodSync(idPath, 0o644);
        const permEvents: Array<Record<string, unknown>> = [];
        const afterPerm = await bootstrapLocalNodeIdentity({
          nodeId: 'edge-node-v2',
          dataDir,
          socketPath: stack.socketPath,
          emit: (e) => permEvents.push(e),
        });
        assert.equal(afterPerm.reused, false);
        assert.ok(permEvents.some((e) => e.reason === 'insecure_permissions'));
        assert.equal(fs.lstatSync(idPath).mode & 0o777, 0o600);
      }

      // Case E: Symlink at local-node-identity.json -> refuses to read or overwrite symlink target, proceeds in-memory
      const victimFile = path.join(baseDir, 'victim.txt');
      fs.writeFileSync(victimFile, 'DO_NOT_TOUCH', 'utf8');
      fs.rmSync(idPath, { force: true });
      fs.symlinkSync(victimFile, idPath);
      const symEvents: Array<Record<string, unknown>> = [];
      const symBoot = await bootstrapLocalNodeIdentity({
        nodeId: 'sym-safe-node',
        dataDir,
        socketPath: stack.socketPath,
        emit: (e) => symEvents.push(e),
      });
      assert.equal(symBoot.persisted, false);
      assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO_NOT_TOUCH');
      assert.ok(symEvents.some((e) => e.event === 'node.identity.persist_warning'));
      fs.rmSync(idPath, { force: true });

      // Case F: Missing dataDir -> emits sanitized persist_warning (never leaking key) and proceeds in-memory
      const missingDirEvents: Array<Record<string, unknown>> = [];
      const memBoot = await bootstrapLocalNodeIdentity({
        nodeId: 'ephemeral-mem-node',
        dataDir: path.join(baseDir, 'does-not-exist-subdir'),
        socketPath: stack.socketPath,
        emit: (e) => missingDirEvents.push(e),
      });
      assert.equal(memBoot.persisted, false);
      assert.ok(memBoot.privateKeyPem.includes('BEGIN PRIVATE KEY'));
      assert.ok(missingDirEvents.some((e) => e.event === 'node.identity.persist_warning'));
      assert.equal(JSON.stringify(missingDirEvents).includes('PRIVATE KEY'), false);

      // Case G: Unreachable socketPath fails fast with descriptive error
      await assert.rejects(
        bootstrapLocalNodeIdentity({
          nodeId: 'no-sock-node',
          dataDir,
          socketPath: path.join(baseDir, 'missing-kernel.sock'),
          timeoutMs: 300,
        }),
        /Failed to bootstrap local LeafSig identity/,
      );

      // Case H: Backward compatibility with standalone ControlPlaneWssServer (no KernelServer) when autoBootstrapLocalIdentity: false or token provided
      const standaloneWss = new ControlPlaneWssServer({ nodeTokens: { 'standalone-1': 'tok-standalone' } });
      const wssAddr = await standaloneWss.listen();
      const mockAdapter: TurnTransportAdapter = {
        mode: 'local',
        transportMode: 'local-fs',
        prepareTurn: async (t) => ({ actorId: t.actorId ?? 'a', sessionId: 's' }),
        executeTurn: async () => ({ outcome: 'ok' }),
        close: async () => {},
      };
      const standaloneDaemon = await startNodeDaemon({
        nodeId: 'standalone-1',
        url: wssAddr.url,
        token: 'tok-standalone',
        mode: 'local',
        transportAdapter: mockAdapter,
        socketPath: path.join(baseDir, 'nonexistent.sock'),
        emitLogs: false,
        env: {},
      });
      try {
        assert.ok(standaloneWss.connectedNodeIds().includes('standalone-1'));
      } finally {
        await standaloneDaemon.stop('done');
        await standaloneWss.close();
      }

      // Also verify IPC client never calls existsSync/stat on socketPath (works over pure net.Server endpoint)
      const mockSockPath = path.join(baseDir, 'pure-ipc.sock');
      const mockIpc = net.createServer((conn) => {
        conn.setEncoding('utf8');
        let buf = '';
        conn.on('data', (chunk: string) => {
          buf += chunk;
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const req = JSON.parse(buf.slice(0, nl)) as { id: string; op: string; nodeId?: string };
            buf = buf.slice(nl + 1);
            if (req.op === 'node_pair.create') {
              conn.write(`${JSON.stringify({ id: req.id, ok: true, data: { ok: true, code: 'lp_mock_123' } })}\n`);
            } else if (req.op === 'node_pair.exchange') {
              conn.write(`${JSON.stringify({ id: req.id, ok: true, data: { ok: true, credential: { nodeId: req.nodeId } } })}\n`);
            }
            nl = buf.indexOf('\n');
          }
        });
      });
      await new Promise<void>((res) => mockIpc.listen(mockSockPath, () => res()));
      try {
        const mockBoot = await bootstrapLocalNodeIdentity({
          nodeId: 'pure-net-node',
          dataDir: path.join(baseDir, 'no-dir'),
          socketPath: mockSockPath,
          emit: () => {},
        });
        assert.equal(mockBoot.nodeId, 'pure-net-node');
      } finally {
        await new Promise<void>((res) => mockIpc.close(() => res()));
      }
    } finally {
      await stack.close();
    }
  });

  it('5. paired Desktop --mode remote-cas CLI E2E: pair -> 0600 --private-key-file -> runNodeCli -> startNodeDaemon + LeafSig HTTP CAS round-trip', async () => {
    const stack = await startZeroTokenStack();
    const desktopDir = makeTmpDir('leaf-i3519-desktop-');
    try {
      // 1. Login owner & create pairing code over Gateway HTTP
      const loginRes = await fetch(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'test-owner-passphrase' }),
      });
      assert.equal(loginRes.status, 200);
      const { token: sessionToken } = (await loginRes.json()) as { token: string };

      const startPair = (await (
        await fetch(`${stack.baseUrl}/api/nodes/pair/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
          body: JSON.stringify({ deviceLabel: 'Desktop-CLI-M4', ttlMs: 60_000 }),
        })
      ).json()) as { code: string };

      const kp = generateNodeEd25519Keypair();
      const exchRes = await fetch(`${stack.baseUrl}/api/nodes/pair/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: startPair.code,
          publicKeyPem: kp.publicKeyPem,
          nodeId: 'desktop-m4-01',
          os: 'darwin',
          arch: 'arm64',
        }),
      });
      assert.equal(exchRes.status, 200);

      // 2. Write 0600 PEM file on Desktop host and seed an input CAS blob on Server tracesDir
      const keyFile = path.join(desktopDir, 'desktop-id.pem');
      fs.writeFileSync(keyFile, kp.privateKeyPem, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(keyFile, 0o600);

      const serverCas = new LocalCasBlobStore({ rootDir: stack.tracesDir, defaultCodec: 'raw' });
      const inputBytes = Buffer.from(JSON.stringify({ task: 'remote-cas-via-leafsig-cli' }), 'utf8');
      const inputSha = serverCas.putSync(inputBytes, { codec: 'raw' }).sha256;
      const expectedOutputBytes = Buffer.from('desktop-leafsig-deliverable-output', 'utf8');
      const expectedOutputSha = computeSha256(expectedOutputBytes);

      // 3. Invoke real `runNodeCli` with `--mode remote-cas --private-key-file` wired into `startNodeDaemon`
      //    (NO custom remoteBlobSync passed -> exercises automatic LeafSig WSS + automatic CasHttpBlobSyncAdapter!)
      const daemonRef: { value: Awaited<ReturnType<typeof startNodeDaemon>> | null } = { value: null };
      const cliCode = await runNodeCli(
        [
          'connect',
          '--mode',
          'remote-cas',
          '--url',
          stack.wsUrl,
          '--node-id',
          'desktop-m4-01',
          '--private-key-file',
          keyFile,
          '--data-dir',
          desktopDir,
          '--agent',
          'agy-cli:2',
        ],
        {
          env: {},
          connectRuntime: async (params) => {
            daemonRef.value = await startNodeDaemon({
              nodeId: params.nodeId,
              url: params.url,
              token: params.token,
              privateKeyPem: params.privateKeyPem,
              mode: params.mode,
              placement: params.placement,
              runtimes: params.runtimes,
              explicitAgents: params.explicitAgents,
              dataDir: params.dataDir,
              emitLogs: false,
              env: {},
              executeRemoteTurn: async (_turn, prepared, _signal, blobStore) => {
                const hydratedPath = prepared.hydratedBlobPaths?.get(inputSha);
                assert.ok(hydratedPath && fs.existsSync(hydratedPath), 'Desktop must pull input blob via LeafSig HTTP CAS');
                assert.deepEqual(fs.readFileSync(hydratedPath), inputBytes);
                const written = blobStore.putSync(expectedOutputBytes);
                return { outcome: 'ok', outputSha256: written.sha256 };
              },
            });
            return 0;
          },
        },
      );
      assert.equal(cliCode, 0);
      assert.ok(daemonRef.value);

      try {
        assert.ok(stack.gateway.nodeBridge.connectedNodeIds().includes('desktop-m4-01'));
        const dispatched = stack.gateway.nodeBridge.dispatchTurn('desktop-m4-01', {
          turnId: 'turn-desktop-cas-1',
          agentType: 'agy-cli',
          actionScope: makeLeafSigScope('execute paired desktop remote-cas turn'),
          blobRefs: [inputSha],
        });
        assert.equal(dispatched.ok, true);

        await waitForCondition(
          () => stack.gateway.nodeBridge.getTurnLease('turn-desktop-cas-1')?.state === 'completed',
          5_000,
          15,
        );
        assert.equal(stack.gateway.nodeBridge.getTurnLease('turn-desktop-cas-1')?.outcome, 'ok');

        // Verify output blob was uploaded back to Gateway tracesDir via LeafSig HTTP PUT /api/node/cas/:sha256
        const uploadedOnServer = serverCas.getSync(expectedOutputSha);
        assert.ok(uploadedOnServer, 'Desktop remote-cas finalizeTurn must push output blob to Gateway CAS');
        assert.deepEqual(uploadedOnServer.data, expectedOutputBytes);
      } finally {
        await daemonRef.value.stop('desktop_test_done');
      }

      // 4. Real subprocess E2E: `leaf.ts node connect --mode remote-cas --private-key-file` + Stage 1 `--mode local` SIGTERM exit 0
      for (const subCase of [
        {
          nodeId: 'desktop-m4-01',
          args: ['node', 'connect', '--mode', 'remote-cas', '--url', stack.wsUrl, '--node-id', 'desktop-m4-01', '--private-key-file', keyFile, '--data-dir', desktopDir, '--drain-ms', '50'],
          env: { PATH: process.env.PATH ?? '' },
        },
        {
          nodeId: 'stage1-systemd-subproc',
          args: ['node', 'connect', '--mode', 'local', '--placement', 'server'],
          env: {
            PATH: process.env.PATH ?? '',
            LEAF_MODE: 'server',
            LEAF_NODE_ID: 'stage1-systemd-subproc',
            LEAF_CONTROL_PLANE_URL: stack.wsUrl,
            LEAF_STATE_DB: stack.dbPath,
            LEAF_KERNEL_SOCK: stack.socketPath,
            LEAF_TRACES_DIR: stack.tracesDir,
            LEAF_NODE_DRAIN_MS: '50',
          },
        },
      ]) {
        await waitForCondition(() => !stack.gateway.nodeBridge.connectedNodeIds().includes(subCase.nodeId), 3_000, 15);
        const child = spawn(process.execPath, [LEAF_CLI_ENTRY, ...subCase.args], {
          env: subCase.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let childOut = '';
        let childErr = '';
        child.stdout.on('data', (c: Buffer) => { childOut += c.toString('utf8'); });
        child.stderr.on('data', (c: Buffer) => { childErr += c.toString('utf8'); });
        const exitPromise = new Promise<number | null>((resolve) => {
          child.once('exit', (code) => resolve(code));
        });
        try {
          await waitForCondition(
            () => stack.gateway.nodeBridge.connectedNodeIds().includes(subCase.nodeId) && childOut.includes('"node.ready"'),
            8_000,
            20,
          );
          child.kill('SIGTERM');
          const exitCode = await exitPromise;
          assert.equal(exitCode, 0, `Expected exit 0 for ${subCase.nodeId}, got ${exitCode} (${childErr})`);
        } finally {
          if (child.exitCode === null) child.kill('SIGKILL');
        }
      }
    } finally {
      fs.rmSync(desktopDir, { recursive: true, force: true });
      await stack.close();
    }
  });

  it('6. Round-1 review regressions (B1–B4,–): non-SAFE nodeId, symlinked dataDir, standalone custom adapter, >95B socket shortening, and fail-fast nodeId/PEM checks', async () => {
    const stack = await startZeroTokenStack();
    const extraDir = makeTmpDir('leaf-i3519-r1-');
    try {
      // (4 / B4) >95-byte explicitSock shortened deterministically via resolveIpcEndpoint
      const v4Db = path.resolve(extraDir, 'v4', 'state.db');
      const longExplicitSock = path.join(extraDir, 'very-deeply-nested-socket-directory-alpha-beta-gamma-delta-epsilon-zeta', 'kernel-control-plane.sock');
      assert.ok(Buffer.byteLength(longExplicitSock, 'utf8') > 95);
      const resolvedLong = resolveLocalPaths({ dbPath: v4Db, socketPath: longExplicitSock }, {});
      const expectedShort = resolveIpcEndpoint({ explicit: longExplicitSock, dataDir: path.dirname(v4Db), role: 'kernel' }).address;
      assert.equal(resolvedLong.socketPath, expectedShort);
      if (process.platform !== 'win32') {
        assert.ok(Buffer.byteLength(resolvedLong.socketPath, 'utf8') <= 92);
      }

      // (1 / B1 +) non-SAFE_LEAF_NODE_ID_RE hostnames (spaces/apostrophes/parens, >70-char FQDN, control chars)
      // bootstrap cleanly, reuse assigned nodeId on restart without churn, and pass effectiveNodeId to HostTurnExecutor
      const longFqdn = 'worker-pod-0123456789.very-long-k8s-namespace-subdomain.svc.cluster.local.example.internal';
      assert.ok(longFqdn.length > 70);
      assert.equal(SAFE_LEAF_NODE_ID_RE.test(normalizeCandidateNodeId("___")), true);

      for (const [idx, rawHost] of [
        "Alice's MacBook Pro (2026)",
        longFqdn,
        "__cloud-host\r\nlabel\x00test__",
      ].entries()) {
        const hostDir = path.join(extraDir, `host-${idx}`);
        fs.mkdirSync(hostDir, { recursive: true });
        const first = await bootstrapLocalNodeIdentity({
          nodeId: rawHost,
          dataDir: hostDir,
          socketPath: stack.socketPath,
        });
        assert.equal(first.reused, false);
        assert.equal(first.persisted, true);
        assert.equal(SAFE_LEAF_NODE_ID_RE.test(first.nodeId), true, `Expected valid LeafSig nodeId, got "${first.nodeId}"`);

        const second = await bootstrapLocalNodeIdentity({
          nodeId: rawHost,
          dataDir: hostDir,
          socketPath: stack.socketPath,
        });
        assert.equal(second.reused, true);
        assert.equal(second.nodeId, first.nodeId);
        assert.equal(second.privateKeyPem, first.privateKeyPem);
      }

      // Full startNodeDaemon with raw macOS-style hostname verifies HostTurnExecutor.workerId === daemon.nodeId
      const macDataDir = path.join(extraDir, 'mac-daemon-data');
      fs.mkdirSync(macDataDir, { recursive: true });
      const macDaemon = await startNodeDaemon({
        nodeId: "Bob's Studio Ultra (2026)",
        url: stack.wsUrl,
        mode: 'local',
        dataDir: macDataDir,
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        emitLogs: false,
        env: {},
      });
      try {
        assert.equal(SAFE_LEAF_NODE_ID_RE.test(macDaemon.nodeId), true);
        assert.equal(macDaemon.transportAdapter.hostExecutor?.workerId, macDaemon.nodeId);
        assert.ok(stack.gateway.nodeBridge.connectedNodeIds().includes(macDaemon.nodeId));
      } finally {
        await macDaemon.stop('b1_nb4_done');
      }

      // (2 / B2) Symlinked dataDir (`cutover/current -> ./v4`) persists & reuses local-node-identity.json without churn
      const cutoverRoot = path.join(extraDir, 'cutover');
      const realV4Dir = path.join(cutoverRoot, 'v4');
      const currentLink = path.join(cutoverRoot, 'current');
      fs.mkdirSync(realV4Dir, { recursive: true });
      fs.symlinkSync('./v4', currentLink, 'dir');

      const symDirBoot1 = await bootstrapLocalNodeIdentity({
        nodeId: 'cutover-symlink-node',
        dataDir: currentLink,
        socketPath: stack.socketPath,
      });
      assert.equal(symDirBoot1.persisted, true);
      assert.equal(symDirBoot1.reused, false);
      assert.equal(fs.existsSync(path.join(realV4Dir, LOCAL_NODE_IDENTITY_FILENAME)), true);

      const symDirBoot2 = await bootstrapLocalNodeIdentity({
        nodeId: 'cutover-symlink-node',
        dataDir: currentLink,
        socketPath: stack.socketPath,
      });
      assert.equal(symDirBoot2.reused, true);
      assert.equal(symDirBoot2.nodeId, symDirBoot1.nodeId);
      assert.equal(symDirBoot2.privateKeyPem, symDirBoot1.privateKeyPem);

      // (3 / B3) Standalone ControlPlaneWssServer + custom transportAdapter WITHOUT token, KernelServer, or autoBootstrapLocalIdentity flag
      const openWss = new ControlPlaneWssServer({});
      const openWssAddr = await openWss.listen();
      const customAdapter: TurnTransportAdapter = {
        mode: 'local',
        transportMode: 'local-fs',
        prepareTurn: async (t) => ({ actorId: t.actorId ?? 'a', sessionId: 's' }),
        executeTurn: async () => ({ outcome: 'ok' }),
        close: async () => {},
      };
      const zeroAuthStandalone = await startNodeDaemon({
        nodeId: 'standalone-open-node',
        url: openWssAddr.url,
        mode: 'local',
        transportAdapter: customAdapter,
        socketPath: path.join(extraDir, 'no-kernel-here.sock'),
        emitLogs: false,
        env: {},
      });
      try {
        assert.ok(openWss.connectedNodeIds().includes('standalone-open-node'));
      } finally {
        await zeroAuthStandalone.stop('b3_standalone_done');
        await openWss.close();
      }

      // B3 prod test-guard blocks `/run/leaf/kernel.sock` and `/var/lib/leaf` during test runs
      if (process.platform !== 'win32') {
        await assert.rejects(
          new LazyKernelUdsRpcClient('/run/leaf/kernel.sock', 200).request({ op: 'node.list' }),
          /TEST_PROD_GUARD_BLOCKED/,
        );
        await assert.rejects(
          bootstrapLocalNodeIdentity({ nodeId: 'prod-guard-1', dataDir: extraDir, socketPath: '/run/leaf/kernel.sock' }),
          /TEST_PROD_GUARD_BLOCKED/,
        );
        await assert.rejects(
          bootstrapLocalNodeIdentity({ nodeId: 'prod-guard-2', dataDir: '/var/lib/leaf', socketPath: stack.socketPath }),
          /TEST_PROD_GUARD_BLOCKED/,
        );
      }

      // (5 / +) Invalid --node-id with --private-key-file fails fast; whitespace privateKeyPem rejected; CasHttpBlobSyncAdapter signs reverse-proxy prefix pathname
      const kp = generateNodeEd25519Keypair();
      const pemFile = path.join(extraDir, 'nb5.pem');
      fs.writeFileSync(pemFile, kp.privateKeyPem, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(pemFile, 0o600);

      let connectCalled = false;
      for (const badId of ["Alice's Bad Id!", '_leading_underscore', 'x'.repeat(65)]) {
        const badIdRes = await captureStdio(() =>
          runNodeCli(
            ['connect', '--mode', 'remote-cas', '--url', 'wss://cp.example.invalid/ws/node', '--node-id', badId, '--private-key-file', pemFile],
            { env: {}, connectRuntime: async () => { connectCalled = true; return 0; } },
          ),
        );
        assert.equal(badIdRes.code, 2);
        assert.match(badIdRes.stderr, /Invalid --node-id/i);
      }
      assert.equal(connectCalled, false);

      await assert.rejects(
        startNodeDaemon({ nodeId: 'valid-id', url: stack.wsUrl, privateKeyPem: '   \n  ', mode: 'remote-cas', emitLogs: false, env: {} }),
        /privateKeyPem must not be empty/,
      );
      await assert.rejects(
        startNodeDaemon({ nodeId: 'bad id!', url: stack.wsUrl, privateKeyPem: kp.privateKeyPem, mode: 'remote-cas', emitLogs: false, env: {} }),
        /Invalid nodeId/,
      );

      // CasHttpBlobSyncAdapter signs full pathname when baseUrl includes reverse-proxy prefix
      const sampleSha = 'a'.repeat(64);
      let capturedUrl = '';
      let capturedAuth = '';
      const prefixedCas = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://cp.example.invalid/leaf-proxy',
        nodeId: 'prefixed-cas-node',
        privateKeyPem: kp.privateKeyPem,
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          capturedUrl = String(input);
          capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? '';
          return new Response(null, { status: 200 });
        }) as typeof fetch,
      });
      assert.equal(await prefixedCas.head(sampleSha), true);
      assert.equal(capturedUrl, `https://cp.example.invalid/leaf-proxy/api/node/cas/${sampleSha}`);
      const verified = await verifyLeafSigRequest({
        authorization: capturedAuth,
        method: 'HEAD',
        path: `/leaf-proxy/api/node/cas/${sampleSha}`,
        resolveCredential: () => ({ publicKeyPem: kp.publicKeyPem, status: 'active' }),
      });
      assert.equal(verified.ok, true);
    } finally {
      fs.rmSync(extraDir, { recursive: true, force: true });
      await stack.close();
    }
  });
});
