import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  NodeRegistry,
  SCHEMA_VERSION,
  openKernelDb,
  type KernelServerMetrics,
  type NodeDisconnectResponse,
  type NodeHeartbeatResponse,
  type NodeListResponse,
  type NodeRegisterResponse,
  type WorktreeLeaseAcquireResponse,
  type WorktreeLeaseHeartbeatResponse,
  type WorktreeLeaseListResponse,
  type WorktreeLeaseMarkWaitingNodeResponse,
  type WorktreeLeaseReconcileNodeResponse,
  type WorktreeLeaseReleaseResponse,
} from '../src/index.ts';
import { makeTmpDir } from './helpers.ts';

describe('Schema v4 & NodeRegistry control-plane (Route A Milestone A2-1)', () => {
  it('manages node register, heartbeat, disconnect, and stale reaping with zero multi-account leakage', () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const registry = new NodeRegistry(db, { disableReapTimer: true, staleNodeMs: 30_000 });
    try {
      const t0 = 1_700_000_000_000;

      // Forbidden multi-account / proxy / quota fields MUST be rejected fail-closed with FORBIDDEN_FIELD
      for (const badField of ['hostId', 'proxyPort', 'quota', 'accountSlotId', 'slotId'] as const) {
        const badRuntime = {
          agentType: 'claude',
          maxConcurrency: 4,
          availableConcurrency: 2,
          health: 'healthy',
          [badField]: 'forbidden',
        } as unknown as { agentType: string; maxConcurrency: number; availableConcurrency: number; health: 'healthy' };
        assert.throws(
          () => registry.registerNode({ nodeId: 'node-a', os: 'linux', arch: 'x64', runtimes: [badRuntime] }, t0),
          (err: unknown) => err instanceof Error && (err as Error & { code?: string }).code === 'FORBIDDEN_FIELD',
          `Expected FORBIDDEN_FIELD for ${badField}`,
        );
      }

      const regA = registry.registerNode(
        {
          nodeId: 'node-a',
          os: 'linux',
          arch: 'x64',
          runtimes: [{ agentType: 'claude', maxConcurrency: 4, availableConcurrency: 2, health: 'healthy' }],
        },
        t0,
      );
      assert.equal(regA.ok, true);
      assert.equal(regA.node.status, 'online');
      assert.deepEqual(Object.keys(regA.node.runtimes[0]!).sort(), [
        'agentType',
        'availableConcurrency',
        'health',
        'maxConcurrency',
      ]);

      // Register node-b (higher availableConcurrency for claude) & node-c (draining)
      registry.registerNode(
        {
          nodeId: 'node-b',
          os: 'darwin',
          arch: 'arm64',
          runtimes: [
            { agentType: 'claude', maxConcurrency: 8, availableConcurrency: 6, health: 'healthy' },
            { agentType: 'codex', maxConcurrency: 2, availableConcurrency: 0, health: 'healthy' },
          ],
        },
        t0 + 100,
      );
      registry.registerNode(
        {
          nodeId: 'node-c',
          os: 'linux',
          arch: 'arm64',
          status: 'draining',
          runtimes: [{ agentType: 'claude', maxConcurrency: 16, availableConcurrency: 16, health: 'healthy' }],
        },
        t0 + 200,
      );

      // Heartbeat updates runtime & refreshes timestamp; unknown node returns node_not_found
      assert.deepEqual(registry.heartbeatNode({ nodeId: 'missing-node' }, t0 + 500), {
        ok: false,
        reason: 'node_not_found',
      });
      const hbB = registry.heartbeatNode(
        {
          nodeId: 'node-b',
          runtimes: [{ agentType: 'claude', maxConcurrency: 8, availableConcurrency: 5, health: 'degraded' }],
        },
        t0 + 20_000,
      );
      assert.equal(hbB.ok, true);

      // Acquire an active lease on node-a, then reap stale nodes at t0 + 35_000:
      // node-a (last_heartbeat_at = t0) & node-c (t0 + 200) go offline; node-b (t0 + 20_000) stays online.
      const leaseA = registry.acquireWorktreeLease(
        { leaseId: 'wl-a1', nodeId: 'node-a', actorId: 'actor-1', turnId: 'turn-1', worktreePath: '/wt/a1' },
        t0 + 1000,
      );
      assert.equal(leaseA.ok, true);

      const reaped = registry.reapStaleNodes(t0 + 35_000, 30_000);
      assert.deepEqual(reaped.offlineNodeIds.sort(), ['node-a', 'node-c']);
      assert.deepEqual(reaped.waitingLeaseIds, ['wl-a1']);

      const listed = registry.listNodes({ status: 'offline' });
      assert.equal(listed.nodes.length, 2);
      assert.deepEqual(listed.summary, {
        totalNodes: 3,
        onlineNodes: 1,
        drainingNodes: 0,
        activeWorktreeLeases: 0,
        waitingNodeLeases: 1,
      });

      // Explicit disconnect on node-b marks it offline and transitions its active leases to waiting_node
      const leaseB = registry.acquireWorktreeLease(
        { leaseId: 'wl-b1', nodeId: 'node-b', actorId: 'actor-2', turnId: 'turn-2', worktreePath: '/wt/b1' },
        t0 + 36_000,
      );
      assert.equal(leaseB.ok, true);
      const disc = registry.disconnectNode('node-b', {}, t0 + 37_000);
      assert.equal(disc.ok, true);
      if (disc.ok) {
        assert.equal(disc.node?.status, 'offline');
        assert.deepEqual(disc.waitingLeaseIds, ['wl-b1']);
      }
    } finally {
      registry.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces exclusive worktree leases, epoch bumps, waiting_node, reconcile_node, and expiry reaping', () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const registry = new NodeRegistry(db, { disableReapTimer: true, defaultLeaseTtlMs: 60_000 });
    try {
      const t0 = 1_700_100_000_000;
      registry.registerNode({ nodeId: 'node-1', os: 'linux', arch: 'x64', runtimes: [] }, t0);

      // 1. Initial acquire starts at leaseEpoch = 1
      const acq1 = registry.acquireWorktreeLease(
        {
          leaseId: 'wl-1',
          nodeId: 'node-1',
          actorId: 'actor-1',
          turnId: 'turn-1',
          worktreePath: '/repo/wt-shared',
          branch: 'feat/a2',
          ttlMs: 30_000,
        },
        t0,
      );
      assert.equal(acq1.ok, true);
      if (!acq1.ok) throw new Error('expected ok');
      assert.equal(acq1.reacquired, false);
      assert.equal(acq1.lease.leaseEpoch, 1);
      assert.equal(acq1.lease.status, 'active');
      assert.equal(acq1.lease.expiresAt, t0 + 30_000);

      // 2. Different actor on the SAME node gets worktree_locked conflict
      const conflict = registry.acquireWorktreeLease(
        {
          nodeId: 'node-1',
          actorId: 'actor-2',
          turnId: 'turn-2',
          worktreePath: '/repo/wt-shared',
        },
        t0 + 1000,
      );
      assert.deepEqual(conflict, {
        ok: false,
        reason: 'worktree_locked',
        holderLeaseId: 'wl-1',
        holderNodeId: 'node-1',
      });

      // 3. Same actor re-acquiring same worktree bumps leaseEpoch monotonically (1 -> 2)
      const reacq = registry.acquireWorktreeLease(
        {
          nodeId: 'node-1',
          actorId: 'actor-1',
          turnId: 'turn-1b',
          worktreePath: '/repo/wt-shared',
          ttlMs: 40_000,
        },
        t0 + 2000,
      );
      assert.equal(reacq.ok, true);
      if (!reacq.ok) throw new Error('expected ok');
      assert.equal(reacq.reacquired, true);
      assert.equal(reacq.lease.leaseId, 'wl-1');
      assert.equal(reacq.lease.leaseEpoch, 2);
      assert.equal(reacq.lease.turnId, 'turn-1b');
      assert.equal(reacq.lease.expiresAt, t0 + 42_000);

      // 4. Stale epoch heartbeat/release is rejected; valid epoch succeeds
      assert.deepEqual(
        registry.heartbeatWorktreeLease({ leaseId: 'wl-1', leaseEpoch: 1 }, t0 + 3000),
        { ok: false, reason: 'stale_epoch' },
      );
      const hbOk = registry.heartbeatWorktreeLease({ leaseId: 'wl-1', leaseEpoch: 2, ttlMs: 50_000 }, t0 + 3000);
      assert.equal(hbOk.ok, true);
      if (hbOk.ok) assert.equal(hbOk.lease.expiresAt, t0 + 53_000);

      const staleRel = registry.releaseWorktreeLease({ leaseId: 'wl-1', leaseEpoch: 1 }, t0 + 4000);
      assert.equal(staleRel.ok, false);

      // 5. Mark waiting_node still blocks other actors and extends grace expiresAt
      const waiting = registry.markWorktreeLeasesWaitingNode({ nodeId: 'node-1' }, t0 + 4500);
      assert.deepEqual(waiting.updatedLeaseIds, ['wl-1']);
      assert.equal(waiting.leases[0]!.status, 'waiting_node');
      assert.equal(waiting.leases[0]!.expiresAt, t0 + 4500 + 90_000);

      const conflictWhileWaiting = registry.acquireWorktreeLease(
        { nodeId: 'node-1', actorId: 'actor-2', worktreePath: '/repo/wt-shared' },
        t0 + 5000,
      );
      assert.equal(conflictWhileWaiting.ok, false);

      // 6. Add another active lease on node-1 (turn-missing) and reconcile_node:
      // node-1 reports ['turn-1b', 'turn-ghost'] -> continued: ['turn-1b'], cancel: ['turn-ghost'], missing: ['turn-missing']
      const acqMissing = registry.acquireWorktreeLease(
        {
          leaseId: 'wl-missing',
          nodeId: 'node-1',
          actorId: 'actor-3',
          turnId: 'turn-missing',
          worktreePath: '/repo/wt-other',
          ttlMs: 10_000,
        },
        t0 + 6000,
      );
      assert.equal(acqMissing.ok, true);

      const rec = registry.reconcileNodeWorktreeLeases('node-1', ['turn-1b', 'turn-ghost'], t0 + 7000);
      assert.deepEqual(rec, {
        ok: true,
        continuedTurnIds: ['turn-1b'],
        missingTurnIds: ['turn-missing'],
        cancelTurnIds: ['turn-ghost'],
        directives: [
          { turnId: 'turn-1b', action: 'continue', expectedLeaseEpoch: 2 },
          { turnId: 'turn-ghost', action: 'cancel_stale', reason: 'unknown_turn' },
        ],
      });

      // Reconciled lease wl-1 transitioned back from waiting_node -> active,
      // and missingTurnIds lease wl-missing was IMMEDIATELY released (not leaked for TTL)!
      const listedNode1 = registry.listWorktreeLeases({ nodeId: 'node-1', activeOnly: true });
      assert.equal(listedNode1.leases.length, 1);
      assert.equal(listedNode1.leases[0]!.leaseId, 'wl-1');
      assert.equal(listedNode1.leases[0]!.status, 'active');

      // Another actor on the same node can IMMEDIATELY acquire /repo/wt-other after missingTurnIds release, with epoch bumped monotonically (1 -> 2)
      const acqAfterMissingRelease = registry.acquireWorktreeLease(
        { leaseId: 'wl-other-2', nodeId: 'node-1', actorId: 'actor-4', turnId: 'turn-4', worktreePath: '/repo/wt-other', ttlMs: 5_000 },
        t0 + 7500,
      );
      assert.equal(acqAfterMissingRelease.ok, true);
      if (acqAfterMissingRelease.ok) {
        assert.equal(acqAfterMissingRelease.lease.leaseEpoch, 2);
        assert.equal(acqAfterMissingRelease.lease.actorId, 'actor-4');
      }

      // 7. Reap expired worktree leases (wl-other-2 expired at t0 + 12_500; wl-1 expires at t0 + 94_500)
      const exp1 = registry.reapExpiredWorktreeLeases(t0 + 20_000);
      assert.deepEqual(exp1.expiredLeaseIds, ['wl-other-2']);

      // 8. Release wl-1 and verify heartbeat fails with lease_not_active
      const rel = registry.releaseWorktreeLease({ leaseId: 'wl-1', leaseEpoch: 2 }, t0 + 22_000);
      assert.equal(rel.ok, true);
      if (rel.ok) {
        assert.equal(rel.released, true);
        assert.equal(rel.lease?.status, 'released');
      }
      assert.deepEqual(registry.heartbeatWorktreeLease({ leaseId: 'wl-1' }, t0 + 23_000), {
        ok: false,
        reason: 'lease_not_active',
      });
    } finally {
      registry.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('roundtrips all node.* and worktree_lease.* UDS RPCs, exposes metrics.nodes, rejects removed slot.* ops, and preserves engine.*', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sockPath = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, { socketPath: sockPath });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();

    try {
      // node.register
      const reg = await client.request<NodeRegisterResponse>({
        op: 'node.register',
        nodeId: 'rpc-node-1',
        os: 'linux',
        arch: 'x64',
        runtimes: [{ agentType: 'claude', maxConcurrency: 4, availableConcurrency: 3, health: 'healthy' }],
      });
      assert.equal(reg.ok, true);
      assert.equal(reg.node.nodeId, 'rpc-node-1');

      // node.heartbeat
      const hb = await client.request<NodeHeartbeatResponse>({
        op: 'node.heartbeat',
        nodeId: 'rpc-node-1',
        runtimes: [{ agentType: 'claude', maxConcurrency: 4, availableConcurrency: 2, health: 'healthy' }],
      });
      assert.equal(hb.ok, true);

      // worktree_lease.acquire
      const lease = await client.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'rpc-wl-1',
        nodeId: 'rpc-node-1',
        actorId: 'actor-rpc',
        turnId: 'turn-rpc-1',
        worktreePath: '/wt/rpc-1',
        branch: 'main',
      });
      assert.equal(lease.ok, true);

      // worktree_lease.heartbeat
      const leaseHb = await client.request<WorktreeLeaseHeartbeatResponse>({
        op: 'worktree_lease.heartbeat',
        leaseId: 'rpc-wl-1',
        leaseEpoch: 1,
        ttlMs: 90_000,
      });
      assert.equal(leaseHb.ok, true);

      // metrics exposes nodes summary
      const metrics = await client.request<KernelServerMetrics>({ op: 'metrics' });
      assert.deepEqual(metrics.nodes, {
        totalNodes: 1,
        onlineNodes: 1,
        drainingNodes: 0,
        activeWorktreeLeases: 1,
        waitingNodeLeases: 0,
      });

      // worktree_lease.mark_waiting_node
      const waitRes = await client.request<WorktreeLeaseMarkWaitingNodeResponse>({
        op: 'worktree_lease.mark_waiting_node',
        leaseId: 'rpc-wl-1',
      });
      assert.deepEqual(waitRes.updatedLeaseIds, ['rpc-wl-1']);

      // worktree_lease.reconcile_node (A1 activeLeases with leaseEpoch fencing)
      const recRes = await client.request<WorktreeLeaseReconcileNodeResponse>({
        op: 'worktree_lease.reconcile_node',
        nodeId: 'rpc-node-1',
        activeLeases: [
          { turnId: 'turn-rpc-1', leaseEpoch: 1 },
          { turnId: 'turn-stale-99', leaseEpoch: 1 },
        ],
      });
      assert.deepEqual(recRes, {
        ok: true,
        continuedTurnIds: ['turn-rpc-1'],
        missingTurnIds: [],
        cancelTurnIds: ['turn-stale-99'],
        directives: [
          { turnId: 'turn-rpc-1', action: 'continue', expectedLeaseEpoch: 1, reportedLeaseEpoch: 1 },
          { turnId: 'turn-stale-99', action: 'cancel_stale', reason: 'unknown_turn', reportedLeaseEpoch: 1 },
        ],
      });

      // Unknown node.* and worktree_lease.* RPC ops MUST fail loudly (never silently return ok)
      await assert.rejects(
        () => client.request({ op: 'node.bogus' } as never),
        /Unknown op: node\.bogus/,
      );
      await assert.rejects(
        () => client.request({ op: 'worktree_lease.bogus' } as never),
        /Unknown op: worktree_lease\.bogus/,
      );

      // Forbidden control-plane field over UDS RPC fails closed with FORBIDDEN_FIELD
      await assert.rejects(
        () =>
          client.request({
            op: 'node.register',
            nodeId: 'bad-node',
            os: 'linux',
            arch: 'x64',
            runtimes: [],
            hostId: 'legacy-host',
          } as never),
        /Forbidden control-plane field/,
      );

      // worktree_lease.list
      const listLeases = await client.request<WorktreeLeaseListResponse>({
        op: 'worktree_lease.list',
        nodeId: 'rpc-node-1',
        activeOnly: true,
      });
      assert.equal(listLeases.leases.length, 1);

      // worktree_lease.release
      const relRes = await client.request<WorktreeLeaseReleaseResponse>({
        op: 'worktree_lease.release',
        leaseId: 'rpc-wl-1',
      });
      assert.equal(relRes.ok, true);

      // node.disconnect & node.list
      const disc = await client.request<NodeDisconnectResponse>({
        op: 'node.disconnect',
        nodeId: 'rpc-node-1',
      });
      assert.equal(disc.ok, true);
      if (disc.ok) assert.equal(disc.node?.status, 'offline');
      const nodeList = await client.request<NodeListResponse>({ op: 'node.list' });
      assert.equal(nodeList.nodes.length, 1);
      assert.equal(nodeList.summary.onlineNodes, 0);

      // Removed slot.* RPC must fail as unknown op
      await assert.rejects(
        () => client.request({ op: 'slot.admin.status' } as never),
        /Unknown op: slot\.admin\.status/,
      );

      // Preserved engine_health RPCs still work cleanly
      const haltRes = await client.request<{ engine: string; state: string }>({
        op: 'engine.halt',
        engine: 'claude',
        reason: 'fatal_403',
        errorCode: 'ACCOUNT_FATAL_403',
      });
      assert.equal(haltRes.state, 'halted_fatal');
      const statusRes = await client.request<{ state: string }>({
        op: 'engine.status',
        engine: 'claude',
      });
      assert.equal(statusRes.state, 'halted_fatal');
      const resetRes = await client.request<{ state: string }>({
        op: 'engine.reset',
        engine: 'claude',
        reason: 'verified',
      });
      assert.equal(resetRes.state, 'healthy');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates BAD_REQUEST bounds, handles path normalization, leaseId collisions, offline grace, inline expiry, and A1 reconcile epoch fencing', () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const registry = new NodeRegistry(db, { disableReapTimer: true, defaultLeaseTtlMs: 60_000, staleNodeMs: 30_000 });
    const assertBadRequest = (fn: () => unknown, label: string) => {
      assert.throws(
        fn,
        (err: unknown) => err instanceof Error && (err as Error & { code?: string }).code === 'BAD_REQUEST',
        `Expected BAD_REQUEST for ${label}`,
      );
    };

    try {
      const t0 = 1_700_200_000_000;

      // 1. BAD_REQUEST validation paths
      assertBadRequest(() => registry.registerNode({ nodeId: '   ', os: 'linux', arch: 'x64', runtimes: [] }, t0), 'empty nodeId');
      assertBadRequest(() => registry.registerNode({ nodeId: 'n1', os: 'linux', arch: 'x64', status: 'bogus' as never, runtimes: [] }, t0), 'invalid status');
      assertBadRequest(
        () => registry.registerNode({ nodeId: 'n1', os: 'linux', arch: 'x64', runtimes: [{ agentType: 'claude', maxConcurrency: -1, availableConcurrency: 0, health: 'healthy' }] }, t0),
        'negative maxConcurrency',
      );
      assertBadRequest(
        () => registry.registerNode({ nodeId: 'n1', os: 'linux', arch: 'x64', runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 3, health: 'healthy' }] }, t0),
        'availableConcurrency > maxConcurrency',
      );
      assertBadRequest(
        () => registry.registerNode({ nodeId: 'n1', os: 'linux', arch: 'x64', runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 1, health: 'sick' as never }] }, t0),
        'invalid runtime health',
      );
      assertBadRequest(
        () =>
          registry.registerNode(
            {
              nodeId: 'n1',
              os: 'linux',
              arch: 'x64',
              runtimes: [
                { agentType: 'claude', maxConcurrency: 2, availableConcurrency: 1, health: 'healthy' },
                { agentType: 'claude', maxConcurrency: 4, availableConcurrency: 2, health: 'healthy' },
              ],
            },
            t0,
          ),
        'duplicate agentType',
      );
      assertBadRequest(() => registry.acquireWorktreeLease({ nodeId: 'n1', actorId: 'a1', worktreePath: '   ' }, t0), 'empty worktreePath');
      for (const badTtl of [0, -500, 0.5, 999, 86_400_001, Number.NaN, Number.POSITIVE_INFINITY]) {
        assertBadRequest(
          () => registry.acquireWorktreeLease({ nodeId: 'n1', actorId: 'a1', worktreePath: '/wt/ttl', ttlMs: badTtl }, t0),
          `bad ttlMs=${String(badTtl)}`,
        );
      }
      assertBadRequest(() => registry.markWorktreeLeasesWaitingNode({}), 'mark_waiting_node with no target');
      for (const badEpoch of [0, -1, 1.5, Number.NaN, '1' as unknown as number]) {
        assertBadRequest(() => registry.heartbeatWorktreeLease({ leaseId: 'wl-x', leaseEpoch: badEpoch }, t0), `heartbeat bad epoch=${String(badEpoch)}`);
        assertBadRequest(() => registry.releaseWorktreeLease({ leaseId: 'wl-x', leaseEpoch: badEpoch }, t0), `release bad epoch=${String(badEpoch)}`);
        assertBadRequest(
          () => registry.reconcileNodeWorktreeLeases('n1', { activeLeases: [{ turnId: 't1', leaseEpoch: badEpoch }] }, t0),
          `reconcile bad epoch=${String(badEpoch)}`,
        );
      }

      // 2. worktreePath normalization: /tmp/example-workspace/xwt/a, /tmp/example-workspace/xwt/a/, /tmp/example-workspace/xwt/./a, /tmp/example-workspace/xwt/b/../a/ map to same lock on same node
      for (const nid of ['n1', 'n2', 'n-exp', 'n-rec'] as const) {
        registry.registerNode({ nodeId: nid, os: 'linux', arch: 'x64', runtimes: [] }, t0);
      }
      const norm1 = registry.acquireWorktreeLease(
        { leaseId: 'wl-norm-1', nodeId: 'n1', actorId: 'a1', turnId: 't1', worktreePath: '/tmp/example-workspace/xwt/a/' },
        t0,
      );
      assert.equal(norm1.ok, true);
      if (norm1.ok) assert.equal(norm1.lease.worktreePath, '/tmp/example-workspace/xwt/a');
      for (const alias of ['/tmp/example-workspace/xwt/a', '/tmp/example-workspace/xwt/./a', '/tmp/example-workspace/xwt/b/../a/']) {
        const locked = registry.acquireWorktreeLease(
          { nodeId: 'n1', actorId: 'a2', turnId: 't2', worktreePath: alias },
          t0 + 100,
        );
        assert.deepEqual(locked, { ok: false, reason: 'worktree_locked', holderLeaseId: 'wl-norm-1', holderNodeId: 'n1' });
      }
      // Root "/" stays "/"
      const rootLease = registry.acquireWorktreeLease({ leaseId: 'wl-root', nodeId: 'n1', actorId: 'a-root', worktreePath: '///' }, t0);
      assert.equal(rootLease.ok, true);
      if (rootLease.ok) assert.equal(rootLease.lease.worktreePath, '/');
      registry.releaseWorktreeLease({ leaseId: 'wl-root' }, t0 + 10);

      // 3. Same-actor re-acquire with NEW leaseId + duplicate leaseId collision (typed lease_conflict, no raw SQLite error)
      const reacqNewId = registry.acquireWorktreeLease(
        { leaseId: 'wl-norm-2', nodeId: 'n1', actorId: 'a1', turnId: 't1b', worktreePath: '/tmp/example-workspace/xwt/./a' },
        t0 + 200,
      );
      assert.equal(reacqNewId.ok, true);
      if (reacqNewId.ok) {
        assert.equal(reacqNewId.reacquired, true);
        assert.equal(reacqNewId.lease.leaseId, 'wl-norm-2');
        assert.equal(reacqNewId.lease.leaseEpoch, 2);
      }
      // Colliding with old released leaseId on same-actor re-acquire returns lease_conflict and preserves active wl-norm-2
      const reacqCollide = registry.acquireWorktreeLease(
        { leaseId: 'wl-norm-1', nodeId: 'n1', actorId: 'a1', turnId: 't1c', worktreePath: '/tmp/example-workspace/xwt/a' },
        t0 + 300,
      );
      assert.deepEqual(reacqCollide, { ok: false, reason: 'lease_conflict', leaseId: 'wl-norm-1' });
      // Colliding with existing leaseId on fresh path also returns lease_conflict
      const freshCollide = registry.acquireWorktreeLease(
        { leaseId: 'wl-norm-2', nodeId: 'n2', actorId: 'a2', worktreePath: '/tmp/example-workspace/xwt/other' },
        t0 + 300,
      );
      assert.deepEqual(freshCollide, { ok: false, reason: 'lease_conflict', leaseId: 'wl-norm-2' });

      // 4. disconnectNode(..., { markLeasesWaiting: false }) keeps leases active;
      //    registerNode / heartbeatNode offline transitions mark active leases waiting_node + 90s grace
      registry.registerNode({ nodeId: 'n-grace', os: 'linux', arch: 'x64', runtimes: [] }, t0);
      const nearExpiry = registry.acquireWorktreeLease(
        { leaseId: 'wl-grace-1', nodeId: 'n-grace', actorId: 'a-grace', turnId: 't-grace', worktreePath: '/tmp/example-workspace/xwt/grace', ttlMs: 5_000 },
        t0,
      );
      assert.equal(nearExpiry.ok, true);
      const discKeep = registry.disconnectNode('n-grace', { markLeasesWaiting: false }, t0 + 1000);
      assert.equal(discKeep.ok, true);
      if (discKeep.ok) assert.deepEqual(discKeep.waitingLeaseIds, []);
      assert.equal(registry.listWorktreeLeases({ nodeId: 'n-grace' }).leases[0]!.status, 'active');

      // Reconnect via registerNode (heartbeatNode must not silently resurrect offline nodes),
      // then transition to offline via heartbeatNode at t0 + 4000 (only 1s left on TTL) -> extended to t0 + 4000 + 90_000!
      assert.deepEqual(registry.heartbeatNode({ nodeId: 'n-grace', status: 'online' }, t0 + 1500), {
        ok: false,
        reason: 'node_offline',
      });
      registry.registerNode({ nodeId: 'n-grace', os: 'linux', arch: 'x64', runtimes: [], status: 'online' }, t0 + 2000);
      registry.heartbeatNode({ nodeId: 'n-grace', status: 'offline' }, t0 + 4000);
      const afterHbOffline = registry.listWorktreeLeases({ nodeId: 'n-grace' }).leases[0]!;
      assert.equal(afterHbOffline.status, 'waiting_node');
      assert.equal(afterHbOffline.expiresAt, t0 + 4000 + 90_000);

      // registerNode(..., status: 'offline') also marks active leases waiting_node with 90s grace
      registry.heartbeatWorktreeLease({ leaseId: 'wl-grace-1', ttlMs: 5_000 }, t0 + 5000);
      registry.registerNode({ nodeId: 'n-grace', os: 'linux', arch: 'x64', runtimes: [], status: 'offline' }, t0 + 6000);
      const afterRegOffline = registry.listWorktreeLeases({ nodeId: 'n-grace' }).leases[0]!;
      assert.equal(afterRegOffline.status, 'waiting_node');
      assert.equal(afterRegOffline.expiresAt, t0 + 6000 + 90_000);

      // 5. Inline expiry (expired-but-unreaped lease):
      //    heartbeat returns lease_not_active & marks expired; acquire allows new actor immediately
      const expLease = registry.acquireWorktreeLease(
        { leaseId: 'wl-exp-1', nodeId: 'n-exp', actorId: 'a-exp-1', turnId: 't-exp-1', worktreePath: '/tmp/example-workspace/xwt/exp', ttlMs: 2_000 },
        t0,
      );
      assert.equal(expLease.ok, true);
      assert.deepEqual(
        registry.heartbeatWorktreeLease({ leaseId: 'wl-exp-1', leaseEpoch: 1 }, t0 + 2_000),
        { ok: false, reason: 'lease_not_active' },
      );

      // Acquire over an expired-but-unreaped lease succeeds inline without waiting for reap timer
      const expLease2 = registry.acquireWorktreeLease(
        { leaseId: 'wl-exp-2', nodeId: 'n-exp', actorId: 'a-exp-2', turnId: 't-exp-2', worktreePath: '/tmp/example-workspace/xwt/exp2', ttlMs: 2_000 },
        t0,
      );
      assert.equal(expLease2.ok, true);
      const takeover = registry.acquireWorktreeLease(
        { leaseId: 'wl-exp-2-new', nodeId: 'n-exp', actorId: 'a-other', turnId: 't-other', worktreePath: '/tmp/example-workspace/xwt/exp2', ttlMs: 5_000 },
        t0 + 2_500,
      );
      assert.equal(takeover.ok, true);
      if (takeover.ok) {
        assert.equal(takeover.reacquired, false);
        assert.equal(takeover.lease.leaseEpoch, 2);
      }

      // 6. A1 reconcile_node: epoch fencing + never resurrect expired + missingTurnIds immediate release + turn_id NULL cleanup
      // Seed 4 leases on node 'n-rec':
      // - t-ok (epoch 2, active) -> reported with epoch 2 -> continued
      // - t-stale (epoch 2, active) -> reported with epoch 1 -> NOT renewed, cancel_stale / stale_epoch
      // - t-expired (epoch 1, expires at t0 + 2000) -> reported at t0 + 5000 -> expired inline, NEVER resurrected
      // - t-orphan-null (turn_id = null, active) -> released on reconnect so path is unlocked
      registry.acquireWorktreeLease({ leaseId: 'wl-rec-ok', nodeId: 'n-rec', actorId: 'a-ok', turnId: 't-ok', worktreePath: '/tmp/example-workspace/xwt/rec-ok', ttlMs: 30_000 }, t0);
      registry.acquireWorktreeLease({ leaseId: 'wl-rec-ok', nodeId: 'n-rec', actorId: 'a-ok', turnId: 't-ok', worktreePath: '/tmp/example-workspace/xwt/rec-ok', ttlMs: 30_000 }, t0 + 100);
      registry.acquireWorktreeLease({ leaseId: 'wl-rec-stale', nodeId: 'n-rec', actorId: 'a-st', turnId: 't-stale', worktreePath: '/tmp/example-workspace/xwt/rec-stale', ttlMs: 10_000 }, t0);
      registry.acquireWorktreeLease({ leaseId: 'wl-rec-stale', nodeId: 'n-rec', actorId: 'a-st', turnId: 't-stale', worktreePath: '/tmp/example-workspace/xwt/rec-stale', ttlMs: 10_000 }, t0 + 100);
      registry.acquireWorktreeLease({ leaseId: 'wl-rec-exp', nodeId: 'n-rec', actorId: 'a-ex', turnId: 't-expired', worktreePath: '/tmp/example-workspace/xwt/rec-exp', ttlMs: 2_000 }, t0);
      registry.acquireWorktreeLease({ leaseId: 'wl-rec-null', nodeId: 'n-rec', actorId: 'a-null', turnId: null, worktreePath: '/tmp/example-workspace/xwt/rec-null', ttlMs: 30_000 }, t0);
      registry.acquireWorktreeLease({ leaseId: 'wl-rec-miss', nodeId: 'n-rec', actorId: 'a-miss', turnId: 't-miss', worktreePath: '/tmp/example-workspace/xwt/rec-miss', ttlMs: 30_000 }, t0);

      const recA1 = registry.reconcileNodeWorktreeLeases(
        'n-rec',
        {
          activeLeases: [
            { turnId: 't-ok', leaseEpoch: 2 },
            { turnId: 't-stale', leaseEpoch: 1 },
            { turnId: 't-expired', leaseEpoch: 1 },
          ],
        },
        t0 + 5_000,
      );
      assert.deepEqual(recA1.continuedTurnIds, ['t-ok']);
      assert.deepEqual(recA1.missingTurnIds, ['t-miss']);
      assert.deepEqual(recA1.cancelTurnIds, ['t-stale', 't-expired']);
      assert.deepEqual(recA1.directives, [
        { turnId: 't-ok', action: 'continue', expectedLeaseEpoch: 2, reportedLeaseEpoch: 2 },
        { turnId: 't-stale', action: 'cancel_stale', reason: 'stale_epoch', expectedLeaseEpoch: 2, reportedLeaseEpoch: 1 },
        { turnId: 't-expired', action: 'cancel_stale', reason: 'lease_expired', reportedLeaseEpoch: 1 },
      ]);

      // Verify t-stale was NOT renewed (expiresAt remains t0 + 10_100, NOT t0 + 5_000 + 60_000)
      const staleRow = registry.listWorktreeLeases({ nodeId: 'n-rec' }).leases.find((l) => l.leaseId === 'wl-rec-stale')!;
      assert.equal(staleRow.expiresAt, t0 + 10_100);
      // Verify t-expired is expired (never resurrected)
      const expRow = registry.listWorktreeLeases({ nodeId: 'n-rec' }).leases.find((l) => l.leaseId === 'wl-rec-exp')!;
      assert.equal(expRow.status, 'expired');
      // Verify turn_id IS NULL orphan was released and its worktree is immediately acquirable
      const nullRow = registry.listWorktreeLeases({ nodeId: 'n-rec' }).leases.find((l) => l.leaseId === 'wl-rec-null')!;
      assert.equal(nullRow.status, 'released');
      const acqNullPath = registry.acquireWorktreeLease({ nodeId: 'n-rec', actorId: 'a-new', worktreePath: '/tmp/example-workspace/xwt/rec-null' }, t0 + 5_100);
      assert.equal(acqNullPath.ok, true);
      // Verify t-miss was released immediately and its worktree is immediately acquirable on the same node
      const acqMissPath = registry.acquireWorktreeLease({ nodeId: 'n-rec', actorId: 'a-new2', worktreePath: '/tmp/example-workspace/xwt/rec-miss' }, t0 + 5_100);
      assert.equal(acqMissPath.ok, true);

      // 7. Reap timer safety: starting and closing cleans up cleanly without throwing
      const timerReg = new NodeRegistry(db, { reapIntervalMs: 100 });
      timerReg.start();
      timerReg.close();
    } finally {
      registry.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R73-#1: reconcile_node continues active non-worktree (dir/none) turns in turn_attempts without resurrecting released/expired worktree leases', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const registry = new NodeRegistry(db);
    const t0 = 5_000_000;
    try {
      registry.registerNode({ nodeId: 'n-dir', os: 'darwin', arch: 'arm64', runtimes: [] }, t0);

      // Seed active and terminal non-worktree turn_attempts rows (no worktree_leases rows)
      const insertAttempt = db.raw.prepare(
        `INSERT INTO turn_attempts (
           attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
           status, owner_conn_id, had_progress, steps_completed,
           started_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, 3, ?, 'conn:1', 0, 0, ?, ?)`,
      );
      insertAttempt.run('att-dir-run', 'w-dir-run', 'turn-dir-running', 11, 'running', t0, t0);
      insertAttempt.run('att-none-done', 'w-none-done', 'turn-none-completed', 12, 'completed', t0, t0);
      insertAttempt.run('att-none-int', 'w-none-int', 'turn-none-interrupted', 13, 'interrupted', t0, t0);
      insertAttempt.run('att-none-fail', 'w-none-fail', 'turn-none-failed', 14, 'failed', t0, t0);

      // Also seed a released worktree lease whose turn_attempts row is still 'running' —
      // MUST NOT fall through to turn_attempts and resurrect the released worktree lease.
      const wtAcq = registry.acquireWorktreeLease(
        { leaseId: 'wl-rel', nodeId: 'n-dir', actorId: 'w-wt-rel', turnId: 'turn-wt-released', worktreePath: '/tmp/example-workspace/xwt/rel', ttlMs: 30_000 },
        t0,
      );
      assert.equal(wtAcq.ok, true);
      registry.releaseWorktreeLease({ leaseId: 'wl-rel' }, t0 + 100);
      insertAttempt.run('att-wt-rel', 'w-wt-rel', 'turn-wt-released', 15, 'running', t0, t0);

      const rec = registry.reconcileNodeWorktreeLeases(
        'n-dir',
        {
          activeLeases: [
            { turnId: 'turn-dir-running', leaseEpoch: 1 },
            { turnId: 'turn-none-completed', leaseEpoch: 1 },
            { turnId: 'turn-none-interrupted', leaseEpoch: 1 },
            { turnId: 'turn-none-failed', leaseEpoch: 1 },
            { turnId: 'turn-wt-released', leaseEpoch: 1 },
            { turnId: 'turn-truly-unknown', leaseEpoch: 1 },
          ],
        },
        t0 + 1_000,
      );

      assert.deepEqual(rec.continuedTurnIds, ['turn-dir-running']);
      assert.deepEqual(rec.cancelTurnIds, [
        'turn-none-completed',
        'turn-none-interrupted',
        'turn-none-failed',
        'turn-wt-released',
        'turn-truly-unknown',
      ]);
      assert.deepEqual(rec.directives, [
        { turnId: 'turn-dir-running', action: 'continue', reportedLeaseEpoch: 1 },
        { turnId: 'turn-none-completed', action: 'cancel_stale', reason: 'already_completed', reportedLeaseEpoch: 1 },
        { turnId: 'turn-none-interrupted', action: 'cancel_stale', reason: 'already_cancelled', reportedLeaseEpoch: 1 },
        { turnId: 'turn-none-failed', action: 'cancel_stale', reason: 'already_terminal', reportedLeaseEpoch: 1 },
        { turnId: 'turn-wt-released', action: 'cancel_stale', reason: 'unknown_turn', reportedLeaseEpoch: 1 },
        { turnId: 'turn-truly-unknown', action: 'cancel_stale', reason: 'unknown_turn', reportedLeaseEpoch: 1 },
      ]);
    } finally {
      registry.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconcile_node enforces remote_node_id on turn_attempts fallback and emits worktree_lease expired sync actions on reap and inline expiry', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const registry = new NodeRegistry(db, { disableReapTimer: true });
    const t0 = 6_000_000;
    try {
      registry.registerNode({ nodeId: 'mac-a', os: 'darwin', arch: 'arm64', transportMode: 'remote-cas', runtimes: [] }, t0);
      registry.registerNode({ nodeId: 'mac-b', os: 'darwin', arch: 'arm64', transportMode: 'remote-cas', runtimes: [] }, t0);
      registry.registerNode({ nodeId: 'linux-local', os: 'linux', arch: 'x64', transportMode: 'local-fs', runtimes: [] }, t0);

      const insertAttempt = db.raw.prepare(
        `INSERT INTO turn_attempts (
           attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
           status, owner_conn_id, had_progress, steps_completed, remote_node_id,
           started_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, 3, ?, 'conn:1', 0, 0, ?, ?, ?)`,
      );
      // Running remote turn owned by mac-a only
      insertAttempt.run('att-mac-a-only', 'actor-a1', 'turn-cross-node', 20, 'running', 'mac-a', t0, t0);
      // Reused turn_id across nodes: mac-b's earlier attempt was interrupted, mac-a's newer attempt is running
      insertAttempt.run('att-reused-b', 'actor-b', 'turn-reused', 10, 'interrupted', 'mac-b', t0, t0);
      insertAttempt.run('att-reused-a', 'actor-a2', 'turn-reused', 21, 'running', 'mac-a', t0, t0);
      // Host-local turn (remote_node_id IS NULL)
      insertAttempt.run('att-local', 'actor-local', 'turn-local-only', 22, 'running', null, t0, t0);

      const recA = registry.reconcileNodeWorktreeLeases(
        'mac-a',
        {
          activeLeases: [
            { turnId: 'turn-cross-node', leaseEpoch: 1 },
            { turnId: 'turn-reused', leaseEpoch: 1 },
            { turnId: 'turn-local-only', leaseEpoch: 1 },
          ],
        },
        t0 + 1_000,
      );
      assert.deepEqual(recA.continuedTurnIds, ['turn-cross-node', 'turn-reused']);
      assert.deepEqual(recA.cancelTurnIds, ['turn-local-only']);
      assert.deepEqual(recA.directives, [
        { turnId: 'turn-cross-node', action: 'continue', reportedLeaseEpoch: 1 },
        { turnId: 'turn-reused', action: 'continue', reportedLeaseEpoch: 1 },
        { turnId: 'turn-local-only', action: 'cancel_stale', reason: 'unknown_turn', reportedLeaseEpoch: 1 },
      ]);

      const recB = registry.reconcileNodeWorktreeLeases(
        'mac-b',
        {
          activeLeases: [
            { turnId: 'turn-cross-node', leaseEpoch: 1 },
            { turnId: 'turn-reused', leaseEpoch: 1 },
            { turnId: 'turn-local-only', leaseEpoch: 1 },
          ],
        },
        t0 + 1_000,
      );
      assert.deepEqual(recB.continuedTurnIds, []);
      assert.deepEqual(recB.cancelTurnIds, ['turn-cross-node', 'turn-reused', 'turn-local-only']);
      assert.deepEqual(recB.directives, [
        { turnId: 'turn-cross-node', action: 'cancel_stale', reason: 'unknown_turn', reportedLeaseEpoch: 1 },
        { turnId: 'turn-reused', action: 'cancel_stale', reason: 'already_cancelled', reportedLeaseEpoch: 1 },
        { turnId: 'turn-local-only', action: 'cancel_stale', reason: 'unknown_turn', reportedLeaseEpoch: 1 },
      ]);

      const recLocal = registry.reconcileNodeWorktreeLeases(
        'linux-local',
        {
          activeLeases: [
            { turnId: 'turn-cross-node', leaseEpoch: 1 },
            { turnId: 'turn-local-only', leaseEpoch: 1 },
          ],
        },
        t0 + 1_000,
      );
      assert.deepEqual(recLocal.continuedTurnIds, ['turn-local-only']);
      assert.deepEqual(recLocal.cancelTurnIds, ['turn-cross-node']);
      assert.deepEqual(recLocal.directives, [
        { turnId: 'turn-cross-node', action: 'cancel_stale', reason: 'unknown_turn', reportedLeaseEpoch: 1 },
        { turnId: 'turn-local-only', action: 'continue', reportedLeaseEpoch: 1 },
      ]);

      // Verify reapExpiredWorktreeLeases and inline acquire expiry both emit enriched worktree_lease expired sync actions.
      const acqReap = registry.acquireWorktreeLease(
        { leaseId: 'wl-reap-sync', nodeId: 'mac-a', actorId: 'actor-a', turnId: 'turn-wt-reap', worktreePath: '/tmp/example-workspace/xwt/reap-sync', ttlMs: 10_000 },
        t0,
      );
      assert.equal(acqReap.ok, true);
      const acqInline = registry.acquireWorktreeLease(
        { leaseId: 'wl-inline-sync', nodeId: 'mac-a', actorId: 'actor-a', turnId: 'turn-wt-inline', worktreePath: '/tmp/example-workspace/xwt/inline-sync', ttlMs: 10_000 },
        t0,
      );
      assert.equal(acqInline.ok, true);

      // Inline expiry when mac-b acquires the same path after ttl elapses
      const acqTakeover = registry.acquireWorktreeLease(
        { leaseId: 'wl-takeover', nodeId: 'mac-b', actorId: 'actor-b', turnId: 'turn-wt-takeover', worktreePath: '/tmp/example-workspace/xwt/inline-sync', ttlMs: 30_000 },
        t0 + 15_000,
      );
      assert.equal(acqTakeover.ok, true);

      // Background reap expires wl-reap-sync
      const reaped = registry.reapExpiredWorktreeLeases(t0 + 15_000);
      assert.deepEqual(reaped.expiredLeaseIds, ['wl-reap-sync']);

      const expiredSyncRows = db.raw
        .prepare(`SELECT entity_id, payload FROM sync_actions WHERE entity_type = 'worktree_lease' ORDER BY seq ASC`)
        .all() as Array<{ entity_id: string; payload: string }>;
      const expiredByLease = new Map(
        expiredSyncRows
          .map((r) => [r.entity_id, JSON.parse(r.payload) as Record<string, unknown>] as const)
          .filter(([, p]) => p.status === 'expired'),
      );
      assert.equal(expiredByLease.get('wl-inline-sync')?.actorId, 'actor-a');
      assert.equal(expiredByLease.get('wl-inline-sync')?.turnId, 'turn-wt-inline');
      assert.equal(expiredByLease.get('wl-inline-sync')?.leaseEpoch, 1);
      assert.equal(expiredByLease.get('wl-reap-sync')?.actorId, 'actor-a');
      assert.equal(expiredByLease.get('wl-reap-sync')?.turnId, 'turn-wt-reap');
      assert.equal(expiredByLease.get('wl-reap-sync')?.leaseEpoch, 1);
    } finally {
      registry.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconcile_node continues remote-cas completing checkpoints interrupted by kernel_restart_mid_turn while preserving already_cancelled and anti-replay boundaries', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const registry = new NodeRegistry(db, { disableReapTimer: true });
    const t0 = 7_000_000;
    try {
      registry.registerNode({ nodeId: 'mac-remote', os: 'darwin', arch: 'arm64', transportMode: 'remote-cas', runtimes: [] }, t0);
      registry.registerNode({ nodeId: 'mac-other', os: 'darwin', arch: 'arm64', transportMode: 'remote-cas', runtimes: [] }, t0);
      registry.registerNode({ nodeId: 'linux-local', os: 'linux', arch: 'x64', transportMode: 'local-fs', runtimes: [] }, t0);

      const insertActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, model, updated_at) VALUES (?, 'worker', ?, ?, 'default', ?)`,
      );
      const insertInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, 'root', 'remote_turn', '{"text":"go"}', 'now', ?, ?, ?)`,
      );
      const insertAttempt = db.raw.prepare(
        `INSERT INTO turn_attempts (
           attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
           status, owner_conn_id, had_progress, steps_completed,
           failure_reason, recovery_source, remote_node_id, started_at, settled_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, 3, ?, 'conn:1', 0, 0, ?, ?, ?, ?, ?, ?)`,
      );
      const insertClaim = db.raw.prepare(
        `INSERT INTO turn_attempt_inbox (actor_id, inbox_seq, attempt_id, attempt_num, status, failure_reason, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?)`,
      );

      const seed = (opts: {
        actorId: string;
        actorStatus?: string;
        turnId: string;
        attemptId: string;
        leaseEpoch: number;
        attemptStatus?: string;
        failureReason: string | null;
        recoverySource: string | null;
        remoteNodeId: string | null;
        drainedAt?: number | null;
      }): number => {
        insertActor.run(opts.actorId, opts.actorId, opts.actorStatus ?? 'idle', t0);
        const seq = Number(insertInbox.run(opts.actorId, t0, opts.drainedAt ?? null, t0).lastInsertRowid);
        const st = opts.attemptStatus ?? 'interrupted';
        insertAttempt.run(
          opts.attemptId, opts.actorId, opts.turnId, opts.leaseEpoch, st,
          opts.failureReason, opts.recoverySource, opts.remoteNodeId, t0, t0, t0,
        );
        insertClaim.run(opts.actorId, seq, opts.attemptId, st, opts.failureReason, t0);
        return seq;
      };

      // 1. Valid kernel_restart_mid_turn recovery window for remote-cas node
      const okSeq = seed({
        actorId: 'a-restart-ok', turnId: 't-restart-ok', attemptId: 'att-ok', leaseEpoch: 1,
        failureReason: 'kernel_restart_mid_turn', recoverySource: 'kernel_restart', remoteNodeId: 'mac-remote',
      });
      // 2. Same kernel_restart_mid_turn state, but reported as still running (or legacy omitted state)
      seed({
        actorId: 'a-still-running', turnId: 't-still-running', attemptId: 'att-run', leaseEpoch: 1,
        failureReason: 'kernel_restart_mid_turn', recoverySource: 'kernel_restart', remoteNodeId: 'mac-remote',
      });
      seed({
        actorId: 'a-no-state', turnId: 't-no-state', attemptId: 'att-nostate', leaseEpoch: 1,
        failureReason: 'kernel_restart_mid_turn', recoverySource: 'kernel_restart', remoteNodeId: 'mac-remote',
      });
      // 3. Genuine user/system cancellation (NOT kernel_restart_mid_turn)
      seed({
        actorId: 'a-real-cancel', turnId: 't-real-cancel', attemptId: 'att-cancel', leaseEpoch: 1,
        failureReason: 'owner_stop', recoverySource: null, remoteNodeId: 'mac-remote',
      });
      // 4. Superseded by a newer attempt on the same actor
      seed({
        actorId: 'a-superseded', turnId: 't-old', attemptId: 'att-old', leaseEpoch: 1,
        failureReason: 'kernel_restart_mid_turn', recoverySource: 'kernel_restart', remoteNodeId: 'mac-remote',
      });
      insertAttempt.run(
        'att-newer', 'a-superseded', 't-newer', 2, 'running',
        null, null, 'mac-remote', t0 + 100, null, t0 + 100,
      );
      // 5. Actor held/stopped after restart
      seed({
        actorId: 'a-held', actorStatus: 'held', turnId: 't-held', attemptId: 'att-held', leaseEpoch: 1,
        failureReason: 'kernel_restart_mid_turn', recoverySource: 'kernel_restart', remoteNodeId: 'mac-remote',
      });
      // 6. Inbox already drained after restart
      seed({
        actorId: 'a-drained', turnId: 't-drained', attemptId: 'att-drained', leaseEpoch: 1,
        failureReason: 'kernel_restart_mid_turn', recoverySource: 'kernel_restart', remoteNodeId: 'mac-remote',
        drainedAt: t0 + 50,
      });
      // 7. Local-fs node (never eligible for remote-cas checkpoint recovery)
      seed({
        actorId: 'a-local', turnId: 't-local-restart', attemptId: 'att-local', leaseEpoch: 1,
        failureReason: 'kernel_restart_mid_turn', recoverySource: 'kernel_restart', remoteNodeId: 'linux-local',
      });

      const recRemote = registry.reconcileNodeWorktreeLeases(
        'mac-remote',
        {
          activeLeases: [
            { turnId: 't-restart-ok', leaseEpoch: 1, state: 'completing' },
            { turnId: 't-still-running', leaseEpoch: 1, state: 'running' },
            { turnId: 't-no-state', leaseEpoch: 1 },
            { turnId: 't-real-cancel', leaseEpoch: 1, state: 'completing' },
            { turnId: 't-old', leaseEpoch: 1, state: 'completing' },
            { turnId: 't-held', leaseEpoch: 1, state: 'completing' },
            { turnId: 't-drained', leaseEpoch: 1, state: 'completing' },
          ],
        },
        t0 + 1_000,
      );
      assert.deepEqual(recRemote.continuedTurnIds, ['t-restart-ok']);
      assert.deepEqual(recRemote.directives, [
        { turnId: 't-restart-ok', action: 'continue', reportedLeaseEpoch: 1 },
        { turnId: 't-still-running', action: 'cancel_stale', reason: 'already_cancelled', reportedLeaseEpoch: 1 },
        { turnId: 't-no-state', action: 'cancel_stale', reason: 'already_cancelled', reportedLeaseEpoch: 1 },
        { turnId: 't-real-cancel', action: 'cancel_stale', reason: 'already_cancelled', reportedLeaseEpoch: 1 },
        { turnId: 't-old', action: 'cancel_stale', reason: 'already_cancelled', reportedLeaseEpoch: 1 },
        { turnId: 't-held', action: 'cancel_stale', reason: 'already_cancelled', reportedLeaseEpoch: 1 },
        { turnId: 't-drained', action: 'cancel_stale', reason: 'already_cancelled', reportedLeaseEpoch: 1 },
      ]);

      // Cross-node impersonation must be rejected as unknown_turn
      const recOther = registry.reconcileNodeWorktreeLeases(
        'mac-other',
        { activeLeases: [{ turnId: 't-restart-ok', leaseEpoch: 1, state: 'completing' }] },
        t0 + 1_000,
      );
      assert.deepEqual(recOther.directives, [
        { turnId: 't-restart-ok', action: 'cancel_stale', reason: 'unknown_turn', reportedLeaseEpoch: 1 },
      ]);

      // Local-fs node must NOT bypass already_cancelled
      const recLocal = registry.reconcileNodeWorktreeLeases(
        'linux-local',
        { activeLeases: [{ turnId: 't-local-restart', leaseEpoch: 1, state: 'completing' }] },
        t0 + 1_000,
      );
      assert.deepEqual(recLocal.directives, [
        { turnId: 't-local-restart', action: 'cancel_stale', reason: 'already_cancelled', reportedLeaseEpoch: 1 },
      ]);

      // Anti-replay: once recovered & completed on epoch 2, replaying t-restart-ok returns already_completed
      insertAttempt.run(
        'att-ok-2', 'a-restart-ok', 't-restart-ok', 2, 'completed',
        null, null, 'mac-remote', t0 + 1_100, t0 + 1_200, t0 + 1_200,
      );
      db.raw.prepare('UPDATE inbox SET drained_at = ? WHERE seq = ?').run(t0 + 1_200, okSeq);
      const recReplay = registry.reconcileNodeWorktreeLeases(
        'mac-remote',
        { activeLeases: [{ turnId: 't-restart-ok', leaseEpoch: 1, state: 'completing' }] },
        t0 + 2_000,
      );
      assert.deepEqual(recReplay.directives, [
        { turnId: 't-restart-ok', action: 'cancel_stale', reason: 'already_completed', reportedLeaseEpoch: 1 },
      ]);

      // Invalid state rejected with BAD_REQUEST
      assert.throws(
        () => registry.reconcileNodeWorktreeLeases(
          'mac-remote',
          { activeLeases: [{ turnId: 't-restart-ok', leaseEpoch: 1, state: 'bogus' as 'completing' }] },
          t0 + 2_000,
        ),
        (err: unknown) => (err as { code?: string })?.code === 'BAD_REQUEST',
      );
    } finally {
      registry.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
