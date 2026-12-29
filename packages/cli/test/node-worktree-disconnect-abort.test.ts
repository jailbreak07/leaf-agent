import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GatewayServer } from '../../gateway/src/index.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  RuntimeDriverRegistry,
  TURN_BUSY_FEATURE,
  createGatewayNodeWssBridge,
} from '../../node/src/index.ts';
import { PolicyStore } from '../../platform/src/index.ts';
import { BoundaryClient } from '../../runner/src/index.ts';
import { startNodeDaemon, type RunningNodeDaemon } from '../src/node-daemon.ts';
import { createDeferred, createTcpProxy, waitForCondition } from './helpers/async.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { initTempGitRepo } from './helpers/git.ts';
import { makeFakeDriver } from './helpers/stubs.ts';

function hashTokenSha256(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

async function setupWorktreeDisconnectStack(opts: { graceDisconnectMs: number; worktreeLeaseTtlMs: number }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wt-disconnect-e2e-'));
  const repoDir = path.join(dir, 'repo');
  const wtDir = path.join(dir, 'xwt', 'worker-wt');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.dirname(wtDir), { recursive: true });
  await initTempGitRepo(repoDir, { 'README.md': 'worktree disconnect base\n' });
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'feat/wt-disconnect', wtDir], { stdio: 'pipe' });

  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const socketPath = path.join(dir, 'kernel.sock');
  const policyFilePath = path.join(dir, 'policy.json');
  fs.mkdirSync(tracesDir, { recursive: true });

  const env = cleanCtxTestEnv({
    HOME: dir,
    LEAF_DATA_DIR: dir,
    LEAF_STATE_DB: dbPath,
    LEAF_TRACES_DIR: tracesDir,
    LEAF_KERNEL_SOCK: socketPath,
    LEAF_KERNEL_SOCKET: socketPath,
    LEAF_MODE: 'local',
    LEAF_MODEL_PROVIDER: 'mock',
  });
  new PolicyStore({ policyFilePath, env }).update(
    { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000 } } },
    { actorId: 'root' },
  );

  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, {
    dbPath,
    tracesDir,
    socketPath,
    policyFilePath,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
    idleSweepIntervalMs: 0,
    nodeReapIntervalMs: 0,
    env,
  });
  let gateway: GatewayServer | null = null;
  let nodeBridge: ReturnType<typeof createGatewayNodeWssBridge> | null = null;
  let admin: BoundaryClient | null = null;
  try {
    await kernel.start();

    const tokenA = 'tok-wt-disconnect-node-a';
    const tokenB = 'tok-wt-disconnect-node-b';
    let gatewayRef: GatewayServer | null = null;
    nodeBridge = createGatewayNodeWssBridge({
      features: [TURN_BUSY_FEATURE],
      env,
      kernelSocketPath: socketPath,
      graceDisconnectMs: opts.graceDisconnectMs,
      nodeTokens: [
        { nodeId: 'node-wt-a', tokenSha256: hashTokenSha256(tokenA) },
        { nodeId: 'node-wt-b', tokenSha256: hashTokenSha256(tokenB) },
      ],
      onNodeRegistered: (node) => gatewayRef?.nodeTurnDispatcher?.onNodeRegistered(node),
      onNodeHeartbeat: (node) => gatewayRef?.nodeTurnDispatcher?.onNodeHeartbeat(node),
      onNodeDisconnected: (nodeId) => gatewayRef?.nodeTurnDispatcher?.onNodeDisconnected(nodeId),
      onTurnAck: (frame) => gatewayRef?.nodeTurnDispatcher?.onTurnAck(frame.turnId, frame.accepted, frame.reason),
      onTurnProgress: (frame, nodeId) => gatewayRef?.nodeTurnDispatcher?.onTurnProgress(frame, nodeId),
      onTurnComplete: (frame, nodeId) =>
        gatewayRef?.nodeTurnDispatcher?.onTurnComplete(frame.turnId, frame.outcome, {
          ...(frame.outputSha256 !== undefined ? { outputSha256: frame.outputSha256 } : {}),
          ...(frame.error !== undefined ? { error: frame.error } : {}),
          nodeId,
          leaseEpoch: frame.leaseEpoch,
          completedAt: frame.ts,
        }),
      getDispatchedTurnMeta: (turnId) => gatewayRef?.nodeTurnDispatcher?.getDispatchedTurnOwnership(turnId) ?? null,
    });

    gateway = new GatewayServer({
      settingsPath: path.join(dir, 'settings.json'),
      dbPath,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      policyFilePath,
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      autoDiscoverPlugins: false,
      env,
      nodeBridge,
      nodeTurnDispatcher: {
        tickMs: 40,
        syncPollMs: 40,
        worktreeLeaseTtlMs: opts.worktreeLeaseTtlMs,
        worktreeLeaseHeartbeatMs: Math.max(100, Math.floor(opts.worktreeLeaseTtlMs / 3)),
      },
    });
    gatewayRef = gateway;
    const addr = await gateway.start();

    admin = new BoundaryClient(socketPath);
    await admin.connect();
    await admin.request({
      op: 'actor.upsert',
      actor: {
        id: 'worker-wt-disconnect',
        kind: 'worker',
        name: 'Worktree Disconnect Worker',
        status: 'idle',
        model: 'codex-cli/gpt-5',
        workDir: wtDir,
        workspace: {
          kind: 'worktree',
          id: 'worker-wt-disconnect',
          root: wtDir,
          repo: repoDir,
          branch: 'feat/wt-disconnect',
          writeScope: ['.'],
        },
        requiredCapabilities: ['linux-x64'],
      },
    });

    return {
      dir,
      wtDir,
      db,
      kernel,
      gateway,
      nodeBridge,
      addr,
      admin,
      env,
      tokenA,
      tokenB,
      async close() {
        await admin?.close().catch(() => {});
        await gateway?.close().catch(() => {});
        await nodeBridge?.close().catch(() => {});
        await kernel.close().catch(() => {});
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await admin?.close().catch(() => {});
    await gateway?.close().catch(() => {});
    await nodeBridge?.close().catch(() => {});
    await kernel.close().catch(() => {});
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

describe('Real Kernel + Gateway + dual startNodeDaemon worktree disconnect abort', () => {
  it('aborts disconnected Node A before worktree lease expiry hands off to Node B, preventing parallel execution and stale pendingCompletions', async () => {
    const graceDisconnectMs = 700;
    const worktreeLeaseTtlMs = 1_100;
    const stack = await setupWorktreeDisconnectStack({ graceDisconnectMs, worktreeLeaseTtlMs });
    const proxyA = await createTcpProxy(stack.addr.port);

    let currentlyRunning = 0;
    let maxConcurrentRunning = 0;
    let nodeARuns = 0;
    let nodeBRuns = 0;
    let nodeAAbortedAt = 0;
    let nodeBStartedAt = 0;
    let nodeAAbortReason: string | null = null;
    const nodeAStarted = createDeferred<void>();
    const nodeAAborted = createDeferred<void>();
    const nodeBStarted = createDeferred<void>();

    const driversA = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (_req, signal) {
        nodeARuns += 1;
        currentlyRunning += 1;
        maxConcurrentRunning = Math.max(maxConcurrentRunning, currentlyRunning);
        nodeAStarted.resolve();
        try {
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              nodeAAbortReason = String(signal.reason);
              nodeAAbortedAt = Date.now();
              nodeAAborted.resolve();
              resolve();
              return;
            }
            signal.addEventListener(
              'abort',
              () => {
                nodeAAbortReason = String(signal.reason);
                nodeAAbortedAt = Date.now();
                nodeAAborted.resolve();
                resolve();
              },
              { once: true },
            );
          });
          return;
        } finally {
          currentlyRunning -= 1;
        }
      }),
    ]);

    const driversB = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* () {
        nodeBRuns += 1;
        nodeBStartedAt = Date.now();
        currentlyRunning += 1;
        maxConcurrentRunning = Math.max(maxConcurrentRunning, currentlyRunning);
        nodeBStarted.resolve();
        try {
          await new Promise((r) => setTimeout(r, 80));
          yield {
            type: 'completed',
            runtimeId: 'codex',
            text: 'ANSWER-b',
            usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.12 },
            latencyMs: 80,
            timestamp: Date.now(),
          };
        } finally {
          currentlyRunning -= 1;
        }
      }),
    ]);

    let daemonA: RunningNodeDaemon | null = null;
    let daemonB: RunningNodeDaemon | null = null;
    try {
      const dataDirA = path.join(stack.dir, 'node-a-data');
      const dataDirB = path.join(stack.dir, 'node-b-data');
      fs.mkdirSync(dataDirA, { recursive: true });
      fs.mkdirSync(dataDirB, { recursive: true });

      daemonA = await startNodeDaemon({
        nodeId: 'node-wt-a',
        url: proxyA.url,
        token: stack.tokenA,
        mode: 'remote-cas',
        platform: 'linux',
        arch: 'x64',
        capabilities: ['linux-x64'],
        dataDir: dataDirA,
        remoteTurnRuntimeDrivers: driversA,
        runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        explicitAgents: true,
        reconnectBaseMs: 30,
        reconnectMaxMs: 60,
        emitLogs: false,
        env: stack.env,
      });

      // Dispatch 1 message so Node A claims the worktree turn.
      await stack.admin.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-wt-disconnect',
          senderId: 'user',
          kind: 'user_msg',
          readUrgency: 'now',
          payload: { text: 'run worktree task on linux-x64', requiredCapabilities: ['linux-x64'] },
        },
      });
      await nodeAStarted.promise;

      // Connect Node B after Node A has started.
      daemonB = await startNodeDaemon({
        nodeId: 'node-wt-b',
        url: `ws://127.0.0.1:${stack.addr.port}/ws/node`,
        token: stack.tokenB,
        mode: 'remote-cas',
        platform: 'linux',
        arch: 'x64',
        capabilities: ['linux-x64'],
        dataDir: dataDirB,
        remoteTurnRuntimeDrivers: driversB,
        runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        explicitAgents: true,
        reconnectBaseMs: 30,
        reconnectMaxMs: 60,
        emitLogs: false,
        env: stack.env,
      });

      // Cut Node A's connection and block reconnects.
      const disconnectAt = Date.now();
      proxyA.setAllowed(false);
      proxyA.dropAll();

      // Wait for Kernel worktree lease to enter waiting_node, then align its expires_at to the fast test TTL
      // (mirroring production 90s graceDisconnectMs vs 120s worktreeLeaseTtlMs ratio: 700ms vs 1100ms).
      await waitForCondition(() => {
        const row = stack.db.raw
          .prepare(`SELECT status FROM worktree_leases WHERE node_id = 'node-wt-a' ORDER BY lease_epoch DESC LIMIT 1`)
          .get() as { status?: string } | undefined;
        return row?.status === 'waiting_node';
      }, 3_000, 15);
      stack.db.raw
        .prepare(`UPDATE worktree_leases SET expires_at = ? WHERE node_id = 'node-wt-a' AND status = 'waiting_node'`)
        .run(disconnectAt + worktreeLeaseTtlMs);

      // Node A MUST abort at graceDisconnectMs (~700ms) BEFORE Node B starts (~1100ms).
      await Promise.race([
        nodeAAborted.promise,
        new Promise<never>((_r, reject) =>
          setTimeout(() => reject(new Error('Node A did not abort on disconnect grace')), 3_000),
        ),
      ]);
      assert.equal(nodeAAbortReason, 'transport_disconnected');
      assert.equal(nodeBRuns, 0, 'Node B must not have started before Node A aborted');

      // Now Gateway expires Node A's worktree lease and hands off lease_epoch=2 to Node B.
      await Promise.race([
        nodeBStarted.promise,
        new Promise<never>((_r, reject) =>
          setTimeout(() => reject(new Error('Node B did not take over after worktree lease expiry')), 4_000),
        ),
      ]);
      assert.ok(
        nodeAAbortedAt <= nodeBStartedAt,
        `expected Node A abort (${nodeAAbortedAt}) <= Node B start (${nodeBStartedAt})`,
      );
      assert.equal(maxConcurrentRunning, 1, 'Node A and Node B must NEVER run simultaneously');

      // Wait for Node B to commit ANSWER-b and drain inbox.
      await waitForCondition(() => {
        const row = stack.db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'worker-wt-disconnect' AND drained_at IS NULL`)
          .get() as { cnt: number };
        return row.cnt === 0;
      }, 5_000, 25);

      const spendRow = stack.db.raw
        .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(cost_cents), 0) AS cents FROM api_spend WHERE actor_id = 'worker-wt-disconnect'`)
        .get() as { cnt: number; cents: number };
      assert.equal(spendRow.cnt, 1);
      assert.equal(spendRow.cents, 12);
      assert.equal(nodeARuns, 1);
      assert.equal(nodeBRuns, 1);

      // Re-enable Node A: it must reconnect cleanly with 0 active turns and 0 stale pendingCompletions.
      proxyA.setAllowed(true);
      await waitForCondition(() => daemonA!.client.isConnected(), 4_000, 20);
      assert.equal(daemonA.client.getActiveTurnCount(), 0);
      assert.equal(daemonA.client.getPendingCompletionCount(), 0);
    } finally {
      if (daemonA) await daemonA.stop('test_done').catch(() => {});
      if (daemonB) await daemonB.stop('test_done').catch(() => {});
      await proxyA.close().catch(() => {});
      await stack.close();
    }
  });

  it('control: short disconnect within grace window continues seamlessly on Node A without aborting or dispatching Node B', async () => {
    const stack = await setupWorktreeDisconnectStack({ graceDisconnectMs: 3_000, worktreeLeaseTtlMs: 4_000 });
    const proxyA = await createTcpProxy(stack.addr.port);

    let nodeARuns = 0;
    let nodeBRuns = 0;
    let nodeAAborted = false;
    const nodeAStarted = createDeferred<void>();
    const releaseNodeA = createDeferred<void>();
    const nodeAContinued = createDeferred<void>();

    const driversA = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (_req, signal) {
        nodeARuns += 1;
        signal.addEventListener(
          'abort',
          () => {
            nodeAAborted = true;
          },
          { once: true },
        );
        nodeAStarted.resolve();
        await releaseNodeA.promise;
        yield {
          type: 'completed',
          runtimeId: 'codex',
          text: 'ANSWER-a-short-disconnect',
          usage: { inputTokens: 80, outputTokens: 20, costUsd: 0.12 },
          latencyMs: 50,
          timestamp: Date.now(),
        };
      }),
    ]);

    const driversB = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* () {
        nodeBRuns += 1;
        yield {
          type: 'completed',
          runtimeId: 'codex',
          text: 'ANSWER-b-unexpected',
          latencyMs: 1,
          timestamp: Date.now(),
        };
      }),
    ]);

    let daemonA: RunningNodeDaemon | null = null;
    let daemonB: RunningNodeDaemon | null = null;
    try {
      const dataDirA = path.join(stack.dir, 'node-a-ctrl');
      const dataDirB = path.join(stack.dir, 'node-b-ctrl');
      fs.mkdirSync(dataDirA, { recursive: true });
      fs.mkdirSync(dataDirB, { recursive: true });

      daemonA = await startNodeDaemon({
        nodeId: 'node-wt-a',
        url: proxyA.url,
        token: stack.tokenA,
        mode: 'remote-cas',
        platform: 'linux',
        arch: 'x64',
        capabilities: ['linux-x64'],
        dataDir: dataDirA,
        remoteTurnRuntimeDrivers: driversA,
        runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        explicitAgents: true,
        reconnectBaseMs: 25,
        reconnectMaxMs: 50,
        emitLogs: false,
        onReconcileDirective: (d) => {
          if (d.action === 'continue') nodeAContinued.resolve();
        },
        env: stack.env,
      });

      await stack.admin.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-wt-disconnect',
          senderId: 'user',
          kind: 'user_msg',
          readUrgency: 'now',
          payload: { text: 'short disconnect control task', requiredCapabilities: ['linux-x64'] },
        },
      });
      await nodeAStarted.promise;

      daemonB = await startNodeDaemon({
        nodeId: 'node-wt-b',
        url: `ws://127.0.0.1:${stack.addr.port}/ws/node`,
        token: stack.tokenB,
        mode: 'remote-cas',
        platform: 'linux',
        arch: 'x64',
        capabilities: ['linux-x64'],
        dataDir: dataDirB,
        remoteTurnRuntimeDrivers: driversB,
        runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        explicitAgents: true,
        reconnectBaseMs: 25,
        reconnectMaxMs: 50,
        emitLogs: false,
        env: stack.env,
      });

      // Brief 250ms disconnect well within 3000ms grace.
      proxyA.setAllowed(false);
      proxyA.dropAll();
      await waitForCondition(() => {
        const row = stack.db.raw
          .prepare(`SELECT status FROM worktree_leases WHERE node_id = 'node-wt-a' ORDER BY lease_epoch DESC LIMIT 1`)
          .get() as { status?: string } | undefined;
        return row?.status === 'waiting_node';
      }, 3_000, 15);
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(nodeAAborted, false, 'short disconnect must not abort Node A');

      // Reconnect and verify continue + completion on Node A only.
      proxyA.setAllowed(true);
      await nodeAContinued.promise;
      assert.equal(nodeAAborted, false);
      releaseNodeA.resolve();

      await waitForCondition(() => {
        const row = stack.db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'worker-wt-disconnect' AND drained_at IS NULL`)
          .get() as { cnt: number };
        return row.cnt === 0;
      }, 5_000, 25);

      assert.equal(nodeARuns, 1);
      assert.equal(nodeBRuns, 0, 'Node B must never run on transient disconnect');
      assert.equal(nodeAAborted, false);
    } finally {
      releaseNodeA.resolve();
      if (daemonA) await daemonA.stop('test_done').catch(() => {});
      if (daemonB) await daemonB.stop('test_done').catch(() => {});
      await proxyA.close().catch(() => {});
      await stack.close();
    }
  });
});
