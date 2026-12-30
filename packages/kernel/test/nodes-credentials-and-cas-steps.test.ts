// Domain contract suite: node registry GroupCommit routing & idle reap safety, background error
// counters, multi-engine health alias normalization, node pairing & credential UDS RPC lifecycle,
// and boundary.commit CAS step externalization with transparent read-side hydration.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  AgentRoundsReadOnlyQueries,
  FeedReadOnlyQueries,
  ReadOnlyStoreContext,
  readTraceBlob,
  resolveMetaSteps,
} from '../../store/src/index.ts';
import {
  DEFAULT_PAIRING_TTL_MS,
  MAX_PAIRING_TTL_MS,
  NodeCredentialStore,
  SCHEMA_VERSION,
  hashPairingCodeSha256,
  normalizeWorktreePath,
  openKernelDb,
  runCasGcAsync,
  type KernelServerMetrics,
  type NodeCredentialGetResponse,
  type NodeCredentialListResponse,
  type NodeCredentialRevokeResponse,
  type NodeCredentialTouchResponse,
  type NodeDeleteResponse,
  type NodeDisconnectResponse,
  type NodeHeartbeatResponse,
  type NodeListResponse,
  type NodePairCreateResponse,
  type NodePairExchangeResponse,
  type NodeRegisterResponse,
  type SyncEntityType,
} from '../src/index.ts';
import {
  actorEngineCandidates,
  classifyFaultDomain,
  normalizeEngineId,
} from '../src/scheduler/engine-health.ts';
import { MAX_CAPABILITY_MANIFEST_BYTES, NodeRegistry } from '../src/scheduler/node-registry.ts';
import { TimerScheduler } from '../src/scheduler/timers.ts';
import { TurnScheduler } from '../src/scheduler/turn-scheduler.ts';
import { SpendLedgerMap } from '../src/store/group-commit.ts';
import {
  generateEd25519PubPem,
  makeTmpDir,
  openTempKernelDb,
  sleep,
  startTestKernel,
} from './helpers.ts';

function generateRsaPubPem(): string {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).publicKey;
}

describe('node registry GroupCommit routing, idle reap safety, and background error counters', () => {
  it('routes mutating node.* & worktree_lease.* writes through GroupCommitQueue and pauses idle reap timer when empty', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-node-gc-',
      serverOptions: { nodeReapIntervalMs: 500 },
    });
    try {
      assert.equal(h.server.nodeRegistry.isReapTimerActive(), false, 'reap timer must be paused when nodes and leases are empty');

      const ops0 = (await h.client.request<KernelServerMetrics>({ op: 'metrics' })).groupCommit.totalOps;

      // Read-only node ops must bypass GroupCommitQueue
      await h.client.request({ op: 'node.list' });
      await h.client.request({ op: 'worktree_lease.list' });
      assert.equal(
        (await h.client.request<KernelServerMetrics>({ op: 'metrics' })).groupCommit.totalOps,
        ops0,
        'read-only node ops must bypass GroupCommitQueue',
      );
      assert.equal(h.server.nodeRegistry.isReapTimerActive(), false, 'reap timer remains paused after reads');

      // Mutating node.register goes through GroupCommitQueue and starts reap timer
      await h.client.request({
        op: 'node.register',
        nodeId: 'node-1',
        os: 'linux',
        arch: 'x64',
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      });
      assert.equal(
        (await h.client.request<KernelServerMetrics>({ op: 'metrics' })).groupCommit.totalOps,
        ops0 + 1,
        'node.register must route through GroupCommitQueue',
      );
      assert.equal(h.server.nodeRegistry.isReapTimerActive(), true, 'reap timer must start on first node.register');

      // Mutating node.heartbeat + worktree_lease.* go through GroupCommitQueue
      await h.client.request({ op: 'node.heartbeat', nodeId: 'node-1' });
      const acq = await h.client.request<{ ok: true; lease: { leaseId: string; leaseEpoch: number } }>({
        op: 'worktree_lease.acquire',
        nodeId: 'node-1',
        actorId: 'actor-1',
        turnId: 'turn-1',
        worktreePath: '/tmp/wt-i3518',
      });
      assert.equal(acq.ok, true);
      await h.client.request({ op: 'worktree_lease.heartbeat', leaseId: acq.lease.leaseId, leaseEpoch: acq.lease.leaseEpoch });
      await h.client.request({ op: 'worktree_lease.mark_waiting_node', leaseId: acq.lease.leaseId });
      await h.client.request({
        op: 'worktree_lease.reconcile_node',
        nodeId: 'node-1',
        activeLeases: [{ turnId: 'turn-1', leaseEpoch: acq.lease.leaseEpoch }],
      });
      await h.client.request({ op: 'worktree_lease.release', leaseId: acq.lease.leaseId, leaseEpoch: acq.lease.leaseEpoch });
      await h.client.request({ op: 'node.disconnect', nodeId: 'node-1' });

      assert.equal(
        (await h.client.request<KernelServerMetrics>({ op: 'metrics' })).groupCommit.totalOps,
        ops0 + 8,
        'all 8 mutating node/lease operations must increment GroupCommitQueue totalOps',
      );
      assert.equal(h.server.nodeRegistry.isReapTimerActive(), false, 'reap timer must pause once no live nodes or leases remain');

      // Acquiring a worktree lease on implicit local host restarts the reap timer
      const acq2 = await h.client.request<{ ok: true; lease: { leaseId: string } }>({
        op: 'worktree_lease.acquire',
        nodeId: 'local',
        actorId: 'actor-2',
        turnId: 'turn-2',
        worktreePath: '/tmp/wt-i3518-2',
      });
      assert.equal(acq2.ok, true);
      assert.equal(h.server.nodeRegistry.isReapTimerActive(), true, 'reap timer must restart on worktree_lease.acquire');
    } finally {
      await h.cleanup();
    }
  });

  it('NodeRegistry catches hasReapTargets() errors across syncReapTimer, interval tick, and .finally() without UnhandledPromiseRejection, and syncs timer on inline lease expiry', async () => {
    const tmp = openTempKernelDb('leaf-reap-safety-');
    const reapErrors: Array<{ source: string; message: string }> = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);

    const registry = new NodeRegistry(tmp.db, {
      reapIntervalMs: 100,
      enqueueWrite: async (fn) => fn(),
      onReapError: (source, err) =>
        reapErrors.push({ source, message: err instanceof Error ? err.message : String(err) }),
    });

    try {
      registry.start();
      const t0 = 1_000_000;
      const acq1 = registry.acquireWorktreeLease(
        { nodeId: 'local', actorId: 'a1', turnId: 't1', worktreePath: '/tmp/wt-exp-1', ttlMs: 1000 },
        t0,
      );
      assert.equal(acq1.ok, true);
      assert.equal(registry.isReapTimerActive(), true);
      assert.equal(registry.heartbeatWorktreeLease({ leaseId: acq1.lease.leaseId }, t0 + 2000).ok, false);
      assert.equal(registry.isReapTimerActive(), false, 'inline expiry in heartbeatWorktreeLease must pause reap timer');

      const acq2 = registry.acquireWorktreeLease(
        { nodeId: 'local', actorId: 'a2', turnId: 't2', worktreePath: '/tmp/wt-exp-2', ttlMs: 1000 },
        t0,
      );
      assert.equal(acq2.ok, true);
      assert.equal(registry.isReapTimerActive(), true);
      registry.markWorktreeLeasesWaitingNode({ leaseId: acq2.lease.leaseId }, t0 + 2000);
      assert.equal(registry.isReapTimerActive(), false, 'inline expiry in markWorktreeLeasesWaitingNode must pause reap timer');

      const acq3 = registry.acquireWorktreeLease(
        { nodeId: 'local', actorId: 'a3', turnId: 't3', worktreePath: '/tmp/wt-throw', ttlMs: 60_000 },
        Date.now(),
      );
      assert.equal(acq3.ok, true);
      assert.equal(registry.isReapTimerActive(), true);

      const origHasReap = registry.hasReapTargets.bind(registry);
      let calls = 0;
      registry.hasReapTargets = () => {
        calls += 1;
        if (calls === 1 || calls >= 3) throw new Error(`SQLITE_BUSY simulated #${calls}`);
        return true;
      };

      assert.doesNotThrow(() => registry.syncReapTimer());
      await sleep(260);
      registry.hasReapTargets = origHasReap;

      assert.equal(unhandled.length, 0, 'must never emit UnhandledPromiseRejection');
      assert.ok(
        reapErrors.length >= 2 && reapErrors.every((e) => e.source === 'node_reap' && e.message.includes('SQLITE_BUSY')),
        `expected >=2 node_reap SQLITE_BUSY errors, got ${JSON.stringify(reapErrors)}`,
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
      registry.close();
      tmp.cleanup();
    }
  });

  it('logs structured JSON errors and increments backgroundErrorCounts in KernelServer and TimerScheduler', async () => {
    const timerLogs: string[] = [];
    const serverLogs: string[] = [];
    const reportedSources: string[] = [];

    const h = await startTestKernel({
      prefix: 'leaf-bg-errors-',
      serverOptions: { errorLogStream: { write: (c) => serverLogs.push(c) } },
    });
    try {
      // 1. TimerScheduler: failing enqueueWrite on overdue until-wait logs structured JSON & increments counter
      const ledger = new SpendLedgerMap();
      const scheduler = new TurnScheduler(h.db, ledger);
      const timers = new TimerScheduler(
        h.db,
        scheduler,
        {
          enqueueWrite: async () => {
            throw new Error('simulated_timer_enqueue_failure');
          },
          postInboxInTx: () => ({ inboxSeq: 1, syncSeq: 1 }),
          upsertCommandActorInTx: () => {},
          updateActorStatusInTx: () => {},
        },
        {
          idleSweepIntervalMs: 0,
          errorLogStream: { write: (c) => timerLogs.push(c) },
          onBackgroundError: (source) => reportedSources.push(source),
        },
      );

      h.db.raw
        .prepare(
          `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at)
           VALUES (?, ?, 'until', NULL, ?, '', 'waiting', ?, NULL)`,
        )
        .run('wait-overdue-1', 'root', Date.now() - 1000, Date.now() - 2000);

      timers.start();
      await sleep(30);

      const tm = timers.getMetrics();
      assert.equal(tm.totalBackgroundErrors, 1);
      assert.equal(tm.backgroundErrorCounts.hydrate_until_wait, 1);
      assert.deepEqual(reportedSources, ['timer.hydrate_until_wait']);
      assert.equal(timerLogs.length, 1);
      const parsedTimerLog = JSON.parse(timerLogs[0]!) as Record<string, unknown>;
      assert.equal(parsedTimerLog.event, 'kernel.timer.error');
      assert.equal(parsedTimerLog.source, 'hydrate_until_wait');
      assert.equal(parsedTimerLog.waitId, 'wait-overdue-1');
      timers.close();
      scheduler.close();

      // 2. KernelServer: backgroundErrorCounts exposed in both `metrics` and `scheduler.metrics`
      const origEnqueue = h.server.queue.enqueue.bind(h.server.queue);
      h.server.queue.enqueue = () => Promise.reject(new Error('simulated_circuit_recovery_err'));
      (h.server.scheduler as unknown as { onProviderCircuitRecovered?: (ev: unknown) => void }).onProviderCircuitRecovered?.({
        rootActorId: 'root',
        affectedActors: ['a1'],
        recoveredAt: Date.now(),
        reason: 'manual_reset',
      });
      await sleep(20);
      h.server.queue.enqueue = origEnqueue;

      const metrics = await h.client.request<KernelServerMetrics>({ op: 'metrics' });
      assert.equal(metrics.backgroundErrorCounts.provider_circuit_recovered, 1);
      const schedMetrics = await h.client.request<Record<string, unknown>>({ op: 'scheduler.metrics' });
      assert.deepEqual(schedMetrics.backgroundErrorCounts, { provider_circuit_recovered: 1 });
      assert.ok(serverLogs.some((l) => l.includes('provider_circuit_recovered') && l.includes('simulated_circuit_recovery_err')));
    } finally {
      await h.cleanup();
    }
  });
});

describe('engine-health multi-engine alias normalization', () => {
  it('merges codex and claude CLI aliases without colliding with OpenAI/Anthropic API models', () => {
    for (const spec of ['codex/gpt-6.3-astra', 'codex-cli/gpt-6.3-astra', 'delegate:codex', 'delegate:codex/gpt-6.3-astra', 'pool:codex']) {
      const cands = actorEngineCandidates(spec, null);
      assert.ok(cands.includes('pool:codex'), `${spec} should include pool:codex`);
      assert.ok(cands.includes('delegate:codex'), `${spec} should include delegate:codex`);
      assert.ok(cands.includes('codex-cli'), `${spec} should include codex-cli`);
      assert.equal(cands.includes('pool:agy'), false);
    }

    for (const spec of ['claude/claude-opus-4-6', 'claude-cli/claude-opus-4-6', 'claude-code/claude-opus-4-6', 'delegate:claude', 'pool:claude']) {
      const cands = actorEngineCandidates(spec, null);
      assert.ok(cands.includes('pool:claude'), `${spec} should include pool:claude`);
      assert.ok(cands.includes('delegate:claude'), `${spec} should include delegate:claude`);
      assert.ok(cands.includes('claude-cli'), `${spec} should include claude-cli`);
      assert.equal(cands.includes('pool:agy'), false);
    }

    const openaiApi = actorEngineCandidates('openai/gpt-6.3-astra', null);
    assert.equal(openaiApi.includes('pool:codex'), false);
    assert.equal(openaiApi.includes('delegate:codex'), false);

    const anthropicApi = actorEngineCandidates('anthropic/claude-opus-4-6', null);
    assert.equal(anthropicApi.includes('pool:claude'), false);
    assert.equal(anthropicApi.includes('delegate:claude'), false);

    const bareClaudeApi = actorEngineCandidates('claude-opus-4-6', null);
    assert.equal(bareClaudeApi.includes('pool:claude'), false);

    assert.equal(normalizeEngineId('pool:codex/gpt-6.3-astra'), 'pool:codex');
    assert.equal(classifyFaultDomain('codex_cli_rate_limited_429'), 'account_auth');
    assert.equal(classifyFaultDomain('claude_cli_rate_limited_429'), 'account_auth');
  });
});

describe('node credentials store and UDS RPC lifecycle', () => {
  it('never stores plaintext pairing codes, enforces TTL cap, atomic single-use exchange, and key validation', () => {
    const tmp = openTempKernelDb('leaf-node-cred-');
    try {
      const store = new NodeCredentialStore(tmp.db);
      const t0 = 1_700_000_000_000;

      const created = store.createPairingToken({ deviceLabel: 'Mac Studio', createdBy: 'owner' }, t0);
      assert.equal(created.ok, true);
      assert.equal(created.expiresAt - created.createdAt, DEFAULT_PAIRING_TTL_MS);
      assert.ok(created.code.length >= 24);

      const rawRows = tmp.db.raw.prepare(`SELECT * FROM node_pairing_tokens`).all() as Array<Record<string, unknown>>;
      assert.equal(rawRows.length, 1);
      assert.equal(rawRows[0]!.code_hash_sha256, hashPairingCodeSha256(created.code));
      assert.equal(JSON.stringify(rawRows).includes(created.code), false);

      const longTtl = store.createPairingToken({ ttlMs: 60 * 60 * 1000 }, t0);
      assert.equal(longTtl.expiresAt - longTtl.createdAt, MAX_PAIRING_TTL_MS);

      assert.deepEqual(
        store.exchangePairingToken({ code: created.code, publicKeyPem: 'not-a-pem', os: 'darwin', arch: 'arm64' }, t0 + 1000),
        { ok: false, reason: 'invalid_public_key' },
      );
      assert.deepEqual(
        store.exchangePairingToken({ code: created.code, publicKeyPem: generateRsaPubPem(), os: 'darwin', arch: 'arm64' }, t0 + 1000),
        { ok: false, reason: 'invalid_public_key' },
      );
      assert.deepEqual(
        store.exchangePairingToken({ code: created.code, publicKeyPem: generateEd25519PubPem(), nodeId: '../evil', os: 'darwin', arch: 'arm64' }, t0 + 1000),
        { ok: false, reason: 'invalid_node_id' },
      );

      const pubPem = generateEd25519PubPem();
      const exchanged = store.exchangePairingToken(
        { code: created.code, publicKeyPem: pubPem, nodeId: 'mac-studio-01', os: 'darwin', arch: 'arm64' },
        t0 + 2000,
      );
      assert.equal(exchanged.ok, true);
      if (!exchanged.ok) throw new Error('expected ok');
      assert.equal(exchanged.credential.nodeId, 'mac-studio-01');
      assert.equal(exchanged.credential.keyAlg, 'ed25519');
      assert.equal(exchanged.credential.status, 'active');
      assert.equal(exchanged.credential.deviceLabel, 'Mac Studio');
      assert.equal(exchanged.credential.os, 'darwin');
      assert.equal(exchanged.credential.arch, 'arm64');
      assert.equal(exchanged.credential.lastUsedAt, null);

      assert.deepEqual(
        store.exchangePairingToken({ code: created.code, publicKeyPem: generateEd25519PubPem(), os: 'darwin', arch: 'arm64' }, t0 + 3000),
        { ok: false, reason: 'code_already_used' },
      );
      assert.deepEqual(
        store.exchangePairingToken({ code: longTtl.code, publicKeyPem: generateEd25519PubPem(), os: 'linux', arch: 'x64' }, longTtl.expiresAt + 1),
        { ok: false, reason: 'code_expired' },
      );

      const fresh = store.createPairingToken({ ttlMs: 60_000 }, t0);
      assert.deepEqual(
        store.exchangePairingToken({ code: fresh.code, publicKeyPem: generateEd25519PubPem(), nodeId: 'mac-studio-01', os: 'darwin', arch: 'arm64' }, t0 + 1000),
        { ok: false, reason: 'node_id_conflict' },
      );

      assert.deepEqual(store.touchCredential('mac-studio-01', t0 + 5000), { ok: true, updated: true, lastUsedAt: t0 + 5000 });

      const revoked = store.revokeCredential('mac-studio-01', 'compromised', t0 + 6000);
      assert.equal(revoked.ok, true);
      if (!revoked.ok) throw new Error('expected ok');
      assert.equal(revoked.revoked, true);
      assert.equal(revoked.alreadyRevoked, false);
      assert.equal(revoked.credential.status, 'revoked');
      assert.equal(revoked.credential.revokeReason, 'compromised');

      const revokedAgain = store.revokeCredential('mac-studio-01', 'again', t0 + 7000);
      assert.equal(revokedAgain.ok, true);
      if (revokedAgain.ok) {
        assert.equal(revokedAgain.revoked, false);
        assert.equal(revokedAgain.alreadyRevoked, true);
      }
      assert.deepEqual(store.touchCredential('mac-studio-01', t0 + 8000), { ok: true, updated: false, lastUsedAt: null });

      const replacement = { nodeId: 'mac-studio-01', code: fresh.code, publicKeyPem: generateEd25519PubPem() };
      assert.deepEqual(store.exchangePairingToken({ ...replacement, publicKeyPem: pubPem }, t0 + 9000), { ok: false, reason: 'invalid_public_key' });
      assert.deepEqual(store.exchangePairingToken(replacement, fresh.expiresAt), { ok: false, reason: 'code_expired' });
      assert.deepEqual(store.getCredential(replacement.nodeId).credential, revoked.credential);
      const renewed = store.exchangePairingToken(replacement, t0 + 10000);
      assert.equal(renewed.ok, true);
      assert.notEqual(renewed.credential.credentialId, exchanged.credential.credentialId);
      assert.equal(renewed.credential.publicKeyPem, replacement.publicKeyPem);
      assert.equal(renewed.credential.status, 'active');
      assert.equal(renewed.credential.lastUsedAt, null);
      assert.equal(renewed.credential.revokedAt, null);
      assert.equal(renewed.credential.revokeReason, null);
      assert.deepEqual(store.exchangePairingToken(replacement, t0 + 11000), { ok: false, reason: 'code_already_used' });
      assert.deepEqual(store.revokeCredential('missing-node', 'nope', t0 + 9000), { ok: false, reason: 'not_found' });
    } finally {
      tmp.cleanup();
    }
  });

  it('exposes node_pair.* and node_credential.* over Kernel UDS RPC', async () => {
    const h = await startTestKernel({ prefix: 'leaf-node-rpc-', serverOptions: { groupCommitMs: 1 } });
    try {
      const created = await h.client.request<NodePairCreateResponse>({
        op: 'node_pair.create',
        deviceLabel: 'Workstation',
        createdBy: 'owner',
        ttlMs: 120_000,
      });
      assert.equal(created.ok, true);
      assert.ok(created.code.startsWith('lp_'));

      const exchanged = await h.client.request<NodePairExchangeResponse>({
        op: 'node_pair.exchange',
        code: created.code,
        publicKeyPem: generateEd25519PubPem(),
        os: 'linux',
        arch: 'x64',
      });
      assert.equal(exchanged.ok, true);
      if (!exchanged.ok) throw new Error('expected ok');
      const nodeId = exchanged.credential.nodeId;

      const got = await h.client.request<NodeCredentialGetResponse>({ op: 'node_credential.get', nodeId });
      assert.equal(got.ok, true);
      assert.equal(got.credential?.nodeId, nodeId);
      assert.equal(got.credential?.status, 'active');

      const touched = await h.client.request<NodeCredentialTouchResponse>({ op: 'node_credential.touch', nodeId });
      assert.equal(touched.ok, true);
      assert.equal(touched.updated, true);
      assert.equal(typeof touched.lastUsedAt, 'number');

      const listedActive = await h.client.request<NodeCredentialListResponse>({ op: 'node_credential.list', status: 'active' });
      assert.equal(listedActive.credentials.length, 1);

      const revoked = await h.client.request<NodeCredentialRevokeResponse>({ op: 'node_credential.revoke', nodeId, reason: 'rotated' });
      assert.equal(revoked.ok, true);

      const listedRevoked = await h.client.request<NodeCredentialListResponse>({ op: 'node_credential.list', status: 'revoked' });
      assert.equal(listedRevoked.credentials.length, 1);
      assert.equal(listedRevoked.credentials[0]!.revokeReason, 'rotated');
    } finally {
      await h.cleanup();
    }
  });

  it('safely deletes offline/revoked nodes via node.delete while blocking active nodes, active credentials, and live leases', async () => {
    const h = await startTestKernel({ prefix: 'leaf-node-del-', serverOptions: { groupCommitMs: 1 } });
    try {
      assert.deepEqual(
        await h.client.request<NodeDeleteResponse>({ op: 'node.delete', nodeId: 'ghost-node' }),
        { ok: false, reason: 'not_found' },
      );

      const pair = await h.client.request<NodePairCreateResponse>({ op: 'node_pair.create', deviceLabel: 'MacBook' });
      const exch = await h.client.request<NodePairExchangeResponse>({
        op: 'node_pair.exchange',
        code: pair.code,
        publicKeyPem: generateEd25519PubPem(),
        nodeId: 'paired-mac',
      });
      assert.equal(exch.ok, true);
      await h.client.request({
        op: 'node.register',
        nodeId: 'paired-mac',
        os: 'darwin',
        arch: 'arm64',
        runtimes: [],
        status: 'offline',
      });
      assert.deepEqual(
        await h.client.request<NodeDeleteResponse>({ op: 'node.delete', nodeId: 'paired-mac' }),
        { ok: false, reason: 'credential_active' },
      );

      const revoked = await h.client.request<NodeCredentialRevokeResponse>({
        op: 'node_credential.revoke',
        nodeId: 'paired-mac',
        reason: 'retired',
      });
      assert.equal(revoked.ok, true);
      assert.deepEqual(
        await h.client.request<NodeDeleteResponse>({ op: 'node.delete', nodeId: 'paired-mac' }),
        { ok: true, nodeId: 'paired-mac', deletedNode: true, deletedCredential: true },
      );
      assert.equal((await h.client.request<NodeCredentialListResponse>({ op: 'node_credential.list' })).credentials.length, 0);
      assert.equal((await h.client.request<NodeListResponse>({ op: 'node.list' })).nodes.some((n) => n.nodeId === 'paired-mac'), false);

      await h.client.request({
        op: 'node.register',
        nodeId: 'legacy-offline',
        os: 'linux',
        arch: 'x64',
        runtimes: [],
        status: 'online',
      });
      assert.deepEqual(
        await h.client.request<NodeDeleteResponse>({ op: 'node.delete', nodeId: 'legacy-offline' }),
        { ok: false, reason: 'node_active' },
      );

      const lease = await h.client.request<{ ok: boolean; lease?: { leaseId: string } }>({
        op: 'worktree_lease.acquire',
        nodeId: 'legacy-offline',
        actorId: 'actor-1',
        worktreePath: '/tmp/wt-delete-guard',
      });
      assert.equal(lease.ok, true);
      await h.client.request({ op: 'node.disconnect', nodeId: 'legacy-offline', markLeasesWaiting: true });
      assert.deepEqual(
        await h.client.request<NodeDeleteResponse>({ op: 'node.delete', nodeId: 'legacy-offline' }),
        { ok: false, reason: 'active_leases' },
      );

      await h.client.request({ op: 'worktree_lease.release', leaseId: lease.lease!.leaseId });
      assert.deepEqual(
        await h.client.request<NodeDeleteResponse>({ op: 'node.delete', nodeId: 'legacy-offline' }),
        { ok: true, nodeId: 'legacy-offline', deletedNode: true, deletedCredential: false },
      );
      assert.equal((await h.client.request<NodeListResponse>({ op: 'node.list' })).nodes.some((n) => n.nodeId === 'legacy-offline'), false);
    } finally {
      await h.cleanup();
    }
  });
});

describe('delegate $.steps CAS externalization and transparent read-side hydration', () => {
  it('externalizes >20KB delegate steps to CAS with LENGTH(meta) < 1KB and hydrates rounds/feed for both CAS and legacy rows', async () => {
    const h = await startTestKernel({ prefix: 'leaf-cas-steps-' });
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle', budgetCents: 10000 } });
      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-steps', kind: 'worker', name: 'WorkerSteps', parentId: 'root', status: 'idle', budgetCents: 5000 },
      });

      const largeSteps = Array.from({ length: 24 }, (_, idx) =>
        idx % 2 === 0
          ? { kind: 'thinking', text: `reasoning-${idx}: ${'z'.repeat(1000)}`, status: 'done', ts: 1_700_000_000_000 + idx * 10 }
          : { kind: 'tool', toolName: 'run_command', detail: `step-${idx}: ${'x'.repeat(500)}`, output: `out-${idx}: ${'y'.repeat(500)}`, status: 'done', ts: 1_700_000_000_000 + idx * 10 },
      );
      const rawStepsJson = JSON.stringify(largeSteps);
      assert.ok(Buffer.byteLength(rawStepsJson, 'utf8') > 20_000, 'fixture steps should exceed 20 KB');

      const commitRes = await h.client.request<{ seq: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-steps',
          idempotencyKey: 'i3537-a2-del-1',
          actorStatus: 'idle',
          messages: [
            {
              id: 'msg-del-101',
              role: 'assistant',
              kind: 'delegate',
              summary: 'Completed large delegate task',
              tokenCount: 1200,
              costCents: 3,
              meta: {
                delegateProvider: 'agy',
                engine: 'delegate:agy/gemini-4-neon',
                continuationKey: 'agy',
                turnId: 'turn-cas-101',
                exitCode: 0,
                durationMs: 420,
                externalSessionId: 'sess-cas-101',
                runtimeId: 'rt-1',
                contextTokens: 32_000,
                steps: largeSteps,
              },
            },
          ],
          outboundInbox: [
            {
              targetActorId: 'user',
              senderId: 'worker-steps',
              kind: 'message',
              payload: { body: 'Delegate report with CAS steps', turnId: 'turn-cas-101' },
            },
          ],
        },
      });
      assert.ok(commitRes.seq > 0);

      const row = h.db.raw
        .prepare(`SELECT meta, trace_id, LENGTH(meta) AS meta_len FROM messages_meta WHERE id = 'msg-del-101'`)
        .get() as { meta: string; trace_id: string | null; meta_len: number };
      assert.ok(row.meta_len < 1024, `expected LENGTH(meta) < 1024 bytes after stripping steps, got ${row.meta_len}`);
      assert.equal(row.trace_id, 'steps:msg-del-101', 'CAS-backed assistant rows must expose a stable trace_id');
      const parsedMeta = JSON.parse(row.meta) as Record<string, unknown>;
      assert.equal(parsedMeta.steps, undefined, 'inline steps must be stripped');
      assert.match(String(parsedMeta.stepsCasSha256 ?? ''), /^[a-f0-9]{64}$/);
      assert.equal(parsedMeta.stepsCount, largeSteps.length);

      const casBuf = readTraceBlob(h.tracesDir, String(parsedMeta.stepsCasSha256));
      assert.ok(casBuf, 'CAS blob for steps must exist on disk');
      assert.equal(casBuf.toString('utf8'), rawStepsJson);
      assert.deepEqual(resolveMetaSteps(parsedMeta, h.tracesDir), largeSteps);

      const traceRow = h.db.raw
        .prepare(`SELECT pinned, expires_at FROM trace_index WHERE id = 'steps:msg-del-101'`)
        .get() as { pinned: number; expires_at: number | null } | undefined;
      assert.equal(traceRow?.pinned, 0, 'externalized message steps are reclaimable diagnostics');
      assert.ok((traceRow?.expires_at ?? 0) > 0, 'diagnostic steps carry a bounded retention timestamp');

      // Even with the owning messages_meta summary retained, diagnostic steps
      // may be reclaimed under immediate 1-byte CAS quota pressure.
      const quotaGcStats = await runCasGcAsync(h.db, h.tracesDir, {
        now: Date.now() + 1_000,
        maxBytes: 1,
        targetBytes: 0,
      });
      assert.equal(quotaGcStats.sweptBlobFiles, 1, 'unreferenced diagnostic steps CAS blob is quota-evictable');
      assert.equal(readTraceBlob(h.tracesDir, String(parsedMeta.stepsCasSha256)), undefined, 'evicted steps read as missing details');
      assert.deepEqual(resolveMetaSteps(parsedMeta, h.tracesDir), undefined);

      const gcStats = await runCasGcAsync(h.db, h.tracesDir, { now: Date.now() + 2 * 60 * 60 * 1000 });
      assert.equal(gcStats.sweptBlobFiles, 0, 'already reclaimed steps do not produce duplicate GC work');

      const legacySteps = [
        { kind: 'thinking', text: 'legacy thought', status: 'done', ts: 1_700_000_000_001 },
        { kind: 'tool', toolName: 'read_file', detail: 'README.md', status: 'done', ts: 1_700_000_000_002 },
      ];
      h.db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'msg-legacy-102', 'worker-steps', 'turn-legacy-102', 'assistant', 'delegate', 'Legacy delegate turn',
          null, 200, 1, Date.now() - 10_000, JSON.stringify({ turnId: 'turn-legacy-102', steps: legacySteps }),
        );
      await h.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'worker-steps',
          kind: 'message',
          payload: { body: 'Legacy report with inline steps', turnId: 'turn-legacy-102' },
        },
      });
      h.db.raw.prepare(`UPDATE messages_meta SET turn_id = 'turn-cas-101' WHERE id = 'msg-del-101'`).run();

      const ctx = new ReadOnlyStoreContext({ dbPath: h.dbPath, tracesDir: h.tracesDir });
      try {
        const roundsRo = new AgentRoundsReadOnlyQueries(ctx);
        const listed = roundsRo.listAgentRounds('worker-steps', 10);
        assert.equal(listed.rounds.length, 2);
        for (const r of listed.rounds) {
          assert.equal('steps' in r, false, 'listAgentRounds must not hydrate steps blobs');
        }

        const feedRo = new FeedReadOnlyQueries(ctx);
        const recent = feedRo.readUnifiedRecentFeed(20, 'root');
        feedRo.attachTurnStepsAndReceipts(recent);
        const casFeedItem = recent.find((item) => item.turnId === 'turn-cas-101');
        const legacyFeedItem = recent.find((item) => item.turnId === 'turn-legacy-102');
        assert.ok(casFeedItem);
        assert.equal(casFeedItem.steps, undefined, 'feed keeps the message summary when diagnostic steps were reclaimed');
        assert.ok(legacyFeedItem);
        assert.deepEqual(legacyFeedItem.steps, legacySteps);

        const sha = String(parsedMeta.stepsCasSha256);
        const casPath = path.join(h.tracesDir, sha.slice(0, 2), `${sha}.zst`);
        if (fs.existsSync(casPath)) fs.unlinkSync(casPath);

        const expiredFeed = feedRo.readUnifiedRecentFeed(20, 'root');
        feedRo.attachTurnStepsAndReceipts(expiredFeed);
        const expiredFeedItem = expiredFeed.find((item) => item.turnId === 'turn-cas-101');
        assert.ok(expiredFeedItem);
        assert.equal(expiredFeedItem.steps, undefined);
      } finally {
        ctx.close();
      }
    } finally {
      await h.cleanup();
    }
  });

  it('fails safe when tracesDir is unwritable during boundary.commit without rolling back the commit', async () => {
    const h = await startTestKernel({ prefix: 'leaf-cas-unwritable-' });
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };

    try {
      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-io-fail', kind: 'worker', name: 'WorkerIoFail', status: 'idle', budgetCents: 1000 },
      });

      fs.rmSync(h.tracesDir, { recursive: true, force: true });
      fs.writeFileSync(h.tracesDir, 'not-a-directory');

      const steps = [
        { kind: 'thinking', text: 'must survive unwritable tracesDir', status: 'done', ts: 1_700_000_000_100 },
        { kind: 'tool', toolName: 'read_file', detail: 'package.json', status: 'done', ts: 1_700_000_000_101 },
      ];

      const commitRes = await h.client.request<{ seq: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-io-fail',
          idempotencyKey: 'i3537-a2-unwritable-1',
          actorStatus: 'idle',
          messages: [
            {
              id: 'msg-unwritable-1',
              role: 'assistant',
              kind: 'delegate',
              summary: 'Commit survived CAS failure',
              tokenCount: 150,
              costCents: 1,
              meta: { turnId: 'turn-unwritable-1', runtimeId: 'rt-1', steps },
            },
          ],
        },
      });
      assert.ok(commitRes.seq > 0, 'boundary.commit must succeed even when CAS tracesDir is unwritable');

      const row = h.db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = 'msg-unwritable-1'`)
        .get() as { meta: string } | undefined;
      assert.ok(row, 'message row must be committed despite CAS write error');
      const parsedMeta = JSON.parse(row.meta) as Record<string, unknown>;
      assert.equal(parsedMeta.stepsCasSha256, undefined, 'failed externalization must not emit dangling CAS pointer');
      assert.deepEqual(parsedMeta.steps, steps, 'inline steps must be preserved on CAS externalization failure');
      assert.ok(
        warnings.some((w) => w.includes('externalizeMessageSteps failed for msg-unwritable-1')),
        'expected warning logged on CAS externalization failure',
      );
    } finally {
      console.warn = originalWarn;
      await h.cleanup();
    }
  });
});

describe('node forward-compatibility: global worktree exclusivity, desktop placement, manifest cap, and ownerConnId fencing', () => {
  it('fences local worktree aliases even before the last directories exist', t => {
    const tmp = openTempKernelDb('leaf-node-symlinked-wt-');
    t.after(tmp.cleanup);
    const physical = path.join(tmp.dir, 'physical');
    const alias = path.join(tmp.dir, 'alias');
    fs.mkdirSync(physical);
    fs.symlinkSync(physical, alias, 'junction');
    const registry = new NodeRegistry(tmp.db, { disableReapTimer: true });
    t.after(() => registry.close());
    const worktreePath = path.join(alias, 'trees', 'child');
    const acquired = registry.acquireWorktreeLease({ nodeId: 'local', actorId: 'owner', worktreePath });
    assert.ok(acquired.ok);
    fs.mkdirSync(worktreePath, { recursive: true });
    const real = fs.realpathSync(worktreePath);
    assert.equal(acquired.lease.worktreePath, real);
    assert.deepEqual(registry.acquireWorktreeLease({ nodeId: 'local', actorId: 'other', worktreePath: real }), {
      ok: false, reason: 'worktree_locked', holderLeaseId: acquired.lease.leaseId, holderNodeId: 'local',
    });
    assert.equal(normalizeWorktreePath(worktreePath, { remote: true }), worktreePath);
  });

  it('enforces global cross-node worktree_path exclusivity & monotonic epochs while normalizing remote paths without host cwd', () => {
    const tmp = openTempKernelDb('leaf-node-compat-wt-');
    const registry = new NodeRegistry(tmp.db, { disableReapTimer: true, defaultLeaseTtlMs: 60_000 });
    try {
      const t0 = 1_700_300_000_000;

      assert.equal(normalizeWorktreePath('/Users/dev/./repo/', { remote: true }), '/Users/dev/repo');
      assert.equal(normalizeWorktreePath('Users/dev/../dev/repo/', { remote: true }), 'Users/dev/repo');
      assert.equal(normalizeWorktreePath('~/projects/./leaf/', { remote: true }), '~/projects/leaf');
      assert.equal(normalizeWorktreePath('~/projects/leaf/'), '~/projects/leaf');
      assert.ok(!normalizeWorktreePath('Users/dev/repo', { remote: true }).startsWith(process.cwd()));

      for (const nodeId of ['node-a', 'node-b']) {
        registry.registerNode({
          nodeId, os: 'darwin', arch: 'arm64', placement: 'desktop', transportMode: 'remote-cas',
          runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        }, t0);
      }

      const a1 = registry.acquireWorktreeLease({
        leaseId: 'wl-a-1', nodeId: 'node-a', actorId: 'actor-a', turnId: 'turn-a1', worktreePath: '/Users/dev/repo/',
      }, t0);
      assert.equal(a1.ok, true);
      if (!a1.ok) throw new Error('expected node-a lease to succeed');
      assert.equal(a1.lease.worktreePath, '/Users/dev/repo');
      assert.equal(a1.lease.leaseEpoch, 1);

      const expectedLock = { ok: false, reason: 'worktree_locked', holderLeaseId: 'wl-a-1', holderNodeId: 'node-a' };
      assert.deepEqual(
        registry.acquireWorktreeLease({ leaseId: 'wl-b-1', nodeId: 'node-b', actorId: 'actor-b', turnId: 'turn-b1', worktreePath: '/Users/dev/./repo' }, t0 + 10),
        expectedLock,
      );
      assert.deepEqual(
        registry.acquireWorktreeLease({ leaseId: 'wl-b-same', nodeId: 'node-b', actorId: 'actor-a', turnId: 'turn-b2', worktreePath: '/Users/dev/repo' }, t0 + 12),
        expectedLock,
      );
      assert.deepEqual(
        registry.acquireWorktreeLease({ leaseId: 'wl-local-1', nodeId: 'local', actorId: 'actor-a', turnId: 'turn-l1', worktreePath: '/Users/dev/repo' }, t0 + 15),
        expectedLock,
      );

      const a2 = registry.acquireWorktreeLease({
        leaseId: 'wl-a-1', nodeId: 'node-a', actorId: 'actor-a', turnId: 'turn-a2', worktreePath: '/Users/dev/repo',
      }, t0 + 20);
      assert.equal(a2.ok, true);
      if (a2.ok) assert.equal(a2.lease.leaseEpoch, 2);

      assert.deepEqual(
        registry.acquireWorktreeLease({ nodeId: 'node-a', actorId: 'actor-intruder', turnId: 'turn-x', worktreePath: '/Users/dev/repo' }, t0 + 30),
        expectedLock,
      );

      registry.markWorktreeLeasesWaitingNode({ nodeId: 'node-a' }, t0 + 35);
      assert.deepEqual(
        registry.acquireWorktreeLease({ nodeId: 'node-b', actorId: 'actor-a', turnId: 'turn-b-wait', worktreePath: '/Users/dev/repo' }, t0 + 36),
        expectedLock,
      );

      registry.releaseWorktreeLease({ leaseId: 'wl-a-1', leaseEpoch: 2 }, t0 + 40);
      const b2 = registry.acquireWorktreeLease({
        leaseId: 'wl-b-2', nodeId: 'node-b', actorId: 'actor-b2', turnId: 'turn-b2', worktreePath: '/Users/dev/repo',
      }, t0 + 50);
      assert.equal(b2.ok, true);
      if (b2.ok) assert.equal(b2.lease.leaseEpoch, 3);

      const relRemote = registry.acquireWorktreeLease({
        leaseId: 'wl-rel-remote', nodeId: 'node-a', actorId: 'actor-rel', worktreePath: 'Users/dev/./workspace/',
      }, t0 + 60);
      assert.equal(relRemote.ok, true);
      if (relRemote.ok) assert.equal(relRemote.lease.worktreePath, 'Users/dev/workspace');
    } finally {
      registry.close();
      tmp.cleanup();
    }
  });

  it('isolates desktop placement by default, enforces requiredCapabilities + model filtering, and caps capabilityManifest at 64 KiB', () => {
    const tmp = openTempKernelDb('leaf-node-compat-cap-');
    const registry = new NodeRegistry(tmp.db, { disableReapTimer: true, staleNodeMs: 60_000 });
    try {
      const t0 = 1_700_400_000_000;

      const regMac = registry.registerNode({
        nodeId: 'mac-desktop-1', os: 'darwin', arch: 'arm64', placement: 'desktop', transportMode: 'remote-cas',
        capabilities: ['browser', 'touchid', 'mcp:linear'],
        capabilityManifest: { tools: ['playwright'], mcp: ['linear'] },
        manifestRev: 1,
        runtimes: [{
          agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy',
          models: ['gpt-6.3-astra', 'o4-mini'], sandboxModes: ['read_only', 'workspace_write'], driverVersion: '0.9.1',
        }],
      }, t0);
      assert.equal(regMac.ok, true);
      assert.equal(regMac.node.placement, 'desktop');
      assert.equal(regMac.node.transportMode, 'remote-cas');
      assert.deepEqual(regMac.node.capabilities, ['browser', 'touchid', 'mcp:linear']);
      assert.deepEqual(regMac.node.capabilityManifest, { tools: ['playwright'], mcp: ['linear'] });
      assert.equal(regMac.node.manifestRev, 1);
      assert.deepEqual(regMac.node.runtimes[0]?.models, ['gpt-6.3-astra', 'o4-mini']);
      assert.equal(regMac.node.runtimes[0]?.driverVersion, '0.9.1');

      const hb = registry.heartbeatNode({
        nodeId: 'mac-desktop-1', capabilities: ['browser', 'touchid', 'gpu-metal'],
        capabilityManifest: { tools: ['playwright', 'mlx'], rev: 2 }, manifestRev: 2,
      }, t0 + 200);
      assert.equal(hb.ok, true);
      if (hb.ok) {
        assert.deepEqual(hb.node.capabilities, ['browser', 'touchid', 'gpu-metal']);
        assert.deepEqual(hb.node.capabilityManifest, { tools: ['playwright', 'mlx'], rev: 2 });
        assert.equal(hb.node.manifestRev, 2);
      }
      const oversizedManifest = { blob: 'x'.repeat(MAX_CAPABILITY_MANIFEST_BYTES) };
      const hasCode = (code: string) => (err: unknown) => err instanceof Error && (err as Error & { code?: string }).code === code;
      assert.throws(
        () => registry.registerNode({ nodeId: 'big-node', os: 'linux', arch: 'x64', runtimes: [], capabilityManifest: oversizedManifest }, t0 + 300),
        hasCode('BAD_REQUEST'),
      );
      assert.throws(
        () => registry.heartbeatNode({ nodeId: 'mac-desktop-1', capabilityManifest: oversizedManifest }, t0 + 300),
        hasCode('BAD_REQUEST'),
      );
      assert.throws(
        () => registry.heartbeatNode({ nodeId: 'mac-desktop-1', capabilityManifest: { leaked: 'sk-ant-' + 'api03-1234567890abcdef' } }, t0 + 300),
        hasCode('SECRET_VIOLATION'),
      );
    } finally {
      registry.close();
      tmp.cleanup();
    }
  });

  it('enforces ownerConnId fencing, fastRelease immediate lease cleanup, and sync_actions emission over real UDS RPC', async () => {
    const h = await startTestKernel({ prefix: 'leaf-node-fence-', serverOptions: { groupCommitMs: 1 } });
    try {
      const nodeEntity: SyncEntityType = 'node';
      const leaseEntity: SyncEntityType = 'worktree_lease';
      assert.equal(nodeEntity, 'node');
      assert.equal(leaseEntity, 'worktree_lease');

      const baseReg = {
        op: 'node.register',
        nodeId: 'mac-fence-1',
        os: 'darwin',
        arch: 'arm64',
        placement: 'desktop',
        transportMode: 'remote-cas',
        capabilities: ['browser'],
        runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy', models: ['claude-sonnet-4'] }],
      };

      const reg1 = await h.client.request<NodeRegisterResponse>({ ...baseReg, ownerConnId: 'conn-1' });
      assert.equal(reg1.ok, true);
      assert.equal(reg1.node.ownerConnId, 'conn-1');

      const acq = await h.client.request<{ ok: boolean }>({
        op: 'worktree_lease.acquire', leaseId: 'wl-fence-1', nodeId: 'mac-fence-1',
        actorId: 'actor-fence', turnId: 'turn-fence-1', worktreePath: '/Users/example-user/project',
      });
      assert.equal(acq.ok, true);

      const reg2 = await h.client.request<NodeRegisterResponse>({ ...baseReg, ownerConnId: 'conn-2' });
      assert.equal(reg2.node.ownerConnId, 'conn-2');

      assert.deepEqual(
        await h.client.request<NodeDisconnectResponse>({
          op: 'node.disconnect', nodeId: 'mac-fence-1', ownerConnId: 'conn-1',
          markLeasesWaiting: true, fastRelease: true, closeReason: 'host_sleep',
        }),
        { ok: false, reason: 'stale_owner_conn' },
      );

      assert.equal(
        (await h.client.request<{ leases: Array<{ leaseId: string; status: string }> }>({ op: 'worktree_lease.list', nodeId: 'mac-fence-1' })).leases[0]?.status,
        'active',
      );

      const fastDisc = await h.client.request<NodeDisconnectResponse>({
        op: 'node.disconnect', nodeId: 'mac-fence-1', ownerConnId: 'conn-2',
        markLeasesWaiting: true, fastRelease: true, closeReason: 'host_sleep',
      });
      assert.equal(fastDisc.ok, true);
      if (fastDisc.ok) {
        assert.equal(fastDisc.node?.status, 'offline');
        assert.deepEqual(fastDisc.waitingLeaseIds, []);
        assert.deepEqual(fastDisc.releasedLeaseIds, ['wl-fence-1']);
      }
      assert.equal(
        (await h.client.request<{ leases: Array<{ leaseId: string; status: string }> }>({ op: 'worktree_lease.list', nodeId: 'mac-fence-1' })).leases[0]?.status,
        'released',
      );

      await h.client.request<NodeRegisterResponse>({ ...baseReg, ownerConnId: 'conn-3' });
      const hbRes = await h.client.request<NodeHeartbeatResponse>({
        op: 'node.heartbeat', nodeId: 'mac-fence-1', ownerConnId: 'conn-3', status: 'online',
        capabilities: ['browser', 'opencli'], capabilityManifest: { adapters: ['github'] }, manifestRev: 3,
      });
      assert.equal(hbRes.ok, true);
      if (hbRes.ok) {
        assert.equal(hbRes.node.manifestRev, 3);
        assert.deepEqual(hbRes.node.capabilities, ['browser', 'opencli']);
        assert.deepEqual(hbRes.node.capabilityManifest, { adapters: ['github'] });
      }

      const syncRows = h.db.raw
        .prepare(`SELECT entity_type, entity_id, op FROM sync_actions WHERE entity_type IN ('node', 'worktree_lease') ORDER BY seq ASC`)
        .all() as Array<{ entity_type: string; entity_id: string; op: string }>;
      assert.ok(syncRows.some((r) => r.entity_type === 'node' && r.entity_id === 'mac-fence-1' && r.op === 'upsert'));
      assert.ok(syncRows.some((r) => r.entity_type === 'worktree_lease' && r.entity_id === 'wl-fence-1' && r.op === 'upsert'));
    } finally {
      await h.cleanup();
    }
  });

  it('enforces Windows/traversal path normalization, heartbeat ownerConnId fencing, allowDesktop=false hard exclusion, structured/JWT secrets, and size-before-secret ordering', async () => {
    const h = await startTestKernel({ prefix: 'leaf-node-hardening-', serverOptions: { groupCommitMs: 1 } });
    const registry = new NodeRegistry(h.db, { disableReapTimer: true, staleNodeMs: 60_000 });
    try {
      const t0 = 1_700_600_000_000;
      const hasCode = (code: string) => (err: unknown) => err instanceof Error && (err as Error & { code?: string }).code === code;

      for (const v of ['C:\\Users\\dev\\repo\\', 'C:\\Users\\dev\\repo', 'C:/Users/dev/repo/', 'c:/Users/dev/repo/', 'C:\\Users\\dev\\sub\\..\\repo']) {
        assert.equal(normalizeWorktreePath(v), 'C:\\Users\\dev\\repo');
        assert.equal(normalizeWorktreePath(v, { remote: true }), 'C:\\Users\\dev\\repo');
        assert.ok(!normalizeWorktreePath(v).startsWith(process.cwd()));
      }
      assert.equal(normalizeWorktreePath('c:\\'), 'C:\\');
      assert.equal(normalizeWorktreePath('C:/'), 'C:\\');
      assert.equal(normalizeWorktreePath('\\\\server\\share\\sub\\..\\repo\\'), '\\\\server\\share\\repo');

      for (const badPath of ['~/..', '~/../other', '~/a/../../other', '../escape', '..', 'a/../../escape']) {
        assert.throws(() => normalizeWorktreePath(badPath), hasCode('BAD_REQUEST'), `Expected BAD_REQUEST for ${badPath}`);
        assert.throws(() => normalizeWorktreePath(badPath, { remote: true }), hasCode('BAD_REQUEST'), `Expected BAD_REQUEST (remote) for ${badPath}`);
      }

      registry.registerNode({
        nodeId: 'win-desktop-1', os: 'win32', arch: 'x64', placement: 'desktop', transportMode: 'remote-cas',
        capabilities: ['browser', 'win-ui'], ownerConnId: 'conn-win-1',
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      }, t0);
      const winAcq1 = registry.acquireWorktreeLease({
        leaseId: 'wl-win-1', nodeId: 'win-desktop-1', actorId: 'actor-w1', turnId: 'turn-w1', worktreePath: 'C:\\Users\\dev\\repo\\',
      }, t0);
      assert.equal(winAcq1.ok, true);
      if (winAcq1.ok) assert.equal(winAcq1.lease.worktreePath, 'C:\\Users\\dev\\repo');

      for (const alias of ['C:\\Users\\dev\\repo', 'C:/Users/dev/repo/', 'C:\\Users\\dev\\sub\\..\\repo']) {
        assert.deepEqual(
          registry.acquireWorktreeLease({ nodeId: 'win-desktop-1', actorId: 'actor-w2', turnId: 'turn-w2', worktreePath: alias }, t0 + 10),
          { ok: false, reason: 'worktree_locked', holderLeaseId: 'wl-win-1', holderNodeId: 'win-desktop-1' },
        );
      }

      registry.registerNode({
        nodeId: 'win-desktop-1', os: 'win32', arch: 'x64', placement: 'desktop', transportMode: 'remote-cas',
        capabilities: ['browser', 'win-ui'], ownerConnId: 'conn-win-2', manifestRev: 2,
        capabilityManifest: { tools: ['playwright'] },
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      }, t0 + 50);

      assert.deepEqual(
        await h.client.request<NodeHeartbeatResponse>({
          op: 'node.heartbeat', nodeId: 'win-desktop-1', ownerConnId: 'conn-win-1',
          status: 'offline', capabilities: ['tampered'], manifestRev: 99,
        }),
        { ok: false, reason: 'stale_owner_conn' },
      );
      assert.deepEqual(
        registry.heartbeatNode({ nodeId: 'win-desktop-1', ownerConnId: 'conn-win-1', status: 'draining', drainReason: 'host_sleep' }, t0 + 100),
        { ok: false, reason: 'stale_owner_conn' },
      );

      const afterStaleNodes = registry.listNodes().nodes.find((n) => n.nodeId === 'win-desktop-1')!;
      assert.equal(afterStaleNodes.status, 'online');
      assert.equal(afterStaleNodes.manifestRev, 2);
      assert.deepEqual(afterStaleNodes.capabilities, ['browser', 'win-ui']);
      assert.equal(registry.listWorktreeLeases({ nodeId: 'win-desktop-1' }).leases[0]?.status, 'active');

      const validHb = registry.heartbeatNode({ nodeId: 'win-desktop-1', ownerConnId: 'conn-win-2', status: 'online', manifestRev: 3 }, t0 + 150);
      assert.equal(validHb.ok, true);
      if (validHb.ok) assert.equal(validHb.node.manifestRev, 3);


      const sampleJwt = 'eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
      assert.throws(
        () => registry.heartbeatNode({ nodeId: 'win-desktop-1', ownerConnId: 'conn-win-2', capabilityManifest: { env: { LINEAR_API_KEY: 'lin_api_' + '9876543210abcdef' } } }, t0 + 250),
        hasCode('SECRET_VIOLATION'),
      );
      assert.throws(
        () => registry.heartbeatNode({ nodeId: 'win-desktop-1', ownerConnId: 'conn-win-2', capabilityManifest: { sessionJwt: sampleJwt } }, t0 + 250),
        hasCode('SECRET_VIOLATION'),
      );
      assert.equal(
        registry.heartbeatNode({ nodeId: 'win-desktop-1', ownerConnId: 'conn-win-2', capabilityManifest: { envKeys: ['LINEAR_API_KEY'] } }, t0 + 260).ok,
        true,
      );
      assert.throws(
        () => registry.heartbeatNode({
          nodeId: 'win-desktop-1', ownerConnId: 'conn-win-2',
          capabilityManifest: { pad: 'x'.repeat(MAX_CAPABILITY_MANIFEST_BYTES), leaked: 'sk-ant-' + 'api03-1234567890abcdef' },
        }, t0 + 270),
        hasCode('BAD_REQUEST'),
      );
    } finally {
      registry.close();
      await h.cleanup();
    }
  });
});
