import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { LocalFsTurnTransportAdapter } from '../../cli/src/node-transport-adapters.ts';
import { createDefaultRemoteCasTurnExecutor } from '../../cli/src/remote-cas-turn-executor.ts';
import { KernelClient, KernelServer, openKernelDb, type BoundaryRequest } from '../../kernel/src/index.ts';
import {
  DEFAULT_NODE_GOALS_TURN_MAX_DURATION_MS,
  DEFAULT_NODE_TURN_MAX_DURATION_MS,
  DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS,
  GatewayNodeTurnDispatcher,
  LeafNodeClient,
  LocalCasBlobStore,
  MAX_NODE_TURN_MAX_DURATION_MS,
  MAX_REMOTE_NODE_TURN_TIMEOUT_MS,
  NodeCasPolicy,
  RuntimeDriverRegistry,
  applyWorkspaceAsync,
  buildActorTurnAssignInput,
  cleanWorktreeHead,
  computeSha256,
  encodeFrame,
  execGitAsync,
  packageWorkspaceAsync,
  queryAdoptedActorInboxSeqsFromDb,
  queryRunnableActorsFromDb,
  remoteContextAsync,
  resolveNodeTurnMaxDurationMs,
  resolveRemoteNodeTurnTimeoutMs,
  validateFrame,
  type NodeTurnResultRecord,
  type RegisteredNodeState,
  type RunnableQueryStmtCache,
  type RuntimeDriver,
  type TransportConnection,
  type TurnAssignFrame,
  type TurnCompleteAckFrame,
} from '../../node/src/index.ts';
import { RuntimeCapacity } from '../../runner/src/runtime-capacity.ts';
import { createHostTurnExecutor, type HostExecuteTurnInput, type HostTurnExecutor } from '../../runner/src/index.ts';
import { inboundToInboxPost } from '../src/adapters/interface.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { startGateway } from '../src/server.ts';
import { sleep, waitFor } from './helpers/async.ts';
import { createMockBridge, makeNode } from './helpers/bridge.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir, makeTmpEnv } from './helpers/tmp.ts';

function makeRemoteNode(nodeId: string, overrides: Partial<RegisteredNodeState> = {}): RegisteredNodeState {
  return makeNode(
    nodeId,
    [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
    {
      os: 'darwin',
      arch: 'arm64',
      placement: 'desktop',
      transportMode: 'remote-cas',
      capabilities: ['gpu-metal', 'browser'],
      ...overrides,
    },
  );
}

function workspaceFixture(t: TestContext) {
  const tmp = makeTmpDir('leaf-cas-ws-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, 'project');
  fs.mkdirSync(dir);
  const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
  const store = { cas, excluded: [] as string[], uploadsDir: path.join(tmp, 'uploads') };
  const snapshot = async (writeScope?: string[]) => {
    const { binding, files } = (await packageWorkspaceAsync(store, dir, () => assert.fail('unexpected truncation')))!;
    const manifest = cas.putSync(JSON.stringify({ files })).sha256;
    const receipt = { turnId: 'turn', actorId: 'worker', nodeId: 'peer', outcome: 'ok' as const, completedAt: 1 };
    return async (artifacts: unknown[]) => {
      const outputSha256 = cas.putSync(JSON.stringify({ schemaVersion: 1, ...receipt, artifacts, inputBlobRefs: [manifest] })).sha256;
      await applyWorkspaceAsync(store, { ...binding, manifest, writeScope }, { ...receipt, outputSha256 });
    };
  };
  const added = (name: string) => ({ path: name, action: 'added', sizeBytes: 3, sha256: cas.putSync('new').sha256 });
  return { dir, tmp, store, snapshot, added };
}

async function setupCasPolicyStack(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const stack = await startGatewayStack({
    gatewayOptions: { nodeTokens: { alpha: 'alpha-secret', beta: 'beta-secret' }, env },
  });
  t.after(stack.cleanup);
  const request = (node: string, method: string, sha: string, body?: string) =>
    fetch(`${stack.baseUrl}/api/node/cas/${sha}`, {
      method,
      headers: { Authorization: `Bearer ${node}-secret` },
      body,
    });
  const put = (node: string, data: string) => request(node, 'PUT', computeSha256(Buffer.from(data)), data);
  return { ...stack, request, put };
}

describe('Node turn --goals/--timeout ceiling & forwarding', () => {
  it('resolveNodeTurnMaxDurationMs matches runner timeout policy precedence and clamps upper bound', () => {
    assert.equal(DEFAULT_NODE_TURN_MAX_DURATION_MS, 10_800_000);
    assert.equal(DEFAULT_NODE_GOALS_TURN_MAX_DURATION_MS, 14_400_000);
    assert.equal(resolveNodeTurnMaxDurationMs({ baseMaxDurationMs: 10_800_000, goalsMaxDurationMs: 14_400_000 }), 10_800_000);
    assert.equal(resolveNodeTurnMaxDurationMs({ baseMaxDurationMs: 1_800_000, goalsMaxDurationMs: 14_400_000, goals: true }), 14_400_000);
    assert.equal(resolveNodeTurnMaxDurationMs({ baseMaxDurationMs: 1_800_000, goalsMaxDurationMs: 14_400_000, timeoutMs: 7_200_000 }), 7_200_000);
    assert.equal(resolveNodeTurnMaxDurationMs({ baseMaxDurationMs: 1_800_000, goalsMaxDurationMs: 14_400_000, goals: true, timeoutMs: 21_600_000 }), 21_600_000);
    assert.equal(resolveNodeTurnMaxDurationMs({ baseMaxDurationMs: 1_800_000, goalsMaxDurationMs: 14_400_000, goals: true, timeoutMs: 5_400_000 }), 5_400_000);
    assert.equal(resolveNodeTurnMaxDurationMs({ baseMaxDurationMs: 0, goalsMaxDurationMs: 14_400_000, goals: true }), 0);
    assert.equal(resolveNodeTurnMaxDurationMs({ baseMaxDurationMs: 0, goalsMaxDurationMs: 14_400_000, timeoutMs: 60_000 }), 60_000);
    assert.equal(resolveNodeTurnMaxDurationMs({ baseMaxDurationMs: 1_800_000, goalsMaxDurationMs: 14_400_000, timeoutMs: 999_999_999_999 }), MAX_NODE_TURN_MAX_DURATION_MS);
  });

  it('forwards goals and timeoutMs cleanly through buildActorTurnAssignInput and TurnAssignFrame protocol validation', () => {
    const assign = buildActorTurnAssignInput(
      { actorId: 'del-model-goals', kind: 'worker', model: 'delegate:codex', goals: true, timeoutMs: 7_200_000 },
      'codex',
      'gw-turn-goals-1',
      'delegate:codex',
    );
    assert.equal(assign.goals, true);
    assert.equal(assign.timeoutMs, 7_200_000);

    const validated = validateFrame({ type: 'turn.assign', ...assign, leaseEpoch: 1, ts: 123_456 }) as TurnAssignFrame;
    assert.equal(validated.goals, true);
    assert.equal(validated.timeoutMs, 7_200_000);

    assert.throws(() => validateFrame({ type: 'turn.assign', turnId: 'gw-bad-1', leaseEpoch: 1, ts: 1, agentType: 'codex', actionScope: 'actor_turn: kind=worker', timeoutMs: 0 }));
    assert.throws(() => validateFrame({ type: 'turn.assign', turnId: 'gw-bad-2', leaseEpoch: 1, ts: 1, agentType: 'codex', actionScope: 'actor_turn: kind=worker', goals: 'yes' }));
  });

  it('SQLite -> GatewayNodeTurnDispatcher honors --goals (4h), --timeout (2h), --effort persistent, Turn 2+ recovery, root delegation, and blocks self-escalation', async (t) => {
    const { dir, dbPath } = makeTmpEnv('leaf-goals-timeout-');
    const wtGoals = path.join(dir, 'xwt', 'repo', 'w-goals');
    const wtTimeout = path.join(dir, 'xwt', 'repo', 'w-timeout');
    fs.mkdirSync(wtGoals, { recursive: true });
    fs.mkdirSync(wtTimeout, { recursive: true });
    const kdb = openKernelDb(dbPath);
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    let nowMs = 1_000_000;
    const releasedLeaseIds: string[] = [];

    kdb.inTransaction(() => {
      const insActor = kdb.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, workspace_json, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, 0, ?, ?)`,
      );
      insActor.run('agent1', 'root', 'Master', 'agy/gemini-4-neon', dir, null, nowMs);
      insActor.run('root-2', 'root', 'Second root', 'agy/gemini-4-neon', dir, null, nowMs);
      insActor.run('w-goals', 'worker', 'Goals Worker', 'delegate:codex', wtGoals, JSON.stringify({ kind: 'worktree', id: 'w-goals', root: wtGoals, repo: dir, branch: 'leaf/w-goals', writeScope: ['.'] }), nowMs);
      insActor.run('w-timeout', 'worker', 'Timeout Worker', 'delegate:agy', wtTimeout, JSON.stringify({ kind: 'worktree', id: 'w-timeout', root: wtTimeout, repo: dir, branch: 'leaf/w-timeout', writeScope: ['.'] }), nowMs);
      insActor.run('w-persistent', 'worker', 'Persistent Worker', 'delegate:codex', dir, null, nowMs);
      insActor.run('w-normal', 'worker', 'Normal Worker', 'delegate:agy', dir, null, nowMs);
      insActor.run('w-turn2', 'worker', 'Turn2 Worker', 'delegate:codex', dir, null, nowMs);
      insActor.run('w-root-del', 'worker', 'Proj Delegated', 'delegate:agy', dir, null, nowMs);
      insActor.run('w-self-escalate', 'worker', 'Self Escalate', 'delegate:agy', dir, null, nowMs);

      const insInbox = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES (?, ?, ?, ?, 'now', ?, ?, ?)`,
      );
      insInbox.run('w-goals', 'agent1', 'delegate', JSON.stringify({ cli: 'codex', goal: 'deep research', goals: true }), nowMs - 100, null, nowMs - 100);
      insInbox.run('w-timeout', 'agent1', 'delegate', JSON.stringify({ cli: 'agy', goal: 'full build', timeoutMs: 7_200_000 }), nowMs - 90, null, nowMs - 90);
      insInbox.run('w-persistent', 'agent1', 'delegate', JSON.stringify({ cli: 'codex', goal: 'persistent refactor', effort: 'persistent' }), nowMs - 80, null, nowMs - 80);
      insInbox.run('w-normal', 'agent1', 'delegate', JSON.stringify({ cli: 'agy', goal: 'quick fix' }), nowMs - 70, null, nowMs - 70);
      insInbox.run('w-turn2', 'agent1', 'delegate', JSON.stringify({ cli: 'codex', goal: 'phase 1', goals: true }), nowMs - 500, nowMs - 400, nowMs - 500);
      insInbox.run('w-turn2', 'agent1', 'message', JSON.stringify({ body: 'continue phase 2' }), nowMs - 60, null, nowMs - 60);
      insInbox.run('w-root-del', 'root-2', 'delegate', JSON.stringify({ cli: 'agy', goal: 'root task', goals: true, timeoutMs: 5_400_000 }), nowMs - 50, null, nowMs - 50);
      insInbox.run('w-self-escalate', 'w-self-escalate', 'delegate', JSON.stringify({ cli: 'agy', goal: 'self extend', goals: true, timeoutMs: 86_400_000, sandboxMode: 'workspace_write', requiredCapabilities: ['gpu-metal'] }), nowMs - 40, null, nowMs - 40);
    });

    const cache: RunnableQueryStmtCache = { runnableStmt: null, inboxMetaStmt: null, initialized: false };
    const byId = new Map(queryRunnableActorsFromDb(kdb.raw, cache, nowMs, 30_000, 64).map((r) => [r.actorId, r]));
    assert.equal(byId.get('w-goals')?.goals, true);
    assert.equal(byId.get('w-goals')?.timeoutMs, undefined);
    assert.equal(byId.get('w-timeout')?.timeoutMs, 7_200_000);
    assert.equal(byId.get('w-persistent')?.effort, 'persistent');
    assert.equal(byId.get('w-persistent')?.goals, undefined);
    assert.equal(byId.get('w-normal')?.goals, undefined);
    assert.equal(byId.get('w-turn2')?.goals, true);
    assert.equal(byId.get('w-root-del')?.goals, true);
    assert.equal(byId.get('w-root-del')?.timeoutMs, 5_400_000);
    assert.equal(byId.get('w-self-escalate')?.sandboxMode, undefined);
    assert.equal(byId.get('w-self-escalate')?.requiredCapabilities, undefined);
    assert.equal(byId.get('w-self-escalate')?.goals, undefined);
    assert.equal(byId.get('w-self-escalate')?.timeoutMs, undefined);

    const node = makeNode(
      'node-long-1',
      [
        { agentType: 'agy', maxConcurrency: 8, availableConcurrency: 8, health: 'healthy' },
        { agentType: 'codex', maxConcurrency: 8, availableConcurrency: 8, health: 'healthy' },
      ],
      { lastSeenAt: nowMs },
    );
    const { bridge, dispatches, cancelledTurns } = createMockBridge([node], { now: () => nowMs });
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: { db: kdb.raw },
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') {
          return {
            ok: true,
            reacquired: false,
            lease: {
              leaseId: String(req.leaseId), nodeId: String(req.nodeId), actorId: String(req.actorId), turnId: String(req.turnId),
              worktreePath: String(req.worktreePath), branch: req.branch ?? null, leaseEpoch: 1, status: 'active',
              acquiredAt: nowMs, heartbeatAt: nowMs, expiresAt: nowMs + 60_000, releasedAt: null,
            },
          } as T;
        }
        if (req.op === 'worktree_lease.release') { releasedLeaseIds.push(String(req.leaseId)); return { ok: true, released: true } as T; }
        return { ok: true } as T;
      },
      now: () => nowMs,
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 7);
    const frameByActor = new Map(dispatches.map((d) => [d.frame.actorId!, d.frame]));
    assert.equal(frameByActor.get('w-goals')!.goals, true);
    assert.equal(frameByActor.get('w-timeout')!.timeoutMs, 7_200_000);
    assert.equal(frameByActor.get('w-persistent')!.effort, 'persistent');
    assert.equal(frameByActor.get('w-persistent')!.goals, undefined);
    assert.equal(frameByActor.get('w-turn2')!.goals, true);
    assert.equal(frameByActor.get('w-root-del')!.goals, true);
    assert.equal(frameByActor.get('w-root-del')!.timeoutMs, 5_400_000);
    assert.equal(frameByActor.get('w-normal')!.goals, undefined);
    assert.equal(frameByActor.get('w-normal')!.timeoutMs, undefined);

    const goalsLeaseId = frameByActor.get('w-goals')!.worktreeLeaseId!;
    const timeoutLeaseId = frameByActor.get('w-timeout')!.worktreeLeaseId!;
    for (const frame of frameByActor.values()) dispatcher.onTurnAck(frame.turnId, true);
    kdb.raw.prepare('UPDATE inbox SET drained_at = ? WHERE drained_at IS NULL').run(nowMs);

    const cancelledActorIds = () =>
      cancelledTurns
        .filter((c) => c.reason === 'turn_timeout')
        .map((c) => [...frameByActor.entries()].find(([, f]) => f.turnId === c.turnId)?.[0]);

    nowMs += 5_400_000;
    await dispatcher.tickOnce();
    assert.deepEqual(new Set(cancelledActorIds()), new Set(['w-root-del']));
    assert.equal(releasedLeaseIds.includes(goalsLeaseId), false);
    assert.equal(releasedLeaseIds.includes(timeoutLeaseId), false);

    nowMs += 1_800_000;
    await dispatcher.tickOnce();
    assert.deepEqual(new Set(cancelledActorIds()), new Set(['w-root-del', 'w-timeout']));
    assert.equal(releasedLeaseIds.includes(goalsLeaseId), false);

    nowMs += 3_600_000;
    await dispatcher.tickOnce();
    assert.deepEqual(new Set(cancelledActorIds()), new Set(['w-normal', 'w-self-escalate', 'w-root-del', 'w-timeout']));
    assert.equal(releasedLeaseIds.includes(goalsLeaseId), false);

    nowMs += 3_600_000;
    await dispatcher.tickOnce();
    assert.deepEqual(new Set(cancelledActorIds()), new Set(['w-normal', 'w-self-escalate', 'w-root-del', 'w-timeout', 'w-goals', 'w-persistent', 'w-turn2']));

    await dispatcher.stop();
    assert.ok(releasedLeaseIds.includes(timeoutLeaseId));
    assert.ok(releasedLeaseIds.includes(goalsLeaseId));
  });

  it('preserves --goals ceiling across post-restart worktree lease adoption', async (t) => {
    const { dir, dbPath } = makeTmpEnv('leaf-goals-adopt-');
    const kdb = openKernelDb(dbPath);
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const acquiredAt = 1_000_000;
    const nowMs = acquiredAt + 45 * 60_000;
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', 'agy/gemini-4-neon', ?, 0, ?), ('w-adopted-goals', 'worker', 'Adopted Goals', 'running', 'delegate:codex', ?, 0, ?)`)
        .run(dir, acquiredAt, dir, acquiredAt);
      kdb.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('w-adopted-goals', 'agent1', 'delegate', ?, 'now', ?, ?, ?)`)
        .run(JSON.stringify({ cli: 'codex', goal: '4h deep task', goals: true }), acquiredAt, acquiredAt, acquiredAt);
    });

    const node = makeNode('node-adopt-1', [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 1, health: 'healthy' }], { lastSeenAt: nowMs });
    const { bridge, cancelledTurns, leaseMachine } = createMockBridge([node], { now: () => nowMs });
    leaseMachine.adoptActiveLease('gw-turn-adopted-1', 'node-adopt-1', 1, nowMs);

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: { db: kdb.raw },
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.list') {
          return { leases: [{ leaseId: 'wl-adopted-1', leaseEpoch: 1, nodeId: 'node-adopt-1', actorId: 'w-adopted-goals', turnId: 'gw-turn-adopted-1', worktreePath: dir, status: 'active', acquiredAt, heartbeatAt: nowMs, expiresAt: nowMs + 60_000 }] } as T;
        }
        return { ok: true } as T;
      },
      now: () => nowMs,
      env: {},
    });

    dispatcher.onNodeRegistered(node);
    await dispatcher.tickOnce();
    assert.equal(cancelledTurns.length, 0);
    assert.deepEqual(dispatcher.getActiveActorTurn('w-adopted-goals'), { turnId: 'gw-turn-adopted-1', nodeId: 'node-adopt-1', startedAt: acquiredAt });
    await dispatcher.stop();
  });

  it('requeues busy local-fs turns across WSS without consuming input or counting a failure', async t => {
    const results: NodeTurnResultRecord[] = [];
    const stack = await startGatewayStack({ gatewayOptions: {
      nodeTokens: { peer: 'peer-token' }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      nodeTurnDispatcher: { tickMs: 30, nackCooldownMs: 100, baseBackoffMs: 30_000, onTurnResult: r => results.push(r) },
    } });
    const { db, gateway } = stack;
    const adapter = new LocalFsTurnTransportAdapter({
      ensureConnected: async () => {},
      store: { actors: { get: () => null } },
      executeTurn: async () => ({ summary: { status: 'busy', reason: 'runtime_at_capacity', drainedInboxSeqs: [] } }),
    } as unknown as HostTurnExecutor, 'peer');
    const attempts: string[] = [];
    const backoffsAtAck: number[] = [];
    const adapterOutcomes: string[] = [];
    const client = new LeafNodeClient({
      nodeId: 'peer', url: stack.wsUrl, authToken: 'peer-token', os: 'linux', arch: 'x64', transportMode: 'local-fs',
      runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async (turn, signal) => {
        attempts.push(turn.turnId);
        if (attempts.length > 2) return { outcome: 'error', error: 'driver_failed' };
        const result = await adapter.executeTurn(turn, await adapter.prepareTurn(turn), signal);
        adapterOutcomes.push(result.outcome);
        return result;
      },
    });
    client.onNotify(f => {
      if (f.type === 'turn.complete_ack') backoffsAtAck.push(gateway.nodeTurnDispatcher.getMetrics().backedOffActors);
    });
    t.after(async () => { await client.close(); await stack.cleanup(); });
    await client.connect(5_000);
    const now = Date.now();
    db.inTransaction(() => {
      db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, read_only, updated_at)
        VALUES ('queued', 'worker', 'Queued', 'idle', 'codex-cli/gpt-5', 0, ?)`).run(now);
      db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
        VALUES ('queued', 'root', 'message', '{"text":"start"}', 'now', ?, ?)`).run(now, now);
    });
    await waitFor(() => backoffsAtAck.length >= 3, 5_000);
    assert.deepEqual(adapterOutcomes, ['busy', 'busy']);
    assert.deepEqual(backoffsAtAck, [0, 0, 1]);
    assert.equal(gateway.getNodeTurnResult(attempts[0]!), null);
    assert.equal(gateway.getNodeTurnResult(attempts[1]!), null);
    assert.equal(db.raw.prepare("SELECT drained_at FROM inbox WHERE target_actor_id='queued'").get()?.drained_at, null);
    assert.deepEqual(results.map(r => [r.turnId, r.outcome, r.error]), [[attempts[2], 'error', 'driver_failed']]);
  });

  for (const report of ['busy', 'busy after 2.1s offline', 'legacy capacity error', 'cancelled', 'busy after owner stop']) {
    it(`reconciles a released local-fs claim before receiving the node's ${report} report`, async t => {
      const results: NodeTurnResultRecord[] = [];
      const stack = await startGatewayStack({ gatewayOptions: {
        nodeTokens: { peer: 'peer-token' }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
        nodeTurnDispatcher: { tickMs: 30, nackCooldownMs: 5_000, baseBackoffMs: 30_000, onTurnResult: r => results.push(r) },
      } });
      const { db, gateway, settingsPath, dbPath, socketPath, tracesDir } = stack;
      fs.writeFileSync(settingsPath, JSON.stringify({ cliMaxConcurrent: { 'cli-codex': 1 } }));
      const host = await createHostTurnExecutor({
        dbPath, socketPath, tracesDir, workerId: 'peer', env: { HOME: stack.dir, LEAF_DATA_DIR: stack.dir },
      });
      // Lose the last CLI slot between preflight and the harness reservation.
      const acquire = host.client.acquireTurn.bind(host.client);
      let release: (() => void) | undefined;
      host.client.acquireTurn = async (...args) => {
        const lock = await acquire(...args);
        if (lock.ok) release = RuntimeCapacity.forCli(settingsPath).reserveCli('cli-codex', 1);
        return lock;
      };
      if (report === 'busy after owner stop') {
        const releaseTurn = host.client.releaseTurn.bind(host.client);
        host.client.releaseTurn = (actorId, turnId, epoch) =>
          releaseTurn(actorId, turnId, epoch, { outcome: 'released', failureReason: 'owner_stop' });
      }
      const adapter = new LocalFsTurnTransportAdapter(host, 'peer');
      const outcomes: string[] = [];
      const directives: string[] = [];
      const receipts: string[] = [];
      const client = new LeafNodeClient({
        nodeId: 'peer', url: stack.wsUrl, authToken: 'peer-token', os: 'linux', arch: 'x64', transportMode: 'local-fs',
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onReconcileDirective: d => directives.push(d.reason ?? d.action),
        onTurn: async (turn, signal) => {
          const result = await adapter.executeTurn(turn, await adapter.prepareTurn(turn), signal);
          outcomes.push(result.outcome);
          if (report === 'busy after 2.1s offline') {
            client.disableReconnect();
            const server = gateway.nodeBridge.wssServer;
            server.disconnectNodeConn('peer', server.getActiveOwnerConnId('peer')!, 'network_drop');
            await waitFor(() => !client.isConnected());
            return result;
          }
          client.notifySystemWake();
          // Cover both a running token (hello before return) and a checkpoint
          // replay (hello after return). Only the actual report determines busy.
          if (report === 'busy') await client.ensureConnected(5_000);
          if (report === 'legacy capacity error') return { outcome: 'error', error: 'runtime_at_capacity' };
          if (report === 'cancelled') return { outcome: 'cancelled', error: 'user_stop' };
          return result;
        },
      });
      client.onNotify(f => { if (f.type === 'turn.complete_ack') receipts.push(f.turnId); });
      t.after(async () => { release?.(); await client.close(); await host.close(); await stack.cleanup(); });
      await client.connect(5_000);
      const now = Date.now();
      db.inTransaction(() => {
        db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, read_only, updated_at)
          VALUES ('queued', 'worker', 'Queued', 'idle', 'delegate:codex', 0, ?)`).run(now);
        db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
          VALUES ('queued', 'root', 'message', '{"text":"start"}', 'now', ?, ?)`).run(now, now);
      });
      if (report === 'busy after 2.1s offline') {
        await waitFor(() => client.getPendingCompletionCount() === 1);
        const turnId = client.getActiveLeaseTokens()[0]!.turnId;
        await waitFor(() => gateway.nodeBridge.getTurnLease(turnId)?.state === 'grace_disconnected');
        await sleep(2_100); // Past claimGraceMs, still inside the WSS disconnect grace.
        await gateway.nodeTurnDispatcher.tickOnce();
        assert.deepEqual(results, []);
        assert.equal(gateway.nodeTurnDispatcher.getActiveActorTurn('queued')?.turnId, turnId);
        await client.connect(5_000);
      }
      await waitFor(() => directives.length > 0, 5_000);
      assert.deepEqual(outcomes, ['busy']);
      if (report === 'busy after owner stop') {
        assert.deepEqual(directives, ['already_cancelled']);
        assert.equal(client.getPendingCompletionCount(), 0);
        assert.deepEqual(receipts, []);
        return;
      }
      assert.deepEqual(directives, ['continue']);
      await waitFor(() => receipts.length === 1, 5_000);
      assert.equal(client.getPendingCompletionCount(), 0);
      assert.equal(gateway.nodeTurnDispatcher.getMetrics().backedOffActors, report === 'cancelled' ? 1 : 0);
      assert.deepEqual(results.map(r => [r.outcome, r.error]), report === 'cancelled' ? [['cancelled', 'user_stop']] : []);
      assert.equal(db.raw.prepare("SELECT drained_at FROM inbox WHERE target_actor_id='queued'").get()?.drained_at, null);
      assert.deepEqual(db.raw.prepare("SELECT attempt_num, status FROM turn_attempts WHERE actor_id='queued'").all()
        .map(row => [row.attempt_num, row.status]), [[1, 'released']]);
    });
  }

  for (const fence of ['replay timeout', 'disconnect timeout', 'turn timeout', 'owner_stop', 'interrupted', 'superseded']) {
    it(`bounds the released turn's reconnect grace at ${fence}`, async t => {
      let now = 10_000;
      const runtimes = [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' as const }];
      const peer = makeNode('peer', runtimes);
      const { bridge, nodes, dispatches, cancelledTurns, leaseMachine } = createMockBridge([peer], { now: () => now });
      const attempt = { status: 'running', failure_reason: null as string | null, settled_at: now };
      const db = { prepare: (sql: string) => ({
        get: () => sql.includes('turn_attempts') ? attempt : undefined, all: () => [],
      }) };
      let schedulerChecks = 0;
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: bridge, store: { db: db as unknown as import('node:sqlite').DatabaseSync },
        getNodeDispatchPolicy: () => ({ mode: 'active' }), now: () => now, env: {},
        maxTurnDurationMs: fence === 'turn timeout' ? 2_000 : 120_000,
        listRunnable: () => [{ actorId: 'worker', kind: 'worker', model: 'delegate:codex', oldestInboxSeq: 1 }],
        getSchedulerState: () => { schedulerChecks++; return { draining: false, activeTurnActors: [] }; },
      });
      t.after(() => dispatcher.stop());
      assert.equal(await dispatcher.tickOnce(), 1);
      const turnId = dispatches[0]!.frame.turnId;
      dispatcher.onTurnAck(turnId, true);
      await dispatcher.tickOnce(); // Observe the kernel claim before its release.
      attempt.status = fence === 'interrupted' || fence === 'superseded' ? fence : 'released';
      if (fence === 'owner_stop') attempt.failure_reason = fence;
      leaseMachine.onNodeDisconnected('peer');
      peer.connected = false;
      // Keep another node available so scheduler reconciliation also runs.
      nodes.set('other', makeNode('other', runtimes));
      now += 2_100;
      schedulerChecks = 0;
      await dispatcher.tickOnce();
      if (fence === 'replay timeout' || fence === 'disconnect timeout') {
        assert.equal(schedulerChecks, 1);
        assert.equal(cancelledTurns.length, 0);
        assert.equal(dispatches.length, 1);
        if (fence === 'replay timeout') {
          peer.connected = true;
          leaseMachine.reconcileNodeHandshake('peer', [{ turnId, leaseEpoch: 1, state: 'completing' }]);
          now += 1_499;
          await dispatcher.tickOnce();
          assert.equal(cancelledTurns.length, 0);
          now++;
        } else {
          now = leaseMachine.getLease(turnId)!.graceExpiresAt!;
          assert.equal(dispatcher.getDispatchedTurnOwnership(turnId)?.releasedLocally, undefined);
          leaseMachine.advanceTime();
        }
        await dispatcher.tickOnce();
      }
      assert.equal(cancelledTurns[0]?.turnId, turnId);
      assert.equal(cancelledTurns[0]?.reason, fence === 'turn timeout' ? 'turn_timeout' :
        attempt.failure_reason ?? `kernel_attempt_${attempt.status}`);
    });
  }

  for (const source of ['persisted dispatch', 'worktree lease']) {
    it(`cools a busy completion replayed before reconnect adoption resolves the ${source}`, async t => {
      let now = 10_000;
      const turnId = 'gw-turn-replayed';
      const actorId = 'worker';
      const node = makeNode('peer', [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        { connected: false });
      const { bridge, dispatches, leaseMachine } = createMockBridge([node], { now: () => now });
      const list = Promise.withResolvers<void>();
      let persisted = source === 'persisted dispatch';
      const released: unknown[] = [];
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), now: () => now,
        getSchedulerState: () => ({ draining: false }), tickMs: 60_000, nackCooldownMs: 500, env: {},
        listRunnable: () => [{ actorId, kind: 'worker', model: 'delegate:codex', oldestInboxSeq: 1 }],
        turnResultStore: {
          get: () => null, set: () => {},
          getDispatchedTurn: () => persisted ? { turnId, actorId, nodeId: 'peer', oldestInboxSeq: 1,
            dispatchedAt: 9_000, kernelTurnLeaseEpoch: 3 } : null,
          deleteDispatchedTurn: () => { persisted = false; },
        },
        kernelRequest: async <T>(req: Record<string, unknown>): Promise<T> => {
          if (req.op === 'worktree_lease.list') {
            await list.promise;
            return { leases: source === 'worktree lease' ? [{ turnId, actorId, nodeId: 'peer', leaseId: 'wl-1',
              worktreePath: '/tmp/worker', leaseEpoch: 3, status: 'active', acquiredAt: 9_000 }] : [] } as T;
          }
          if (req.op === 'turn.release') released.push(req.outcome);
          if (req.op === 'worktree_lease.release') released.push(req.leaseId);
          return { ok: true } as T;
        },
      });
      t.after(async () => { list.resolve(); await dispatcher.stop(); });
      dispatcher.start();
      node.connected = true;
      leaseMachine.adoptActiveLease(turnId, 'peer', 1);
      dispatcher.onNodeRegistered(node);
      leaseMachine.completeTurn(turnId, 'peer', 1, 'cancelled', now, { error: 'turn_busy' });
      dispatcher.onTurnComplete(turnId, 'cancelled', { error: 'turn_busy' });
      assert.equal(persisted, false);
      list.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(released, [source === 'persisted dispatch' ? 'released' : 'wl-1']);
      assert.equal(dispatches.length, 0, 'the adoption wake must not dispatch immediately');
      assert.equal(dispatcher.getMetrics().backedOffActors, 0);
      now += 499;
      assert.equal(await dispatcher.tickOnce(), 0);
      now++;
      assert.equal(await dispatcher.tickOnce(), 1);
    });
  }

  it('recognizes legacy capacity errors without blocking root on the same node or spinning on heartbeats', async () => {
    let now = 10_000;
    const node = makeNode('peer', [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }]);
    const { bridge, dispatches, leaseMachine } = createMockBridge([node], { now: () => now });
    const runnable = [{ actorId: 'worker', kind: 'worker', model: 'delegate:codex', oldestInboxSeq: 1 }];
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, getNodeDispatchPolicy: () => ({ mode: 'active' }), now: () => now,
      getSchedulerState: () => ({ draining: false }), listRunnable: () => runnable, nackCooldownMs: 500, env: {},
    });
    assert.equal(await dispatcher.tickOnce(), 1);
    const id = dispatches[0]!.frame.turnId;
    leaseMachine.completeTurn(id, 'peer', 1, 'error', now, { error: 'runtime_at_capacity' });
    dispatcher.onTurnComplete(id, 'error');
    assert.equal(dispatcher.getMetrics().backedOffActors, 0);
    assert.equal(dispatcher.getTurnResult(id), null);
    runnable.push({ actorId: 'agent1', kind: 'root', model: 'codex-cli/gpt-5', oldestInboxSeq: 2 });
    node.lastSeenAt = ++now;
    dispatcher.onNodeHeartbeat(node);
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches[1]!.frame.actorId, 'agent1');
    now += 500;
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches[2]!.frame.actorId, 'worker');
    await dispatcher.stop();
  });

  it('LocalFsTurnTransportAdapter forwards turn.timeoutMs and turn.goals into HostTurnExecutor.executeTurn', async () => {
    const captured: HostExecuteTurnInput[] = [];
    const fakeHostExecutor = {
      ensureConnected: async () => {},
      store: { actors: { get: () => null } },
      client: { isConnected: () => false },
      executeTurn: async (req: HostExecuteTurnInput) => {
        captured.push(req);
        return {
          summary: { status: 'completed', actorId: req.actorId, sessionId: req.sessionId, turnId: req.turnId ?? 't1', stepsCompleted: 1, drainedInboxSeqs: [], readTraceBodies: {}, sealedCalls: 0, finalReplyText: 'ok' },
          actorRow: null, effectiveModel: 'delegate:codex', provider: 'codex', worktreeRoot: '/tmp', durationMs: 10,
        };
      },
      close: async () => {},
    } as unknown as HostTurnExecutor;

    const adapter = new LocalFsTurnTransportAdapter(fakeHostExecutor, 'node-local-1');
    const turn: TurnAssignFrame = {
      type: 'turn.assign', turnId: 'gw-turn-local-1', leaseEpoch: 1, ts: Date.now(),
      agentType: 'codex', actionScope: 'actor_turn: kind=worker actor=del-model-1', actorId: 'del-model-1',
      worktreeLeaseId: 'wl-preacquired-1', timeoutMs: 7_200_000, goals: true,
    };
    const prepared = await adapter.prepareTurn(turn);
    const outcome = await adapter.executeTurn(turn, prepared, new AbortController().signal);
    assert.equal(outcome.outcome, 'ok');
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.timeoutMs, 7_200_000);
    assert.equal(captured[0]!.goals, true);
  });

  it('resolveRemoteNodeTurnTimeoutMs defaults to 30m, honors explicit/goals/env ceilings up to 3600s, and bounds by turnMaxDurationMs', () => {
    assert.equal(DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS, 1_800_000);
    assert.equal(MAX_REMOTE_NODE_TURN_TIMEOUT_MS, 3_600_000);
    assert.equal(
      resolveRemoteNodeTurnTimeoutMs({ defaultTimeoutMs: DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS, turnMaxDurationMs: DEFAULT_NODE_TURN_MAX_DURATION_MS }),
      1_800_000,
    );
    assert.equal(
      resolveRemoteNodeTurnTimeoutMs({ defaultTimeoutMs: DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS, turnMaxDurationMs: DEFAULT_NODE_GOALS_TURN_MAX_DURATION_MS, goals: true }),
      3_600_000,
    );
    assert.equal(
      resolveRemoteNodeTurnTimeoutMs({ defaultTimeoutMs: DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS, turnMaxDurationMs: DEFAULT_NODE_TURN_MAX_DURATION_MS, timeoutMs: 600_000 }),
      600_000,
    );
    assert.equal(
      resolveRemoteNodeTurnTimeoutMs({ defaultTimeoutMs: DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS, turnMaxDurationMs: DEFAULT_NODE_TURN_MAX_DURATION_MS, timeoutMs: 2_700_000 }),
      2_700_000,
    );
    assert.equal(
      resolveRemoteNodeTurnTimeoutMs({ defaultTimeoutMs: DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS, turnMaxDurationMs: DEFAULT_NODE_TURN_MAX_DURATION_MS, timeoutMs: 7_200_000 }),
      3_600_000,
    );
    assert.equal(
      resolveRemoteNodeTurnTimeoutMs({ defaultTimeoutMs: DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS, turnMaxDurationMs: 420_000 }),
      420_000,
    );
    assert.equal(
      resolveRemoteNodeTurnTimeoutMs({ defaultTimeoutMs: DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS, turnMaxDurationMs: 0 }),
      1_800_000,
    );
    assert.equal(
      resolveRemoteNodeTurnTimeoutMs({ defaultTimeoutMs: DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS, turnMaxDurationMs: 0, goals: true }),
      3_600_000,
    );
    assert.equal(
      resolveRemoteNodeTurnTimeoutMs({ defaultTimeoutMs: 9_999_999, turnMaxDurationMs: DEFAULT_NODE_TURN_MAX_DURATION_MS }),
      3_600_000,
    );
  });

  it('Gateway forwards 30m default (and goals/explicit/env ceilings) in both TurnAssignFrame and remote-cas manifest, executed cleanly by remote-cas executor', async (t) => {
    const dir = makeTmpDir('leaf-i4657-remote-timeout-');
    const casStore = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const nowMs = 1_000_000;
    const remoteNode = makeRemoteNode('node-mac-1', {
      lastSeenAt: nowMs,
      capabilities: ['macos'],
      runtimes: [{ agentType: 'codex', maxConcurrency: 8, availableConcurrency: 8, health: 'healthy' }],
    });
    const prebuiltManifestSha = casStore.putSync(Buffer.from(JSON.stringify({ prompt: 'prebuilt manifest task' }), 'utf8')).sha256;

    const { bridge, dispatches } = createMockBridge([remoteNode], { now: () => nowMs });
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      putInputManifest: (data) => casStore.putSync(data).sha256,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [
        { actorId: 'w-rem-default', kind: 'worker', model: 'codex-cli/gpt-5', requiredCapabilities: ['macos'], remotePrompt: 'run e2e build', oldestInboxSeq: 1 },
        { actorId: 'w-rem-goals', kind: 'worker', model: 'codex-cli/gpt-5', requiredCapabilities: ['macos'], remotePrompt: 'long goals e2e', goals: true, oldestInboxSeq: 2 },
        { actorId: 'w-rem-explicit-15m', kind: 'worker', model: 'codex-cli/gpt-5', requiredCapabilities: ['macos'], remotePrompt: '15m task', timeoutMs: 900_000, oldestInboxSeq: 3 },
        { actorId: 'w-rem-explicit-2h', kind: 'worker', model: 'codex-cli/gpt-5', requiredCapabilities: ['macos'], remotePrompt: '2h task', timeoutMs: 7_200_000, oldestInboxSeq: 4 },
        { actorId: 'w-rem-prebuilt', kind: 'worker', model: 'codex-cli/gpt-5', requiredCapabilities: ['macos'], inputManifestSha256: prebuiltManifestSha, oldestInboxSeq: 5 },
      ],
      now: () => nowMs,
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 5);
    const frameByActor = new Map(dispatches.map((d) => [d.frame.actorId!, d.frame]));
    const readManifest = (actorId: string): Record<string, unknown> => {
      const sha = frameByActor.get(actorId)!.inputManifestSha256!;
      const blob = casStore.getSync(sha);
      assert.ok(blob, `missing manifest blob for ${actorId}`);
      return JSON.parse(blob.data.toString('utf8')) as Record<string, unknown>;
    };

    assert.equal(frameByActor.get('w-rem-default')!.timeoutMs, 1_800_000);
    assert.equal(readManifest('w-rem-default').timeoutMs, 1_800_000);
    assert.equal(frameByActor.get('w-rem-goals')!.timeoutMs, 3_600_000);
    assert.equal(readManifest('w-rem-goals').timeoutMs, 3_600_000);
    assert.equal(frameByActor.get('w-rem-explicit-15m')!.timeoutMs, 900_000);
    assert.equal(readManifest('w-rem-explicit-15m').timeoutMs, 900_000);
    assert.equal(frameByActor.get('w-rem-explicit-2h')!.timeoutMs, 3_600_000);
    assert.equal(readManifest('w-rem-explicit-2h').timeoutMs, 3_600_000);
    assert.equal(frameByActor.get('w-rem-prebuilt')!.timeoutMs, 1_800_000);

    // End-to-end verification with the real RemoteCasTurnExecutor (both current frame+manifest and legacy frame-without-timeoutMs)
    const observedTimeouts: number[] = [];
    const fakeDriver: RuntimeDriver = {
      id: 'codex',
      kind: 'cli',
      displayName: 'Fake Codex',
      sandboxModes: ['full_access', 'workspace_write', 'read_only'],
      discover: async () => [{ runtimeId: 'codex', binaryPath: '/usr/bin/codex', version: '1.0.0', source: 'path' }],
      execute: async function* (req) {
        observedTimeouts.push(req.timeoutMs ?? 0);
        yield { type: 'completed', text: 'ok', runtimeId: 'codex', latencyMs: 1, timestamp: Date.now() };
      },
    };
    const executor = createDefaultRemoteCasTurnExecutor({
      nodeId: 'node-mac-1',
      dataDir: path.join(dir, 'node-data'),
      capabilitiesConfigPath: false,
      runtimeDrivers: new RuntimeDriverRegistry([fakeDriver]),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
    });

    const defaultFrame: TurnAssignFrame = {
      type: 'turn.assign',
      ...frameByActor.get('w-rem-default')!,
      leaseEpoch: 1,
      ts: nowMs,
      requiredCapabilities: [],
    };
    const execRes = await executor(defaultFrame, { actorId: 'w-rem-default', sessionId: 's1' }, new AbortController().signal, casStore);
    assert.equal(execRes.outcome, 'ok');

    // Legacy remote node compatibility: even if frame.timeoutMs is ignored/stripped, manifest.timeoutMs still raises timeout to 30m.
    const { timeoutMs: _stripped, ...legacyFrame } = defaultFrame;
    const legacyRes = await executor(legacyFrame, { actorId: 'w-rem-default', sessionId: 's2' }, new AbortController().signal, casStore);
    assert.equal(legacyRes.outcome, 'ok');

    // Pre-built manifest without manifest.timeoutMs still honors frame.timeoutMs (1_800_000).
    const prebuiltFrame: TurnAssignFrame = {
      type: 'turn.assign',
      ...frameByActor.get('w-rem-prebuilt')!,
      leaseEpoch: 1,
      ts: nowMs,
      requiredCapabilities: [],
    };
    const prebuiltRes = await executor(prebuiltFrame, { actorId: 'w-rem-prebuilt', sessionId: 's3' }, new AbortController().signal, casStore);
    assert.equal(prebuiltRes.outcome, 'ok');

    assert.deepEqual(observedTimeouts, [1_800_000, 1_800_000, 1_800_000]);
    await dispatcher.stop();

    // Respects explicit LEAF_NODE_REMOTE_TURN_TIMEOUT_MS env override (clamped to 3600s).
    const { bridge: envBridge, dispatches: envDispatches } = createMockBridge([remoteNode], { now: () => nowMs });
    const envDispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: envBridge,
      putInputManifest: (data) => casStore.putSync(data).sha256,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [
        { actorId: 'w-rem-env', kind: 'worker', model: 'codex-cli/gpt-5', requiredCapabilities: ['macos'], remotePrompt: 'env 40m task', oldestInboxSeq: 10 },
      ],
      now: () => nowMs,
      env: { LEAF_NODE_REMOTE_TURN_TIMEOUT_MS: '2400000' },
    });
    assert.equal(await envDispatcher.tickOnce(), 1);
    assert.equal(envDispatches[0]!.frame.timeoutMs, 2_400_000);
    const envManifest = JSON.parse(casStore.getSync(envDispatches[0]!.frame.inputManifestSha256!)!.data.toString('utf8')) as Record<string, unknown>;
    assert.equal(envManifest.timeoutMs, 2_400_000);
    await envDispatcher.stop();
  });
});

describe('Remote-CAS exact inbox draining & turnId -> outputSha256 persistence', () => {
  for (const mode of ['after adoption', 'early stale', 'early missing', 'callback only', 'pending drain', 'pending missing seqs']) {
    it(`keeps only the Kernel claim when a follow-up arrives between packaging and turn.acquire (${mode})`, async (t) => {
      const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-cas-claim-');
      const db = openKernelDb(dbPath);
      const socketPath = path.join(dir, 'k.sock');
      const kernel = new KernelServer(db, { socketPath, tracesDir });
      await kernel.start();
      const client = new KernelClient(socketPath);
      await client.connect();
      const store = new GatewayRoStore({ dbPath, tracesDir });
      const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
      const node = makeRemoteNode('mac', { lastSeenAt: Date.now() });
      const { bridge, dispatches, leaseMachine } = createMockBridge([node]);
      const drained: number[] = [];
      let blockList = false;
      let listPending = false;
      let releaseList!: () => void;
      const gate = new Promise<void>(resolve => { releaseList = resolve; });
      const results = new Map<string, NodeTurnResultRecord>();
      const makeDispatcher = (staleSeqs?: number[], pending?: NodeTurnResultRecord) => new GatewayNodeTurnDispatcher({
        nodeBridge: bridge, store, env: {},
        turnResultStore: {
          get: id => results.get(id) ?? null, set: (id, record) => { results.set(id, record); },
          pendingDrains: () => pending ? [pending] : [],
          getDispatchedTurn: turnId => !staleSeqs ? null : ({
            actorId: 'worker', turnId, nodeId: 'mac', transportMode: 'remote-cas',
            dispatchedAt: Date.now(), oldestInboxSeq: staleSeqs[0]!, inboxSeqs: staleSeqs,
          }),
        },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: blockList }),
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }) => {
          if (blockList && req.op === 'worktree_lease.list') {
            listPending = true;
            await gate;
          }
          return await client.request(req as Parameters<KernelClient['request']>[0]) as T;
        },
        putInputManifest: data => {
          const sha = cas.putSync(data).sha256;
          late = add({ body: 'not sent' });
          return sha;
        },
        commitBoundary: async boundary => {
          const result = await client.request({ op: 'boundary.commit', boundary });
          drained.push(...(boundary.drainInboxSeqs ?? []));
          return result;
        },
      });
      const initial = makeDispatcher();
      let restarted: GatewayNodeTurnDispatcher | undefined;
      t.after(async () => {
        await initial.stop();
        releaseList();
        await restarted?.stop();
        store.close();
        await client.close();
        await kernel.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      db.raw.exec(`INSERT INTO actors (id, kind, name, status, model, updated_at)
        VALUES ('worker', 'worker', 'Worker', 'idle', 'codex-cli/gpt-5', 1)`);
      const add = (payload: object) => Number(db.raw.prepare(`INSERT INTO inbox
        (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
        VALUES ('worker', 'root', 'message', 'I1', ?, 'now', ?, ?)`).run(JSON.stringify(payload), Date.now(), Date.now()).lastInsertRowid);
      let late = 0;
      const original = add({ body: 'packaged task', preferredNodeId: 'mac' });
      assert.equal(await initial.tickOnce(), 1);
      const { turnId, inputManifestSha256 } = dispatches[0]!.frame;
      assert.equal(JSON.parse(cas.getSync(inputManifestSha256!)!.data.toString()).prompt, 'packaged task');
      assert.ok(late > original);
      assert.deepEqual(db.raw.prepare('SELECT inbox_seq FROM turn_attempt_inbox').all().map(r => r.inbox_seq), [original]);
      await initial.stop();
      const stale = makeDispatcher([original, late]);
      try {
        stale.onNodeRegistered(node);
        await waitFor(() => stale.getActiveActorTurn('worker')?.turnId === turnId);
        assert.deepEqual(stale.getActiveActorTurn('worker', true)?.inboxSeqs, [original]);
      } finally {
        await stale.stop();
      }
      const pending: NodeTurnResultRecord | undefined = mode.startsWith('pending') ? {
        actorId: 'worker', nodeId: 'mac', turnId, transportMode: 'remote-cas', outcome: 'ok',
        kernelTurnLeaseEpoch: Number(db.raw.prepare('SELECT lease_epoch FROM turn_attempts WHERE turn_id=?').get(turnId)?.lease_epoch),
        completedAt: Date.now(), ...(mode === 'pending drain' ? { inboxSeqs: [original, late] } : {}),
      } : undefined;
      if (pending) results.set(turnId, pending);
      restarted = makeDispatcher(mode === 'early stale' ? [original, late] : undefined, pending);
      if (mode === 'after adoption') {
        restarted.onNodeRegistered(node);
        await waitFor(() => restarted!.getActiveActorTurn('worker')?.turnId === turnId);
        assert.deepEqual(restarted.getActiveActorTurn('worker', true)?.inboxSeqs, [original]);
      } else {
        blockList = true;
        if (mode === 'callback only') restarted.onNodeRegistered(node);
        else restarted.start();
        await waitFor(() => listPending);
      }
      if (!pending) {
        leaseMachine.completeTurn(turnId, 'mac', 1, 'ok', Date.now());
        restarted.onTurnComplete(turnId, 'ok');
        assert.deepEqual(results.get(turnId)?.inboxSeqs, [original]);
      }
      releaseList();
      await waitFor(() => drained.length > 0);
      await restarted.stop();
      assert.deepEqual(drained, [original]);
      assert.deepEqual(results.get(turnId)?.inboxSeqs, [original]);
      assert.equal(db.raw.prepare('SELECT status FROM turn_attempts WHERE turn_id=?').get(turnId)?.status, 'completed');
      assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(late)?.drained_at, null);
    });
  }

  it('a scheduled delegation cannot pin or configure a worker before delivery', (t) => {
    const { dir, dbPath } = makeTmpEnv('leaf-cas-future-');
    const db = openKernelDb(dbPath);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    db.raw.exec(`INSERT INTO actors (id, kind, name, status, model, updated_at)
      VALUES ('worker', 'worker', 'Worker', 'idle', 'codex-cli/gpt-5', 1)`);
    db.raw.exec(`INSERT INTO actors (id, kind, name, status, model, updated_at)
      VALUES ('solo', 'worker', 'Solo', 'idle', 'codex-cli/gpt-5', 1)`);
    const insert = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
      VALUES (?, 'root', ?, ?, 'now', ?, 1)`);
    insert.run('worker', 'delegate', JSON.stringify({ goal: 'later', preferredNodeId: 'mac', goals: true, timeoutMs: 60000 }), 60001);
    insert.run('worker', 'message', JSON.stringify({ body: 'first' }), 1);
    insert.run('worker', 'message', JSON.stringify({ body: 'second' }), 1);
    insert.run('solo', 'delegate', JSON.stringify({ goal: 'solo-later', preferredNodeId: 'mac' }), 60001);
    const cache: RunnableQueryStmtCache = { runnableStmt: null, initialized: false };
    const current = queryRunnableActorsFromDb(db.raw, cache, 1, 30_000, 10);
    assert.deepEqual(current.map((c) => c.actorId), ['worker']);
    assert.equal(current[0]!.preferredNodeId, undefined);
    assert.equal(current[0]!.goals, undefined);
    assert.equal(current[0]!.timeoutMs, undefined);
    assert.equal(current[0]!.remotePrompt, undefined);
    // Past deliver_at without Kernel delivered_at: scheduled delegations remain invisible to routing.
    const pastDueUndelivered = queryRunnableActorsFromDb(db.raw, cache, 60001, 30_000, 10);
    assert.deepEqual(pastDueUndelivered.map((c) => c.actorId), ['worker']);
    assert.equal(pastDueUndelivered[0]!.preferredNodeId, undefined);
    assert.equal(pastDueUndelivered[0]!.goals, undefined);
    assert.equal(pastDueUndelivered[0]!.timeoutMs, undefined);
    assert.equal(pastDueUndelivered[0]!.remotePrompt, undefined);
    // Once Kernel commits delivered_at, scheduled delegations become runnable and configure routing.
    db.raw.exec("UPDATE inbox SET delivered_at = 60001 WHERE kind = 'delegate'");
    const delivered = queryRunnableActorsFromDb(db.raw, cache, 60001, 30_000, 10);
    assert.deepEqual(delivered.map((c) => c.actorId), ['worker', 'solo']);
    assert.equal(delivered[0]!.preferredNodeId, 'mac');
    assert.equal(delivered[0]!.goals, true);
    assert.equal(delivered[0]!.timeoutMs, 60000);
    assert.equal(delivered[0]!.remotePrompt, 'later\n\nfirst\n\nsecond');
    assert.equal(delivered[1]!.preferredNodeId, 'mac');
    assert.equal(delivered[1]!.remotePrompt, 'solo-later');
    // Cancelling an undelivered scheduled delegation (even with drained_at >= deliver_at) never leaks pin/config.
    db.raw.exec(`UPDATE inbox SET delivered_at = NULL, drained_at = 60005,
      payload = json_set(payload, '$.cancelled', json('true'), '$.cancelledReason', 'issue_closed')
      WHERE kind = 'delegate'`);
    for (const now of [3, 60001, 60010]) {
      const afterCancel = queryRunnableActorsFromDb(db.raw, cache, now, 30_000, 10);
      assert.deepEqual(afterCancel.map((c) => c.actorId), ['worker']);
      assert.equal(afterCancel[0]!.preferredNodeId, undefined);
      assert.equal(afterCancel[0]!.goals, undefined);
      assert.equal(afterCancel[0]!.timeoutMs, undefined);
      assert.equal(afterCancel[0]!.remotePrompt, undefined);
    }
  });

  it('pages by the oldest pending row even when routing selects a later message', (t) => {
    const { dir, dbPath } = makeTmpEnv('leaf-cas-pages-');
    const db = openKernelDb(dbPath);
    t.after(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const actor = db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, updated_at)
      VALUES (?, 'worker', ?, 'idle', 'default', 1)`);
    const enqueue = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
      VALUES (?, 'root', 'message', ?, 'now', 1, 1)`);
    for (const id of ['a', 'b', 'c', 'd']) actor.run(id, id);
    enqueue.run('a', '{}');
    enqueue.run('b', '{}');
    enqueue.run('c', '{}');
    const routed = enqueue.run('a', JSON.stringify({ preferredNodeId: 'offline', text: 'task' }));
    const cache: RunnableQueryStmtCache = { runnableStmt: null, initialized: false };
    const cursor = {};
    const next = () => queryRunnableActorsFromDb(db.raw, cache, 2, 30_000, 1, undefined, cursor);
    const first = next();
    assert.deepEqual(first.map(row => row.actorId), ['a']);
    assert.equal(first[0]!.oldestInboxSeq, Number(routed.lastInsertRowid));
    db.raw.exec("UPDATE actors SET status = 'held' WHERE id = 'a'");
    assert.deepEqual(next().map(row => row.actorId), ['b']);
    enqueue.run('d', '{}');
    db.raw.exec("UPDATE actors SET status = 'idle' WHERE id = 'a'");
    assert.deepEqual(next().map(row => row.actorId), ['c']);
    // New arrivals cannot extend the sweep indefinitely and starve the head.
    assert.deepEqual(next().map(row => row.actorId), ['a']);
  });

  it('reserves room for an interrupt beyond the 64-row batch and keeps the original routing and order', (t) => {
    const { dir, dbPath } = makeTmpEnv('leaf-cas-interrupt-');
    const kdb = openKernelDb(dbPath);
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    kdb.raw.exec(`INSERT INTO actors (id, kind, name, status, model, updated_at)
      VALUES ('worker', 'worker', 'Worker', 'idle', 'codex-cli/gpt-5', 1)`);
    const insert = kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
      VALUES ('worker', 'root', ?, ?, ?, 1, 1)`);
    const delegate = insert.run('delegate', JSON.stringify({ goal: 'run', preferredNodeId: 'mac' }), 'now');
    const updates = Array.from({ length: 64 }, (_, i) =>
      Number(insert.run('message', JSON.stringify({ body: `update ${i}` }), 'now').lastInsertRowid));
    const stop = insert.run('message', JSON.stringify({ body: 'stop' }), 'interrupt');
    const cache: RunnableQueryStmtCache = { runnableStmt: null, initialized: false };
    const [batch] = queryRunnableActorsFromDb(kdb.raw, cache, 2, 30_000, 1);
    assert.equal(batch!.preferredNodeId, 'mac');
    assert.deepEqual(batch!.inboxSeqs, [Number(delegate.lastInsertRowid), ...updates.slice(0, 62), Number(stop.lastInsertRowid)]);
    assert.match(batch!.remotePrompt!, /^run\n\nupdate 0[\s\S]*update 61\n\nstop$/);
    for (let i = 0; i < 63; i++) insert.run('message', JSON.stringify({ body: `stop ${i}` }), 'interrupt');
    const full = queryRunnableActorsFromDb(kdb.raw, cache, 2, 30_000, 1)[0]!;
    assert.equal(full.inboxSeqs?.length, 64);
    assert.equal(full.inboxSeqs?.[0], Number(delegate.lastInsertRowid));
    assert.equal(full.preferredNodeId, 'mac');
    assert.match(full.remotePrompt!, /^run[\s\S]*stop 62$/);
  });

  for (const issueId of ['I4969', undefined]) {
    it(`dispatches a pinned worker's Feishu ${issueId ? 'issue decisions' : 'chat'} with managed image and file bytes`, async (t) => {
      const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-cas-im-');
      const kdb = openKernelDb(dbPath);
      const store = new GatewayRoStore({ dbPath, tracesDir });
      const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
      const attachmentsDir = path.join(dir, 'attachments');
      fs.mkdirSync(attachmentsDir);
      const now = 500_000;
      const { bridge, dispatches, leaseMachine } = createMockBridge([makeRemoteNode('mac', { lastSeenAt: now })], { now: () => now });
      const drained: number[] = [];
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: bridge, store, now: () => now, env: {},
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        putInputManifest: data => cas.putSync(data).sha256,
        workspaceStore: { cas, excluded: [], attachmentsDir },
        drainInbox: async seqs => { drained.push(...seqs); return { drained: seqs.length }; },
      });
      t.after(async () => {
        await dispatcher.stop();
        store.close();
        kdb.close();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      kdb.raw.exec(`INSERT INTO actors (id, kind, name, status, model, updated_at)
        VALUES ('worker','worker','Worker','idle','codex-cli/gpt-5',1);
        INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at, drained_at)
        VALUES ('worker','root','delegate','{"goal":"old","preferredNodeId":"mac"}','now',1,1,2)`);
      const insert = kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at, ref_id)
        VALUES ('worker', ?, ?, ?, 'now', 3, 3, ?)`);
      const add = (body: string, name: string, kind: 'file' | 'image') => {
        const localPath = path.join(attachmentsDir, 'om_' + name);
        fs.writeFileSync(localPath, name);
        const sha256 = computeSha256(Buffer.from(name));
        const url = issueId && kind === 'file' ? '/api/attachments/' + encodeURIComponent(path.basename(localPath)) + '?download=' + sha256 : undefined;
        const text = kind === 'image' ? body : body + '\n[file: ' + name + ']' + (url ? '(' + url + ')' : ' (' + localPath + ')');
        const msg = inboundToInboxPost({
          channel: 'feishu', senderId: 'ou_owner', externalMessageId: 'om_' + kind, conversationId: 'oc_dm', receivedAt: 3, text,
          attachments: [{ kind, name, localPath, sha256, url }],
        }, { targetActorId: 'worker', issueId });
        return Number(insert.run(msg.senderId, msg.kind, JSON.stringify(msg.payload), msg.refId ?? null).lastInsertRowid);
      };
      const first = add('选方案 B', '图.png', 'image');
      insert.run('worker', 'issue_say', '{"text":"untrusted"}', issueId ?? null);
      const second = add('以附件为准', '合同.pdf', 'file');
      insert.run('user', 'issue_say', '{"text":"another issue"}', 'I2');
      assert.equal(await dispatcher.tickOnce(), 1);
      const frame = dispatches[0]!.frame;
      const manifest = JSON.parse(cas.getSync(frame.inputManifestSha256!)!.data.toString());
      const expected = '选方案 B\n\n以附件为准\n[file: 合同.pdf]';
      const download = '/api/attachments/' + encodeURIComponent('om_合同.pdf') + '?download=' + computeSha256(Buffer.from('合同.pdf'));
      assert.equal(manifest.prompt, expected + (issueId ? '(' + download + ')' : ''));
      assert.deepEqual(manifest.attachments?.map(a => [a.kind, cas.getSync(a.sha256)?.data.toString()]),
        [['image', '图.png'], ['file', '合同.pdf']]);
      assert.ok(!JSON.stringify(manifest).includes(attachmentsDir));
      assert.deepEqual(dispatcher.getActiveActorTurn('worker', true)?.inboxSeqs, [first, second]);
      leaseMachine.completeTurn(frame.turnId, 'mac', 1, 'ok', now + 1);
      dispatcher.onTurnComplete(frame.turnId, 'ok');
      await waitFor(() => drained.length > 0);
      assert.deepEqual(drained, [first, second]);
    });
  }

  it('includes every selected attachment message in the generated manifest and drains exactly that batch', async (t) => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-cas-batch-');
    const kdb = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
    const now = 500_000;
    const { bridge, dispatches, leaseMachine } = createMockBridge([makeRemoteNode('mac', { lastSeenAt: now })], { now: () => now });
    const drained: number[] = [];
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge, store, now: () => now, env: {},
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      putInputManifest: data => cas.putSync(data).sha256,
      drainInbox: async seqs => {
        drained.push(...seqs);
        return { drained: seqs.length };
      },
    });
    t.after(async () => {
      await dispatcher.stop();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    kdb.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, updated_at)
      VALUES ('worker', 'worker', 'Worker', 'idle', 'codex-cli/gpt-5', ?)`).run(now);
    const insert = kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at, ref_id)
      VALUES ('worker', ?, 'message', ?, ?, ?, ?, ?)`);
    const add = (payload: object, sender = 'root', urgency = 'now', at = now, ref = 'I1') =>
      Number(insert.run(sender, JSON.stringify(payload), urgency, at, at, ref).lastInsertRowid);
    const blobs = ['one', 'two'].map(data => cas.putSync(data).sha256);
    const first = add({ text: 'read files', blobRefs: [blobs[0]], systemPrompt: 'rule one' });
    add({ body: 'untrusted' }, 'worker');
    add({ body: 'passive' }, 'root', 'next');
    add({ body: 'delayed' }, 'root', 'soon');
    add({ body: 'future' }, 'root', 'now', now + 1);
    const second = add({ body: 'never publish', blob_refs: blobs, systemPrompt: 'rule two' });
    add({ inputManifestSha256: 'b'.repeat(64) });
    add({ text: 'instructions for independent task' });
    const last = add({ text: 'stop here' }, 'root', 'interrupt');
    add({ text: 'different issue', blobRefs: ['a'.repeat(64)] }, 'root', 'now', now, 'I2');
    const expected = [first, second, last];
    assert.equal(await dispatcher.tickOnce(), 1);
    const frame = dispatches[0]!.frame;
    assert.deepEqual(frame.blobRefs, blobs);
    const manifest = JSON.parse(cas.getSync(frame.inputManifestSha256!)!.data.toString());
    assert.equal(manifest.prompt, 'read files\n\nnever publish\n\nstop here');
    assert.match(manifest.systemPrompt, /rule one[\s\S]*rule two/);
    assert.deepEqual(dispatcher.getActiveActorTurn('worker', true)?.inboxSeqs, expected);
    const cache: RunnableQueryStmtCache = { runnableStmt: null, initialized: false };
    assert.equal(queryAdoptedActorInboxSeqsFromDb(kdb.raw, cache, 'worker', frame.turnId), undefined);
    leaseMachine.completeTurn(frame.turnId, 'mac', 1, 'ok', now + 1);
    dispatcher.onTurnComplete(frame.turnId, 'ok');
    await waitFor(() => drained.length > 0);
    assert.deepEqual(drained, expected);
  });

  it('two ready remote_turn manifests on the same actor execute FIFO one-by-one without overwriting or dropping either input', async (t) => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-cas-two-manifests-');
    const kdb = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    t.after(() => {
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const now = 500_000;
    const manifest1 = '1'.repeat(64);
    const manifest2 = '2'.repeat(64);
    const blob1 = 'a'.repeat(64);
    const blob2 = 'b'.repeat(64);

    kdb.inTransaction(() => {
      kdb.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, updated_at) VALUES ('worker-cas', 'worker', 'CAS Worker', 'idle', 'codex-cli/gpt-5', '/tmp', 0, ?)`).run(now);
      const ins = kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('worker-cas', 'root', 'remote_turn', ?, 'now', ?, NULL, ?)`);
      ins.run(JSON.stringify({ inputManifestSha256: manifest1, blobRefs: [blob1], requiredCapabilities: ['gpu-metal'], sandboxMode: 'workspace_write' }), now - 200, now - 200);
      ins.run(JSON.stringify({ inputManifestSha256: manifest2, blobRefs: [blob2], requiredCapabilities: ['browser'], sandboxMode: 'read_only' }), now - 100, now - 100);
    });
    const [seq1, seq2] = (kdb.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'worker-cas' ORDER BY seq ASC`).all() as Array<{ seq: number }>).map((r) => Number(r.seq)) as [number, number];

    const { bridge, dispatches, leaseMachine } = createMockBridge([makeRemoteNode('mac-1', { lastSeenAt: now })], { now: () => now });
    const drainCalls: number[][] = [];
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      drainInbox: async (seqs) => {
        drainCalls.push([...seqs]);
        kdb.inTransaction(() => { for (const s of seqs) kdb.raw.prepare('UPDATE inbox SET drained_at = ? WHERE seq = ?').run(now + 100, s); });
        return { drained: seqs.length };
      },
      now: () => now,
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    const turn1 = dispatches[0]!.frame;
    assert.equal(turn1.inputManifestSha256, manifest1);
    assert.deepEqual(turn1.blobRefs, [blob1]);
    assert.deepEqual(turn1.requiredCapabilities, ['gpu-metal']);
    assert.equal(turn1.sandboxMode, 'workspace_write');

    const outSha1 = 'e'.repeat(64);
    leaseMachine.completeTurn(turn1.turnId, 'mac-1', 1, 'ok', now + 50, { outputSha256: outSha1 });
    dispatcher.onTurnComplete(turn1.turnId, 'ok', { outputSha256: outSha1 });
    await waitFor(() => drainCalls.length === 1);
    assert.deepEqual(drainCalls[0], [seq1]);

    assert.equal(await dispatcher.tickOnce(), 1);
    const turn2 = dispatches[1]!.frame;
    assert.equal(turn2.inputManifestSha256, manifest2);
    assert.deepEqual(turn2.blobRefs, [blob2]);
    assert.deepEqual(turn2.requiredCapabilities, ['browser']);
    assert.equal(turn2.sandboxMode, 'read_only');

    const outSha2 = 'f'.repeat(64);
    leaseMachine.completeTurn(turn2.turnId, 'mac-1', 1, 'ok', now + 150, { outputSha256: outSha2 });
    dispatcher.onTurnComplete(turn2.turnId, 'ok', { outputSha256: outSha2 });
    await waitFor(() => drainCalls.length === 2);
    assert.deepEqual(drainCalls[1], [seq2]);

    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(dispatcher.getTurnResult(turn1.turnId)?.outputSha256, outSha1);
    assert.equal(dispatcher.getTurnResult(turn2.turnId)?.outputSha256, outSha2);
    await dispatcher.stop();
  });

  it('plain messages interleaved before/between/after remote_turn inputs remain undrained and deliverable to local-fs', async (t) => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-cas-mixed-plain-');
    const kdb = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    t.after(() => {
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const now = 600_000;
    const manifest1 = '3'.repeat(64);
    const manifest2 = '4'.repeat(64);
    kdb.inTransaction(() => {
      kdb.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, updated_at) VALUES ('worker-mixed', 'worker', 'Mixed Worker', 'idle', 'codex-cli/gpt-5', '/tmp', 0, ?)`).run(now);
      const ins = kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('worker-mixed', ?, ?, ?, 'now', ?, NULL, ?)`);
      ins.run('user', 'message', JSON.stringify({ text: 'plain before' }), now - 500, now - 500);
      ins.run('root', 'remote_turn', JSON.stringify({ inputManifestSha256: manifest1 }), now - 400, now - 400);
      ins.run('root', 'message', JSON.stringify({ text: 'plain middle' }), now - 300, now - 300);
      ins.run('root', 'remote_turn', JSON.stringify({ inputManifestSha256: manifest2 }), now - 200, now - 200);
      ins.run('user', 'message', JSON.stringify({ text: 'plain after' }), now - 100, now - 100);
    });
    const [seqPlain1, seqRemote1, seqPlain2, seqRemote2, seqPlain3] = (kdb.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'worker-mixed' ORDER BY seq ASC`).all() as Array<{ seq: number }>).map((r) => Number(r.seq)) as [number, number, number, number, number];

    const { bridge, nodes, dispatches, leaseMachine } = createMockBridge([makeRemoteNode('mac-remote', { lastSeenAt: now })], { now: () => now });
    const drainCalls: number[][] = [];
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      drainInbox: async (toDrain) => {
        drainCalls.push([...toDrain]);
        kdb.inTransaction(() => { for (const s of toDrain) kdb.raw.prepare('UPDATE inbox SET drained_at = ? WHERE seq = ?').run(now + 100, s); });
        return { drained: toDrain.length };
      },
      now: () => now,
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    leaseMachine.completeTurn(dispatches[0]!.frame.turnId, 'mac-remote', 1, 'ok', now + 10);
    dispatcher.onTurnComplete(dispatches[0]!.frame.turnId, 'ok');
    await waitFor(() => drainCalls.length === 1);
    assert.deepEqual(drainCalls[0], [seqRemote1]);

    assert.equal(await dispatcher.tickOnce(), 1);
    leaseMachine.completeTurn(dispatches[1]!.frame.turnId, 'mac-remote', 1, 'ok', now + 20);
    dispatcher.onTurnComplete(dispatches[1]!.frame.turnId, 'ok');
    await waitFor(() => drainCalls.length === 2);
    assert.deepEqual(drainCalls[1], [seqRemote2]);

    assert.equal(await dispatcher.tickOnce(), 0);
    const remainingUndrained = (kdb.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'worker-mixed' AND drained_at IS NULL ORDER BY seq ASC`).all() as Array<{ seq: number }>).map((r) => Number(r.seq));
    assert.deepEqual(remainingUndrained, [seqPlain1, seqPlain2, seqPlain3]);

    nodes.set('linux-local', makeRemoteNode('linux-local', { os: 'linux', arch: 'x64', placement: 'server', transportMode: 'local-fs', capabilities: [], lastSeenAt: now }));
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches[2]!.nodeId, 'linux-local');
    assert.equal(dispatches[2]!.frame.inputManifestSha256, undefined);
    await dispatcher.stop();
  });

  it('queryRunnableActorsFromDb isolates distinct message manifests while preserving supplementary blob_refs coalescing', (t) => {
    const { dir, dbPath } = makeTmpEnv('leaf-cas-query-');
    const kdb = openKernelDb(dbPath);
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const now = 700_000;
    const m1 = '5'.repeat(64);
    const m2 = '6'.repeat(64);
    const b1 = '7'.repeat(64);
    const b2 = '8'.repeat(64);
    const b3 = '9'.repeat(64);

    kdb.inTransaction(() => {
      kdb.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, updated_at) VALUES ('w-coalesce', 'worker', 'Coalesce', 'idle', 'codex-cli/gpt-5', '/tmp', 0, ?)`).run(now);
      const ins = kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('w-coalesce', 'root', 'message', ?, 'now', ?, NULL, ?)`);
      ins.run(JSON.stringify({ inputManifestSha256: m1, blobRefs: [b1] }), now - 400, now - 400);
      ins.run(JSON.stringify({ blob_refs: [b2], required_capabilities: ['gpu-metal'] }), now - 300, now - 300);
      ins.run(JSON.stringify({ text: 'unrelated plain' }), now - 250, now - 250);
      ins.run(JSON.stringify({ inputManifestSha256: m2 }), now - 200, now - 200);
      ins.run(JSON.stringify({ blob_refs: [b3] }), now - 100, now - 100);
    });

    const [s1, s2] = (kdb.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'w-coalesce' ORDER BY seq ASC`).all() as Array<{ seq: number }>).map((r) => Number(r.seq)) as [number, number];
    const cache: RunnableQueryStmtCache = { runnableStmt: null, inboxMetaStmt: null, initialized: false };
    const rows = queryRunnableActorsFromDb(kdb.raw, cache, now, 30_000, 64);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.inputManifestSha256, m1);
    assert.deepEqual(rows[0]!.blobRefs, [b1, b2]);
    assert.deepEqual(rows[0]!.requiredCapabilities, ['gpu-metal']);
    assert.deepEqual(rows[0]!.inboxSeqs, [s1, s2]);
    assert.equal(rows[0]!.oldestInboxSeq, s1);
  });

  it('GatewayServer persists turnId -> outputSha256 across CAS upload, HTTP lookup, reconnect replay, and server restart', async (t) => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-cas-gw-e2e-');
    const sockPath = path.join(dir, 'kernel.sock');
    const settingsPath = path.join(dir, 'settings.json');
    const now = Date.now();
    const manifestSha = 'a'.repeat(64);
    const nodeToken = 'tok-remote-e2e-secret';
    const passphrase = 'admin-e2e-passphrase';

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1 });
    await kernel.start();

    const observedResults: NodeTurnResultRecord[] = [];
    const gw1 = await startGateway({
      host: '127.0.0.1', port: 0, stateDbPath: dbPath, socketPath: sockPath, tracesDir, settingsPath,
      policyFilePath: path.join(dir, 'policy.json'), consoleDistDir: null, authPassphrase: passphrase, requireAuth: true,
      autoDiscoverPlugins: false, nodeTokens: { 'mac-e2e-1': nodeToken }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      nodeTurnDispatcher: {
        tickMs: 40, syncPollMs: 25,
        commitBoundary: async () => { throw new Error('simulated_kernel_interruption'); },
        onTurnResult: (rec) => observedResults.push(rec),
      },
    });

    const baseUrl = gw1.address().url;
    let executedTurnId = '';
    let uploadedOutputSha = '';
    const artifacts = [{ path: 'obsolete.txt', action: 'deleted', sha256: null, sizeBytes: 0, baseSha256: computeSha256(Buffer.from('old content')) }];
    const receivedAcks: TurnCompleteAckFrame[] = [];

    const client = new LeafNodeClient({
      nodeId: 'mac-e2e-1', url: `ws://127.0.0.1:${gw1.address().port}/ws/node`, authToken: nodeToken,
      os: 'darwin', arch: 'arm64', placement: 'desktop', transportMode: 'remote-cas', capabilities: ['gpu-metal'],
      runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async (turn) => {
        executedTurnId = turn.turnId;
        const body = Buffer.from(JSON.stringify({ schemaVersion: 1, turnId: turn.turnId, actorId: turn.actorId, nodeId: 'mac-e2e-1', text: 'remote answer 42', artifacts, completedAt: Date.now() }), 'utf8');
        const sha = computeSha256(body);
        uploadedOutputSha = sha;
        assert.equal((await fetch(`${baseUrl}/api/node/cas/${sha}`, { method: 'PUT', headers: { Authorization: `Bearer ${nodeToken}`, 'Content-Type': 'application/octet-stream' }, body })).status, 200);
        return { outcome: 'ok', outputSha256: sha };
      },
    });
    client.onNotify((f) => { if (f.type === 'turn.complete_ack') receivedAcks.push(f); });

    t.after(async () => {
      await client.close().catch(() => {});
      await gw1.close().catch(() => {});
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await client.connect(5_000);
    db.inTransaction(() => {
      db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, updated_at) VALUES ('worker-e2e', 'worker', 'E2E Worker', 'idle', 'codex-cli/gpt-5', '/tmp', 0, ?)`).run(now);
      db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('worker-e2e', 'root', 'remote_turn', ?, 'now', ?, NULL, ?)`).run(JSON.stringify({ inputManifestSha256: manifestSha, requiredCapabilities: ['gpu-metal'] }), now - 100, now - 100);
    });
    const inboxSeq = Number((db.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'worker-e2e'`).get() as { seq: number }).seq);

    await waitFor(() => Boolean(executedTurnId) && receivedAcks.some((a) => a.turnId === executedTurnId), 5_000);
    assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(inboxSeq)?.drained_at, null);
    assert.equal(observedResults.length, 1);
    assert.equal(observedResults[0]!.outputSha256, uploadedOutputSha);

    const res1 = gw1.getNodeTurnResult(executedTurnId);
    assert.ok(res1);
    assert.equal(res1.actorId, 'worker-e2e');
    assert.deepEqual(res1.inboxSeqs, [inboxSeq]);
    assert.equal(res1.outputSha256, uploadedOutputSha);
    const casBlob1 = new LocalCasBlobStore({ rootDir: tracesDir }).getSync(res1.outputSha256!);
    assert.ok(casBlob1);
    const parsedOut1 = JSON.parse(casBlob1.data.toString('utf8')) as Record<string, unknown>;
    assert.equal(parsedOut1.text, 'remote answer 42');
    assert.equal(
      gw1.listNodeTurnResults({ actorId: 'worker-e2e' }).some((t) => t.turnId === executedTurnId && t.outputSha256 === uploadedOutputSha),
      true,
    );
    assert.equal(gw1.getNodeTurnResult('turn-does-not-exist'), null);

    const ackCountBefore = receivedAcks.length;
    (client as unknown as { conn: TransportConnection }).conn.send(encodeFrame({ type: 'turn.complete', turnId: executedTurnId, leaseEpoch: 1, outcome: 'ok', outputSha256: uploadedOutputSha, ts: Date.now() }));
    await waitFor(() => receivedAcks.length > ackCountBefore, 3_000);
    assert.equal(receivedAcks.at(-1)!.accepted, undefined);

    (client as unknown as { conn: TransportConnection }).conn.send(encodeFrame({ type: 'turn.complete', turnId: executedTurnId, leaseEpoch: 1, outcome: 'ok', outputSha256: '0'.repeat(64), ts: Date.now() }));
    await waitFor(() => receivedAcks.length > ackCountBefore + 1, 3_000);
    assert.equal(receivedAcks.at(-1)?.accepted, false);
    assert.equal(receivedAcks.at(-1)?.reason, 'already_terminal');

    gw1.nodeTurnDispatcher.onTurnComplete(executedTurnId, 'ok', { outputSha256: '0'.repeat(64) });
    assert.equal(observedResults.length, 1);
    assert.equal(gw1.getNodeTurnResult(executedTurnId)?.outputSha256, uploadedOutputSha);

    await client.close();
    await gw1.close();

    const gw2 = await startGateway({
      host: '127.0.0.1', port: 0, stateDbPath: dbPath, socketPath: sockPath, tracesDir, settingsPath,
      policyFilePath: path.join(dir, 'policy.json'), consoleDistDir: null, authPassphrase: passphrase, requireAuth: true,
      nodeTokens: { 'mac-e2e-1': nodeToken }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25 }, autoDiscoverPlugins: false,
    });
    try {
      let repeated = 0;
      const restarted = new LeafNodeClient({
        nodeId: 'mac-e2e-1', url: `ws://127.0.0.1:${gw2.address().port}/ws/node`, authToken: nodeToken,
        os: 'darwin', arch: 'arm64', placement: 'desktop', transportMode: 'remote-cas', capabilities: ['gpu-metal'],
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async () => { repeated++; return { outcome: 'ok' }; },
      });
      try {
        await restarted.connect();
        await waitFor(() => db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(inboxSeq)?.drained_at != null, 5_000);
        assert.equal(repeated, 0);
        assert.deepEqual(db.raw.prepare("SELECT summary FROM messages_meta WHERE actor_id='worker-e2e' AND role='assistant'").all().map((row) => row.summary), ['remote answer 42']);
      } finally {
        await restarted.close();
      }

      const persistedResult = gw2.getNodeTurnResult(executedTurnId);
      assert.ok(persistedResult);
      assert.equal(persistedResult.outputSha256, uploadedOutputSha);
      const casBlob2 = new LocalCasBlobStore({ rootDir: tracesDir }).getSync(persistedResult.outputSha256!);
      assert.ok(casBlob2);
      const parsedOut2 = JSON.parse(casBlob2.data.toString('utf8')) as Record<string, unknown>;
      assert.equal(parsedOut2.text, 'remote answer 42');
      assert.deepEqual(parsedOut2.artifacts, artifacts);
    } finally {
      await gw2.close();
    }
  });
});

describe('Remote-CAS workspace packaging, writeback & worktree snapshot returns', () => {
  it('rejects traversal, excluded paths and symlink chains before writing any artifact', async (t) => {
    const { dir, tmp, snapshot, added } = workspaceFixture(t);
    fs.symlinkSync(tmp, path.join(dir, 'link'), 'junction');
    const apply = await snapshot();
    for (const target of ['../escape', 'a/../escape', 'a\\..\\escape', path.join(tmp, 'escape'), 'C:/escape', '.git/config', 'nested/node_modules/file', 'link/escape', 'link']) {
      await assert.rejects(() => apply([added('first'), added(target)]), /remote_cas_(invalid|unsafe)_path/);
      assert.equal(fs.existsSync(path.join(dir, 'first')), false);
      assert.equal(fs.existsSync(path.join(tmp, 'escape')), false);
    }
  });

  it('verifies CAS data, preserves concurrent edits and safely retries delivery', async (t) => {
    const { dir, store, snapshot, added } = workspaceFixture(t);
    const file = path.join(dir, 'base');
    fs.writeFileSync(file, 'original');
    const apply = await snapshot();
    const modified = { ...added('base'), action: 'modified', baseSha256: store.cas.putSync('original').sha256 };
    await assert.rejects(() => apply([{ ...added('missing'), sha256: 'f'.repeat(64) }]), /missing_blob/);
    await assert.rejects(() => apply([{ ...modified, action: 'deleted', sha256: null, sizeBytes: 0, baseSha256: 'a'.repeat(64) }]), /invalid_artifact/);
    fs.writeFileSync(file, 'host edit');
    await assert.rejects(() => apply([modified]), /workspace_conflict/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'host edit');
    fs.writeFileSync(file, 'original');
    for (let i = 0; i < 2; i++) await apply([modified, added('nested/file')]);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(dir, 'nested/file'), 'utf8'), 'new');
  });

  it('reports bounded snapshots on file count and byte limits', async (t) => {
    const { dir, store } = workspaceFixture(t);
    const warnings: number[][] = [];
    const run = async () => (await packageWorkspaceAsync(store, dir, (...args) => warnings.push(args)))!.files;
    fs.writeFileSync(path.join(dir, 'large'), '');
    fs.truncateSync(path.join(dir, 'large'), 25 * 1024 * 1024);
    assert.deepEqual(await run(), []);
    fs.unlinkSync(path.join(dir, 'large'));
    for (let i = 0; i < 257; i++) fs.writeFileSync(path.join(dir, String(i)), 'x');
    assert.equal((await run()).length, 256);
    assert.deepEqual(warnings, [[0, 0], [256, 256]]);
  });

  it('respects read-only and scoped writes', async (t) => {
    const { dir, snapshot, added } = workspaceFixture(t);
    const readOnlyApply = await snapshot([]);
    await assert.rejects(() => readOnlyApply([added('file')]), /read-only/);
    const apply = await snapshot(['allowed/**']);
    await assert.rejects(() => apply([added('other/file')]), /scope/i);
    await apply([added('allowed/file')]);
    assert.equal(fs.readFileSync(path.join(dir, 'allowed/file'), 'utf8'), 'new');
  });

  it('shares file slots across directories and excludes generated trees', async (t) => {
    const { dir, store } = workspaceFixture(t);
    for (const folder of ['.git', 'node_modules', '.leaf-worktrees', 'dist', 'build', 'target', '.next', '.turbo', '.cache', 'src']) {
      fs.mkdirSync(path.join(dir, folder));
      fs.writeFileSync(path.join(dir, folder, 'main.ts'), 'x');
    }
    for (let i = 299; i >= 0; i--) fs.writeFileSync(path.join(dir, String(i)), 'x');
    const snap = (await packageWorkspaceAsync(store, dir))!;
    assert.deepEqual(snap.workspaceTruncation, { truncated: true, omittedFiles: 45, reason: 'file_limit', includedFiles: 256, includedBytes: 256 });
    assert.deepEqual(snap.files.map((f) => f.path).filter((p) => p.includes('/')), ['src/main.ts']);
    assert.deepEqual((await packageWorkspaceAsync(store, dir))!.files, snap.files);
  });

  it('clears execute bits without changing bytes and detects concurrent chmod', { skip: process.platform === 'win32' }, async (t) => {
    const { dir, snapshot, added } = workspaceFixture(t);
    const target = path.join(dir, 'script');
    fs.writeFileSync(target, 'new');
    fs.chmodSync(target, 0o750);
    const apply = await snapshot();
    const artifact = added('script');
    const change = { ...artifact, action: 'modified', baseSha256: artifact.sha256, executable: false };
    for (let i = 0; i < 2; i++) await apply([change]);
    assert.equal(fs.statSync(target).mode & 0o777, 0o640);
    const next = await snapshot();
    fs.chmodSync(target, 0o750);
    await assert.rejects(() => next([change]), /workspace_conflict/);
  });

  it('preflights and retries file/directory replacements in either order', async (t) => {
    const { dir, store, snapshot, added } = workspaceFixture(t);
    const config = path.join(dir, 'config');
    fs.writeFileSync(config, 'old');
    const deleted = (name: string, content: string) => ({ path: name, action: 'deleted', sizeBytes: 0, sha256: null, baseSha256: store.cas.putSync(content).sha256 });
    const expand = [added('config/index'), added('config/sub/file'), deleted('config', 'old')];
    const scopedApply = await snapshot(['*', 'config/index']);
    await assert.rejects(() => scopedApply(expand), /scope/i);
    assert.equal(fs.readFileSync(config, 'utf8'), 'old');
    const apply = await snapshot(['.']);
    for (let i = 0; i < 2; i++) await apply(expand);
    assert.equal(fs.readFileSync(path.join(config, 'index'), 'utf8'), 'new');

    const collapse = [added('config'), deleted('config/index', 'new'), deleted('config/sub/file', 'new')];
    const reverse = await snapshot(['.']);
    const extra = path.join(config, 'local');
    fs.writeFileSync(extra, 'local');
    await assert.rejects(() => reverse(collapse), /workspace_conflict/);
    assert.equal(fs.readFileSync(path.join(config, 'index'), 'utf8'), 'new');
    fs.unlinkSync(extra);
    for (let i = 0; i < 2; i++) await reverse(collapse);
    assert.equal(fs.readFileSync(config, 'utf8'), 'new');
  });

  it('omits generated directories and links while keeping same-named regular files', async (t) => {
    const { dir, tmp, store } = workspaceFixture(t);
    for (const name of ['.build', 'DerivedData', 'Pods', '.swiftpm', '.venv', 'venv', '__pycache__', '.pytest_cache', 'coverage', '.nyc_output', 'target', '.next', '.nuxt', '.turbo', '.svelte-kit', '.cache', 'dist-ssr', 'out', '.vite', 'vendor']) {
      const output = path.join(dir, 'nested', name);
      fs.mkdirSync(output, { recursive: true });
      fs.writeFileSync(path.join(output, 'generated'), 'skip');
    }
    fs.symlinkSync(tmp, path.join(dir, 'link'), 'junction');
    fs.writeFileSync(path.join(dir, 'target'), 'keep');
    assert.deepEqual((await packageWorkspaceAsync(store, dir))!.files.map((f) => f.path), ['target']);
  });

  it('stages uploads from a delegate goal without requiring attachment arrays', async t => {
    const { tmp, store } = workspaceFixture(t);
    const db = openKernelDb(path.join(tmp, 'state.db'));
    t.after(() => db.close());
    const image = 'a'.repeat(64);
    const uploads = store.uploadsDir;
    for (const sub of ['images', 'files']) fs.mkdirSync(path.join(uploads, sub), { recursive: true });
    fs.writeFileSync(path.join(uploads, 'images', image + '.png'), 'picture');
    fs.writeFileSync(path.join(uploads, 'files', 'report_1.txt'), 'report');
    fs.writeFileSync(path.join(uploads, 'files', 'report_1.meta.json'), JSON.stringify({ name: 'notes.txt' }));
    const goal = `Compare ![image](/api/images/${image}) with /api/files/report_1，see /api/files/report_1.`;
    db.raw.exec(`INSERT INTO actors (id, kind, name, status, model, updated_at)
      VALUES ('worker', 'worker', 'Worker', 'idle', 'codex-cli/gpt-5', 1)`);
    db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
      VALUES ('worker', 'root', 'delegate', ?, 'now', 1, 1)`).run(JSON.stringify({ cli: 'codex', goal, preferredNodeId: 'mac' }));
    const cache: RunnableQueryStmtCache = { runnableStmt: null, initialized: false };
    const [candidate] = queryRunnableActorsFromDb(db.raw, cache, 2, 30_000, 1);
    assert.equal(candidate!.remotePrompt, goal);
    const result = await remoteContextAsync(candidate!, db.raw, store);
    assert.deepEqual(result.attachments?.map(a => [a.kind, a.name, store.cas.getSync(a.sha256)?.data.toString()]),
      [['image', image + '.png', 'picture'], ['file', 'notes.txt', 'report']]);
    const explicit = await remoteContextAsync({ ...candidate!, files: ['/api/files/report_1'] }, db.raw, store);
    assert.equal(explicit.attachments?.length, 2);
  });

  it('ignores external, missing, redirected and malformed goal references and verifies IM downloads', async t => {
    const { tmp, store } = workspaceFixture(t);
    const attachmentsDir = path.join(tmp, 'attachments');
    fs.mkdirSync(attachmentsDir);
    fs.writeFileSync(path.join(attachmentsDir, 'note.txt'), 'hello');
    const outside = path.join(tmp, 'outside');
    fs.writeFileSync(outside, 'private');
    fs.symlinkSync(outside, path.join(attachmentsDir, 'link.txt'));
    fs.mkdirSync(path.join(store.uploadsDir, 'files'), { recursive: true });
    fs.writeFileSync(path.join(store.uploadsDir, 'files', 'ok.txt'), 'ok');
    fs.linkSync(outside, path.join(store.uploadsDir, 'files', 'linked.txt'));
    const stage = (remotePrompt: string) => remoteContextAsync({ actorId: 'w', kind: 'worker', remotePrompt },
      undefined, { ...store, attachmentsDir });
    const ignored = await stage([
      'https://example.org/api/files/ok', '/api/files/ok/../outside', '/api/files/ok%2f..', '/api/files/linked',
      '/api/files/missing', '/api/attachments/%2e%2e%2foutside', '/api/attachments/link.txt', outside,
    ].join(' '));
    assert.equal(ignored.attachments, undefined);
    const sha = computeSha256(Buffer.from('hello'));
    const url = '/api/attachments/note.txt?download=';
    assert.deepEqual((await stage(url + sha)).attachments, [{ kind: 'file', name: 'note.txt', sha256: sha }]);
    await assert.rejects(stage(url + '0'.repeat(64)), /remote_cas_invalid_attachment/);
  });

  it('rejects traversal, direct paths, links and oversized attachment sets', async (t) => {
    const { tmp, store } = workspaceFixture(t);
    const files = path.join(store.uploadsDir, 'files');
    fs.mkdirSync(files, { recursive: true });
    const outside = path.join(tmp, 'outside');
    fs.writeFileSync(outside, 'private');
    fs.linkSync(outside, path.join(files, 'link.txt'));
    fs.writeFileSync(path.join(files, 'large.txt'), '');
    fs.truncateSync(path.join(files, 'large.txt'), 24 * 1024 * 1024 + 1);
    fs.writeFileSync(path.join(files, 'ok.txt'), 'ok');
    const stage = (remotePrompt: string) => remoteContextAsync({ actorId: 'w', kind: 'worker', remotePrompt }, undefined, store);
    await assert.rejects(stage('/api/files/large'), /remote_cas_invalid_attachment/);
    await assert.rejects(stage(Array.from({ length: 33 }, (_, i) => `/api/files/id-${i}`).join(' ')), /remote_cas_invalid_attachment/);
    for (const entries of [['/api/files/../../outside'], [{ localPath: outside }], ['/api/files/link'], ['/api/files/large'], Array(33).fill('/api/files/ok')]) {
      await assert.rejects(() => remoteContextAsync({ actorId: 'w', kind: 'worker', files: entries }, undefined, store), /remote_cas_invalid_attachment/);
    }
  });

  it('checks IM paths, hashes and combined CAS budgets in remote manifests', async t => {
    const { tmp, store } = workspaceFixture(t);
    t.mock.method(os, 'homedir', () => tmp);
    const attachmentsDir = path.join(tmp, '.leaf', 'attachments');
    const imStore = { ...store, attachmentsDir };
    fs.mkdirSync(attachmentsDir, { recursive: true });
    const outside = path.join(tmp, 'om_file.txt');
    const localPath = path.join(attachmentsDir, path.basename(outside));
    const url = '/api/attachments/om_file.txt';
    const sha256 = computeSha256(Buffer.from('ok'));
    fs.writeFileSync(outside, 'private');
    fs.writeFileSync(localPath, 'ok');
    fs.symlinkSync(outside, path.join(attachmentsDir, 'sym.txt'));
    fs.linkSync(outside, path.join(attachmentsDir, 'hard.txt'));
    fs.writeFileSync(path.join(attachmentsDir, 'large.txt'), '');
    fs.truncateSync(path.join(attachmentsDir, 'large.txt'), 24 * 1024 * 1024);
    const base = { actorId: 'w', kind: 'worker', files: [url] };
    const valid = { ...base, attachments: [{ kind: 'file', localPath, sha256 }] };
    assert.equal((await remoteContextAsync(valid, undefined, imStore)).attachments?.[1]?.sha256, sha256);
    for (const attachments of [
      [{ localPath: outside }], [{ localPath, url: '/api/attachments/different.txt' }],
      [{ localPath: path.join(attachmentsDir, 'sym.txt') }], [{ localPath: path.join(attachmentsDir, 'hard.txt') }],
      [{ localPath, sha256: '0'.repeat(64) }], [{ localPath, url: url + '?download=' + '0'.repeat(64) }],
      [{ localPath, sha256: '0'.repeat(64), url: url + '?download=' + sha256 }],
      [{ localPath: path.join(attachmentsDir, 'large.txt') }], Array(32).fill({ localPath }),
    ]) {
      const args = [{ ...base, attachments }, undefined, imStore] as const;
      await assert.rejects(remoteContextAsync(...args), /remote_cas_invalid_attachment/);
    }
    const redirected = path.join(tmp, 'redirected');
    fs.symlinkSync(attachmentsDir, redirected, 'junction');
    const args = [base, undefined, { ...store, attachmentsDir: redirected }] as const;
    await assert.rejects(remoteContextAsync(...args), /remote_cas_invalid_attachment/);
  });

  it('file snapshot returns preserve staged edits, reject branch switches and commit once on retry', async (t) => {
    const { tmp, store } = workspaceFixture(t);
    const cwd = path.join(tmp, 'child');
    const git = (...args: string[]) => execGitAsync(args, { cwd });
    await execGitAsync(['init', '-b', 'main'], { cwd: tmp });
    await execGitAsync(['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-m', 'init'], { cwd: tmp });
    await execGitAsync(['worktree', 'add', '-b', 'worker', cwd], { cwd: tmp });
    const { binding, files } = (await packageWorkspaceAsync(store, cwd))!;
    const worktree = { branch: 'worker', head: await cleanWorktreeHead(cwd, 'worker') };
    const manifest = store.cas.putSync(JSON.stringify({ files })).sha256;
    const receipt = { turnId: 'turn', actorId: 'w', nodeId: 'peer', completedAt: 1, outcome: 'ok' as const };
    const artifacts = [{ path: 'run.sh', action: 'added', sizeBytes: 3, sha256: store.cas.putSync('run').sha256, executable: true }];
    const outputSha256 = store.cas.putSync(JSON.stringify({ schemaVersion: 1, ...receipt, artifacts, inputBlobRefs: [manifest] })).sha256;
    const apply = async () => applyWorkspaceAsync(store, { ...binding, worktree, manifest }, { ...receipt, outputSha256 });
    fs.writeFileSync(path.join(cwd, 'mine'), 'local');
    await git('add', 'mine');
    await assert.rejects(apply(), /workspace_conflict/);
    assert.equal(await git('status', '--porcelain'), 'A  mine\n');
    await git('rm', '-f', 'mine');
    await git('switch', '-c', 'other');
    await assert.rejects(apply(), /workspace_conflict/);
    await git('switch', 'worker');
    await apply();
    await apply();
    assert.equal((await git('rev-list', '--count', 'main..HEAD')).trim(), '1');
    assert.equal(await git('status', '--porcelain'), '');
    if (process.platform !== 'win32') assert.match(await git('ls-files', '-s'), /^100755/);
  });
});

describe('Node CAS access scope, rate limits, quotas & journal recovery', () => {
  it('scopes HEAD and GET to verified uploads and active lease inputs', async (t) => {
    const { gateway, tracesDir, request, put } = await setupCasPolicyStack(t);
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const trace = cas.putSync('unrelated trace').sha256;
    const file = cas.putSync('input file').sha256;
    const manifest = cas.putSync(JSON.stringify({ files: [{ path: 'input', sha256: file }] })).sha256;
    const output = JSON.stringify({ files: [{ path: 'other', sha256: trace }] });
    const sha = computeSha256(Buffer.from(output));
    assert.equal((await put('beta', output)).status, 200);
    assert.equal((await request('alpha', 'PUT', trace, 'wrong')).status, 422);
    const leases = gateway.nodeBridge.wssServer.leaseMachine;
    assert.ok(leases.assignTurn('turn', 'alpha', Date.now(), 1, { inputManifestSha256: manifest }).ok);
    for (const method of ['HEAD', 'GET']) {
      for (const digest of [manifest, file]) {
        assert.equal((await request('alpha', method, digest)).status, 200);
        assert.equal((await request('beta', method, digest)).status, 404);
      }
      assert.equal((await request('alpha', method, sha)).status, 404);
      assert.equal((await request('beta', method, sha)).status, 200);
      for (const node of ['alpha', 'beta']) assert.equal((await request(node, method, trace)).status, 404);
    }
    leases.cancelTurn('turn', 'done');
    for (const digest of [manifest, file]) assert.equal((await request('alpha', 'GET', digest)).status, 404);
  });

  it('limits attempts per authenticated node before staging', async (t) => {
    const { put } = await setupCasPolicyStack(t, { LEAF_NODE_CAS_RATE_MAX: '1' });
    assert.equal((await put('alpha', 'first')).status, 200);
    const limited = await put('alpha', 'second');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal((await put('beta', 'second')).status, 200);
  });

  it('enforces durable node and global quotas across concurrent commits and retries', async (t) => {
    const env = { LEAF_NODE_CAS_NODE_QUOTA_BYTES: '5', LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '7' };
    const { tracesDir, put } = await setupCasPolicyStack(t, env);
    const results = await Promise.all(['aaaa', 'bbbb'].map((body) => put('alpha', body)));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 507]);
    assert.equal((await put('alpha', results[0]!.ok ? 'aaaa' : 'bbbb')).status, 200);
    assert.equal((await put('beta', 'xyz')).status, 200);
    assert.equal((await put('beta', 'x')).status, 507);
    const reopened = new NodeCasPolicy(tracesDir, env);
    try {
      assert.equal(reopened.remaining('alpha', computeSha256(Buffer.from('x'))), 0);
    } finally {
      reopened.close();
    }
  });

  it('bounds chunked staging without Content-Length and releases capacity after rejection', async (t) => {
    const { baseUrl, put } = await setupCasPolicyStack(t, { LEAF_NODE_CAS_NODE_QUOTA_BYTES: '3' });
    const sha = computeSha256(Buffer.from('abcd'));
    const init = {
      method: 'PUT',
      headers: { Authorization: 'Bearer alpha-secret' },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from('ab'));
          controller.enqueue(Buffer.from('cd'));
          controller.close();
        },
      }),
      duplex: 'half',
    };
    assert.equal((await fetch(`${baseUrl}/api/node/cas/${sha}`, init)).status, 507);
    assert.equal((await put('alpha', 'abc')).status, 200);
  });

  it('preserves the configured disk reserve', async (t) => {
    const { put } = await setupCasPolicyStack(t, { LEAF_NODE_CAS_MIN_FREE_BYTES: String(Number.MAX_SAFE_INTEGER) });
    assert.equal((await put('alpha', 'test')).status, 507);
  });

  it('recovers ownership and quotas after a torn append and accepts further uploads', async (t) => {
    const { gateway, tracesDir } = await setupCasPolicyStack(t);
    const env = { LEAF_NODE_CAS_NODE_QUOTA_BYTES: '5', LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '7' };
    const filename = path.join(tracesDir, '.node-uploads.jsonl');
    const sha = new LocalCasBlobStore({ rootDir: tracesDir }).putSync('abc').sha256;
    const other = computeSha256(Buffer.from('x'));
    const first = new NodeCasPolicy(tracesDir, env);
    try {
      assert.ok(first.charge('alpha', sha, 3));
    } finally {
      first.close();
    }
    fs.appendFileSync(filename, `["beta","${sha}`);
    const recovered = new NodeCasPolicy(tracesDir, env);
    try {
      assert.equal(await recovered.canRead(gateway.nodeBridge, 'alpha', sha), true);
      assert.equal(await recovered.canRead(gateway.nodeBridge, 'beta', sha), false);
      assert.ok(recovered.charge('alpha', sha, 3));
      assert.equal(recovered.remaining('alpha', other), 2);
      assert.equal(recovered.remaining('beta', other), 4);
      assert.ok(recovered.charge('beta', sha, 3));
    } finally {
      recovered.close();
    }
    const reopened = new NodeCasPolicy(tracesDir, env);
    try {
      assert.equal(await reopened.canRead(gateway.nodeBridge, 'beta', sha), true);
      assert.equal(reopened.remaining('alpha', other), 1);
      assert.equal(fs.readFileSync(filename, 'utf8').trim().split('\n').length, 2);
    } finally {
      reopened.close();
    }
  });

  it('fails fast on remote-cas dispatch when actor work_dir is a shared temp root without scanning or retrying', async (t) => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-remote-unsafe-root-');
    const kdb = openKernelDb(dbPath);
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const fakeSharedTmp = path.join(dir, 'shared-tmp');
    const restrictedForeignDir = path.join(fakeSharedTmp, 'foreign-0700');
    const dedicatedWorkDir = path.join(fakeSharedTmp, 'dedicated-worker-dir');
    fs.mkdirSync(restrictedForeignDir, { recursive: true });
    fs.mkdirSync(dedicatedWorkDir, { recursive: true });
    fs.writeFileSync(path.join(dedicatedWorkDir, 'task.txt'), 'ok\n');
    if (process.platform !== 'win32') {
      fs.chmodSync(restrictedForeignDir, 0o000);
    }

    const prevTmpdir = process.env.TMPDIR;
    const prevTmp = process.env.TMP;
    const prevTemp = process.env.TEMP;
    t.after(() => {
      if (process.platform !== 'win32') {
        try { fs.chmodSync(restrictedForeignDir, 0o700); } catch { /* ignore */ }
      }
      if (prevTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmpdir;
      if (prevTmp === undefined) delete process.env.TMP; else process.env.TMP = prevTmp;
      if (prevTemp === undefined) delete process.env.TEMP; else process.env.TEMP = prevTemp;
    });

    process.env.TMPDIR = fakeSharedTmp;
    process.env.TMP = fakeSharedTmp;
    process.env.TEMP = fakeSharedTmp;

    let now = 1_700_000_100_000;
    const realFakeSharedTmp = fs.realpathSync(fakeSharedTmp);
    const realDedicatedDir = fs.realpathSync(dedicatedWorkDir);

    kdb.inTransaction(() => {
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
        .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', realDedicatedDir, now);
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
        .run('worker-bad-root', 'worker', 'Bad Root Worker', 'coordinator', 'codex/gpt-5', realFakeSharedTmp, now);
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
        .run('worker-good-sub', 'worker', 'Good Subdir Worker', 'coordinator', 'codex/gpt-5', realDedicatedDir, now);
      kdb.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'I100', 'now', ?, ?, ?)`)
        .run('worker-bad-root', JSON.stringify({ goal: 'should fail fast', preferredNodeId: 'mac-remote-1' }), now - 20, now - 20);
      kdb.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'I100', 'now', ?, ?, ?)`)
        .run('worker-good-sub', JSON.stringify({ goal: 'should dispatch cleanly', preferredNodeId: 'mac-remote-1' }), now - 10, now - 10);
    });

    const store = new GatewayRoStore({ dbPath, tracesDir });
    const macNode = makeRemoteNode('mac-remote-1', { lastSeenAt: now });
    const { bridge, dispatches } = createMockBridge([macNode], { now: () => now });
    const boundaries: BoundaryRequest[] = [];
    const dispatcher = new GatewayNodeTurnDispatcher({
      workspaceStore: { cas, excluded: [] },
      putInputManifest: async (data) => (await cas.put(data)).sha256,
      nodeBridge: bridge,
      store,
      now: () => now,
      getNodeDispatchPolicy: () => ({
        mode: 'active',
        maxConcurrentDispatches: 4,
        remoteCasTransport: true,
      }),
      getSchedulerState: async () => ({ draining: false, quarantinedActorIds: [] }),
      commitBoundary: async (req) => {
        boundaries.push(req);
        if (req.actorStatus === 'held') {
          kdb.raw.prepare(`UPDATE actors SET status = 'held', updated_at = ? WHERE id = ?`).run(now, req.actorId);
        }
        return { ok: true };
      },
      log: () => {},
    });

    try {
      await dispatcher.tickOnce();
      await waitFor(() => boundaries.some((b) => b.actorId === 'worker-bad-root'), 5_000);

      // Bad root actor must be terminally held on first attempt with clear actionable error (never EACCES, never backed off).
      const badBoundary = boundaries.find((b) => b.actorId === 'worker-bad-root');
      assert.ok(badBoundary);
      assert.equal(badBoundary.actorStatus, 'held');
      const parentNotice = badBoundary.outboundInbox?.[0]?.payload as { body?: string } | undefined;
      assert.match(parentNotice?.body ?? '', /remote_cas_unsafe_root/i);
      assert.match(parentNotice?.body ?? '', /dedicated subdirectory/i);
      assert.doesNotMatch(parentNotice?.body ?? '', /EACCES/i);
      assert.equal(dispatcher.getMetrics().backedOffActors, 0);

      // Sibling worker with dedicated subdirectory must have dispatched cleanly to the remote node.
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0]!.frame.actorId, 'worker-good-sub');
    } finally {
      if (process.platform !== 'win32') {
        try { fs.chmodSync(restrictedForeignDir, 0o700); } catch { /* ignore */ }
      }
      await dispatcher.stop();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('dispatches a dedicated workspace containing an unreadable nested subdirectory without holding the worker and logs a structured warning', async (t) => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-node-eacces-subdir-');
    const kdb = openKernelDb(dbPath);
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const projectDir = path.join(dir, 'project');
    const nestedUnreadableDir = path.join(projectDir, 'foreign-0700');
    fs.mkdirSync(nestedUnreadableDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'ok.txt'), 'dispatchable\n');
    fs.writeFileSync(path.join(nestedUnreadableDir, 'hidden.txt'), 'restricted\n');

    const now = 1_700_000_200_000;
    const realProjectDir = fs.realpathSync(projectDir);
    const canTestRealChmod = process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0);
    if (canTestRealChmod) {
      fs.chmodSync(nestedUnreadableDir, 0o000);
    }
    t.after(() => {
      if (canTestRealChmod) {
        try { fs.chmodSync(nestedUnreadableDir, 0o700); } catch { /* ignore */ }
      }
    });

    kdb.inTransaction(() => {
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
        .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', realProjectDir, now);
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
        .run('worker-with-locked-sub', 'worker', 'Worker', 'coordinator', 'codex/gpt-5', realProjectDir, now);
      kdb.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'I100', 'now', ?, ?, ?)`)
        .run('worker-with-locked-sub', JSON.stringify({ goal: 'run despite unreadable subdir', preferredNodeId: 'mac-remote-1' }), now - 10, now - 10);
    });

    const store = new GatewayRoStore({ dbPath, tracesDir });
    const macNode = makeRemoteNode('mac-remote-1', { lastSeenAt: now });
    const { bridge, dispatches } = createMockBridge([macNode], { now: () => now });
    const logs: Array<Record<string, unknown>> = [];
    const boundaries: BoundaryRequest[] = [];
    const dispatcher = new GatewayNodeTurnDispatcher({
      workspaceStore: { cas, excluded: [] },
      putInputManifest: async (data) => (await cas.put(data)).sha256,
      nodeBridge: bridge,
      store,
      now: () => now,
      getNodeDispatchPolicy: () => ({
        mode: 'active',
        maxConcurrentDispatches: 4,
        remoteCasTransport: true,
      }),
      getSchedulerState: async () => ({ draining: false, quarantinedActorIds: [] }),
      commitBoundary: async (req) => {
        boundaries.push(req);
        return { ok: true };
      },
      log: (entry) => logs.push(entry as Record<string, unknown>),
    });

    try {
      await dispatcher.tickOnce();
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0]!.frame.actorId, 'worker-with-locked-sub');
      assert.equal(boundaries.filter((b) => b.actorStatus === 'held').length, 0);
      if (canTestRealChmod) {
        assert.equal(dispatches[0]!.frame.workspaceTruncation?.truncated, true);
        assert.equal(dispatches[0]!.frame.workspaceTruncation?.reason, 'permission_denied');
        const warnLog = logs.find((l) => l.event === 'gateway.node_turn_dispatcher.remote_workspace_unreadable_entries');
        assert.ok(warnLog, 'Expected structured warning log for skipped unreadable entries');
        assert.equal(warnLog.skippedUnreadableCount, 1);
      }
    } finally {
      if (canTestRealChmod) {
        try { fs.chmodSync(nestedUnreadableDir, 0o700); } catch { /* ignore */ }
      }
      await dispatcher.stop();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
