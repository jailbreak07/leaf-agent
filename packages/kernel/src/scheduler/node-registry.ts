// Single-writer SQLite control-plane registry for execution nodes and worktree leases.

import type {
  ActiveWorktreeLeaseToken, NodeDisconnectResponse, NodeHeartbeatResponse, NodeListResponse,
  NodePlacement, NodeRecord, NodeRegisterResponse, NodeRegistrySummary, NodeRuntimeCapability,
  NodeStatus, NodeTransportMode,
  WorktreeLeaseAcquireResponse, WorktreeLeaseHeartbeatResponse, WorktreeLeaseListResponse,
  WorktreeLeaseMarkWaitingNodeResponse, WorktreeLeaseReconcileNodeResponse,
  WorktreeLeaseReleaseResponse, WorktreeLeaseStatus,
} from '../protocol/node-types.ts';
import type { KernelDb } from '../store/db.ts';
import type { GroupCommitTx } from '../store/group-commit.ts';
import {
  DEFAULT_LOCAL_NODE_ID,
  DEFAULT_WAITING_NODE_GRACE_MS,
  DEFAULT_WORKTREE_LEASE_TTL_MS,
  MAX_WORKTREE_LEASE_TTL_MS,
  MIN_WORKTREE_LEASE_TTL_MS,
  WorktreeLeaseStore,
} from './node-leases.ts';
import {
  MAX_CAPABILITY_MANIFEST_BYTES, assertNoForbiddenControlPlaneFields,
  normalizeCapabilities, normalizeCapabilityManifest, normalizeDrainReason, normalizeManifestRev,
  normalizeNodeStatus, normalizePlacement, normalizeRuntimes, normalizeTransportMode,
  normalizeWorktreePath, optionalTrimmed, requireNonEmpty,
  toNodeRecord,
  type NodeDbRow,
} from './node-registry-helpers.ts';

export {
  DEFAULT_LOCAL_NODE_ID,
  DEFAULT_WAITING_NODE_GRACE_MS,
  DEFAULT_WORKTREE_LEASE_TTL_MS,
  MAX_CAPABILITY_MANIFEST_BYTES,
  MAX_WORKTREE_LEASE_TTL_MS,
  MIN_WORKTREE_LEASE_TTL_MS,
  assertNoForbiddenControlPlaneFields,
  normalizeWorktreePath,
};

export const DEFAULT_NODE_STALE_MS = 60_000;
export const DEFAULT_NODE_REAP_INTERVAL_MS = 15_000;

export interface NodeRegistryOptions {
  localNodeId?: string;
  staleNodeMs?: number;
  defaultLeaseTtlMs?: number;
  maxLeaseTtlMs?: number;
  waitingNodeGraceMs?: number;
  reapIntervalMs?: number;
  disableReapTimer?: boolean;
  enqueueWrite?: <T>(fn: () => T) => Promise<T>;
  onReapError?: (source: string, err: unknown) => void;
}

function prepareNodeStatements(db: KernelDb) {
  const p = (sql: string) => db.raw.prepare(sql);
  return {
    upsertNode: p(
      `INSERT INTO nodes (
         node_id, os, arch, status, runtimes_json, placement, capabilities_json,
         transport_mode, owner_conn_id, capability_manifest_json, manifest_rev,
         drain_reason, app_version, node_sha, connected_at, last_heartbeat_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         os=excluded.os, arch=excluded.arch, status=excluded.status,
         runtimes_json=excluded.runtimes_json, placement=excluded.placement,
         capabilities_json=excluded.capabilities_json, transport_mode=excluded.transport_mode,
         owner_conn_id=excluded.owner_conn_id,
         capability_manifest_json=excluded.capability_manifest_json,
         manifest_rev=excluded.manifest_rev,
         drain_reason=excluded.drain_reason,
         app_version=excluded.app_version,
         node_sha=excluded.node_sha,
         connected_at=excluded.connected_at,
         last_heartbeat_at=excluded.last_heartbeat_at, updated_at=excluded.updated_at`,
    ),
    selectNode: p(`SELECT * FROM nodes WHERE node_id = ?`),
    selectAllNodes: p(`SELECT * FROM nodes ORDER BY last_heartbeat_at DESC, node_id ASC`),
    selectNodesByStatus: p(`SELECT * FROM nodes WHERE status = ? ORDER BY last_heartbeat_at DESC, node_id ASC`),
    updateNodeHeartbeat: p(
      `UPDATE nodes SET
         status=?, runtimes_json=?, capabilities_json=?, capability_manifest_json=?,
         manifest_rev=?, owner_conn_id=?, connected_at=?, drain_reason=?,
         last_heartbeat_at=?, updated_at=?
       WHERE node_id=?`,
    ),
    markNodeOffline: p(
      `UPDATE nodes
       SET status = 'offline', owner_conn_id = NULL, connected_at = NULL, drain_reason = NULL, updated_at = ?
       WHERE node_id = ?`,
    ),
    deleteNode: p(`DELETE FROM nodes WHERE node_id = ?`),
    selectStaleNodes: p(`SELECT node_id FROM nodes WHERE status IN ('online', 'draining') AND last_heartbeat_at <= ?`),
    countNodes: p(`SELECT COUNT(*) AS total, SUM(CASE WHEN status='online' THEN 1 ELSE 0 END) AS online, SUM(CASE WHEN status='draining' THEN 1 ELSE 0 END) AS draining FROM nodes`),
    hasReapTargets: p(`SELECT EXISTS(SELECT 1 FROM nodes WHERE status IN ('online', 'draining')) AS has_nodes, EXISTS(SELECT 1 FROM worktree_leases WHERE status IN ('active', 'waiting_node')) AS has_leases`),
  };
}

export class NodeRegistry {
  private readonly db: KernelDb;
  private readonly stmts: ReturnType<typeof prepareNodeStatements>;
  private readonly leases: WorktreeLeaseStore;
  private readonly staleNodeMs: number;
  private readonly reapIntervalMs: number;
  private readonly disableReapTimer: boolean;
  private readonly enqueueWrite?: <T>(fn: () => T) => Promise<T>;
  private readonly onReapError?: (source: string, err: unknown) => void;
  private reapTimer: NodeJS.Timeout | null = null;
  private reapInFlight = false;
  private started = false;
  private closed = false;

  constructor(db: KernelDb, opts: NodeRegistryOptions = {}) {
    this.db = db;
    this.stmts = prepareNodeStatements(db);
    this.staleNodeMs = Math.max(1, Math.floor(opts.staleNodeMs ?? DEFAULT_NODE_STALE_MS));
    const maxLeaseTtlMs = Math.max(MIN_WORKTREE_LEASE_TTL_MS, Math.floor(opts.maxLeaseTtlMs ?? MAX_WORKTREE_LEASE_TTL_MS));
    const defaultLeaseTtlMs = Math.max(1, Math.min(maxLeaseTtlMs, Math.floor(opts.defaultLeaseTtlMs ?? DEFAULT_WORKTREE_LEASE_TTL_MS)));
    const waitingNodeGraceMs = Math.max(1, Math.floor(opts.waitingNodeGraceMs ?? DEFAULT_WAITING_NODE_GRACE_MS));
    const localNodeId = optionalTrimmed(opts.localNodeId) ?? DEFAULT_LOCAL_NODE_ID;
    this.leases = new WorktreeLeaseStore(db, {
      localNodeId,
      defaultLeaseTtlMs,
      maxLeaseTtlMs,
      waitingNodeGraceMs,
    });
    this.reapIntervalMs = Math.max(100, Math.floor(opts.reapIntervalMs ?? DEFAULT_NODE_REAP_INTERVAL_MS));
    this.disableReapTimer = opts.disableReapTimer === true;
    this.enqueueWrite = opts.enqueueWrite;
    this.onReapError = opts.onReapError;
  }

  hasReapTargets(): boolean {
    const row = this.stmts.hasReapTargets.get() as { has_nodes: number; has_leases: number };
    return Number(row.has_nodes) > 0 || Number(row.has_leases) > 0;
  }
  isReapTimerActive(): boolean { return this.reapTimer !== null; }
  private pauseReapTimer(): void { if (this.reapTimer) { clearInterval(this.reapTimer); this.reapTimer = null; } }

  private safeHasReapTargets(): boolean | null {
    try { return this.hasReapTargets(); }
    catch (err) { this.onReapError?.('node_reap', err); return null; }
  }

  syncReapTimer(): void {
    if (!this.started || this.closed || this.disableReapTimer) { this.pauseReapTimer(); return; }
    const hasTargets = this.safeHasReapTargets();
    if (hasTargets === null) return;
    if (!hasTargets) { this.pauseReapTimer(); return; }
    if (this.reapTimer) return;
    const timer = setInterval(() => {
      if (this.closed || this.reapInFlight) return;
      const tickHasTargets = this.safeHasReapTargets();
      if (tickHasTargets === null) return;
      if (!tickHasTargets) { this.pauseReapTimer(); return; }
      const runTick = () => {
        const now = Date.now();
        this.reapStaleNodes(now, this.staleNodeMs);
        this.reapExpiredWorktreeLeases(now);
      };
      if (this.enqueueWrite) {
        this.reapInFlight = true;
        try {
          void this.enqueueWrite(runTick)
            .catch((err) => this.onReapError?.('node_reap', err))
            .finally(() => {
              this.reapInFlight = false;
              if (!this.closed) { try { this.syncReapTimer(); } catch (err) { this.onReapError?.('node_reap', err); } }
            });
        } catch (err) {
          this.reapInFlight = false;
          this.onReapError?.('node_reap', err);
        }
      } else {
        try { runTick(); this.syncReapTimer(); } catch (err) { this.onReapError?.('node_reap', err); }
      }
    }, this.reapIntervalMs);
    timer.unref();
    this.reapTimer = timer;
  }

  start(): void {
    this.started = true;
    this.closed = false;
    this.syncReapTimer();
  }

  close(): void {
    this.started = false;
    this.closed = true;
    this.pauseReapTimer();
  }

  getNode(nodeIdRaw: string): NodeRecord | null {
    const nodeId = requireNonEmpty(nodeIdRaw, 'nodeId');
    const row = this.stmts.selectNode.get(nodeId) as NodeDbRow | undefined;
    return row ? toNodeRecord(row) : null;
  }

  private scheduleSyncReapTimer(tx?: GroupCommitTx): void {
    if (tx) {
      tx.onCommit(() => this.syncReapTimer());
    } else {
      this.syncReapTimer();
    }
  }

  registerNode(
    input: {
      nodeId: string; os: string; arch: string; runtimes: NodeRuntimeCapability[]; status?: NodeStatus;
      placement?: NodePlacement; capabilities?: readonly string[]; transportMode?: NodeTransportMode;
      ownerConnId?: string | null; capabilityManifest?: Record<string, unknown> | null; manifestRev?: number;
      drainReason?: string | null; appVersion?: string | null; nodeSha?: string | null;
    },
    now: number = Date.now(),
    tx?: GroupCommitTx,
  ): NodeRegisterResponse {
    assertNoForbiddenControlPlaneFields(input, 'node.register');
    const nodeId = requireNonEmpty(input.nodeId, 'nodeId');
    const osName = requireNonEmpty(input.os, 'os');
    const arch = requireNonEmpty(input.arch, 'arch');
    const runtimes = normalizeRuntimes(input.runtimes);
    const status = normalizeNodeStatus(input.status, 'online');
    const placement = normalizePlacement(input.placement, 'server');
    const capabilities = input.capabilities !== undefined ? normalizeCapabilities(input.capabilities) : [];
    const transportMode = normalizeTransportMode(input.transportMode, 'local-fs');
    const ownerConnId = status === 'offline' ? null : optionalTrimmed(input.ownerConnId);
    const parsedDrainReason = normalizeDrainReason(input.drainReason);
    const drainReason = status === 'draining' ? parsedDrainReason : null;
    const appVersion = optionalTrimmed(input.appVersion);
    const nodeSha = optionalTrimmed(input.nodeSha);
    const parsedManifest = input.capabilityManifest !== undefined
      ? normalizeCapabilityManifest(input.capabilityManifest)
      : undefined;
    const explicitManifestRev = input.manifestRev !== undefined
      ? normalizeManifestRev(input.manifestRev)
      : undefined;

    this.db.inTransaction(() => {
      const existing = this.stmts.selectNode.get(nodeId) as NodeDbRow | undefined;
      const manifestJson = parsedManifest !== undefined
        ? parsedManifest.json
        : (existing?.capability_manifest_json ?? null);
      const manifestRev = explicitManifestRev !== undefined
        ? explicitManifestRev
        : Number(existing?.manifest_rev ?? 0);

      this.stmts.upsertNode.run(
        nodeId, osName, arch, status, JSON.stringify(runtimes), placement, JSON.stringify(capabilities),
        transportMode, ownerConnId, manifestJson, manifestRev, drainReason, appVersion, nodeSha,
        status === 'offline' ? null : now, now, now,
      );
      this.db.appendSyncAction(
        'node',
        nodeId,
        'upsert',
        { nodeId, status, placement, transportMode, capabilities, manifestRev, drainReason, appVersion, nodeSha },
        now,
      );
      if (status === 'offline') {
        this.leases.transitionActiveLeasesToWaitingInTx(nodeId, now);
      }
    });
    this.scheduleSyncReapTimer(tx);
    return { ok: true, node: toNodeRecord(this.stmts.selectNode.get(nodeId) as NodeDbRow | undefined) };
  }

  heartbeatNode(
    input: {
      nodeId: string; runtimes?: NodeRuntimeCapability[]; status?: NodeStatus;
      capabilities?: readonly string[]; capabilityManifest?: Record<string, unknown> | null;
      manifestRev?: number; ownerConnId?: string | null; drainReason?: string | null;
    },
    now: number = Date.now(),
    tx?: GroupCommitTx,
  ): NodeHeartbeatResponse {
    assertNoForbiddenControlPlaneFields(input, 'node.heartbeat');
    const nodeId = requireNonEmpty(input.nodeId, 'nodeId');
    const incomingOwnerConnId = optionalTrimmed(input.ownerConnId);
    const parsedStatus = input.status !== undefined ? normalizeNodeStatus(input.status) : undefined;
    const parsedRuntimesJson = input.runtimes !== undefined ? JSON.stringify(normalizeRuntimes(input.runtimes)) : undefined;
    const parsedCapabilitiesJson = input.capabilities !== undefined ? JSON.stringify(normalizeCapabilities(input.capabilities)) : undefined;
    const parsedManifest = input.capabilityManifest !== undefined ? normalizeCapabilityManifest(input.capabilityManifest) : undefined;
    const parsedManifestRev = input.manifestRev !== undefined ? normalizeManifestRev(input.manifestRev) : undefined;
    const parsedDrainReason = input.drainReason !== undefined ? normalizeDrainReason(input.drainReason) : undefined;

    const res = this.db.inTransaction((): NodeHeartbeatResponse => {
      const existing = this.stmts.selectNode.get(nodeId) as NodeDbRow | undefined;
      if (!existing) return { ok: false, reason: 'node_not_found' };
      // Never silently resurrect an offline node via heartbeat; reconnect requires registerNode.
      if (existing.status === 'offline') {
        return { ok: false, reason: 'node_offline' };
      }
      // Strict owner_conn_id fence — omitting or passing empty ownerConnId cannot bypass an active owner_conn_id.
      if (existing.owner_conn_id && incomingOwnerConnId !== existing.owner_conn_id) {
        return { ok: false, reason: 'stale_owner_conn' };
      }

      const nextStatus = parsedStatus !== undefined ? parsedStatus : existing.status;
      const nextRuntimesJson = parsedRuntimesJson !== undefined ? parsedRuntimesJson : existing.runtimes_json;
      const nextCapabilitiesJson = parsedCapabilitiesJson !== undefined ? parsedCapabilitiesJson : (existing.capabilities_json ?? '[]');
      const nextManifestJson = parsedManifest !== undefined ? parsedManifest.json : (existing.capability_manifest_json ?? null);
      const nextManifestRev = parsedManifestRev !== undefined ? parsedManifestRev : Number(existing.manifest_rev ?? 0);
      const nextOwnerConnId = nextStatus === 'offline' ? null : (existing.owner_conn_id ?? null);
      const nextConnectedAt = nextStatus === 'offline' ? null : (existing.connected_at ?? now);
      const nextDrainReason =
        nextStatus === 'draining'
          ? (parsedDrainReason !== undefined ? parsedDrainReason : (existing.drain_reason ?? null))
          : null;
      const stateChanged =
        nextStatus !== existing.status ||
        nextCapabilitiesJson !== (existing.capabilities_json ?? '[]') ||
        nextManifestJson !== (existing.capability_manifest_json ?? null) ||
        nextManifestRev !== Number(existing.manifest_rev ?? 0) ||
        nextDrainReason !== (existing.drain_reason ?? null);

      this.stmts.updateNodeHeartbeat.run(
        nextStatus, nextRuntimesJson, nextCapabilitiesJson, nextManifestJson,
        nextManifestRev, nextOwnerConnId, nextConnectedAt, nextDrainReason,
        now, now, nodeId,
      );
      if (stateChanged) {
        this.db.appendSyncAction(
          'node',
          nodeId,
          'upsert',
          { nodeId, status: nextStatus, manifestRev: nextManifestRev, drainReason: nextDrainReason },
          now,
        );
      }
      if (nextStatus === 'offline') {
        this.leases.transitionActiveLeasesToWaitingInTx(nodeId, now);
      }
      return { ok: true, node: toNodeRecord(this.stmts.selectNode.get(nodeId) as NodeDbRow | undefined) };
    });
    if (res.ok) this.scheduleSyncReapTimer(tx);
    return res;
  }

  disconnectNode(
    nodeIdRaw: string,
    opts: { markLeasesWaiting?: boolean; ownerConnId?: string | null; fastRelease?: boolean; closeReason?: string } = {},
    now: number = Date.now(),
    tx?: GroupCommitTx,
  ): NodeDisconnectResponse {
    assertNoForbiddenControlPlaneFields(opts, 'node.disconnect');
    const nodeId = requireNonEmpty(nodeIdRaw, 'nodeId');
    const incomingOwnerConnId = optionalTrimmed(opts.ownerConnId);
    const fastRelease = opts.fastRelease === true;
    const markLeasesWaiting = opts.markLeasesWaiting !== false;
    const closeReason = optionalTrimmed(opts.closeReason);

    const res = this.db.inTransaction((): NodeDisconnectResponse => {
      const existing = this.stmts.selectNode.get(nodeId) as NodeDbRow | undefined;
      if (incomingOwnerConnId && existing?.owner_conn_id && existing.owner_conn_id !== incomingOwnerConnId) {
        return { ok: false, reason: 'stale_owner_conn' };
      }
      const releasedLeaseIds = fastRelease ? this.leases.releaseLiveLeasesForNodeInTx(nodeId, now) : [];
      const waitingLeaseIds = !fastRelease && markLeasesWaiting
        ? this.leases.transitionActiveLeasesToWaitingInTx(nodeId, now)
        : [];
      if (!existing) return { ok: true, node: null, waitingLeaseIds, releasedLeaseIds };
      this.stmts.markNodeOffline.run(now, nodeId);
      this.db.appendSyncAction(
        'node',
        nodeId,
        'upsert',
        { nodeId, status: 'offline', drainReason: null, ...(closeReason ? { closeReason } : {}), fastRelease },
        now,
      );
      return {
        ok: true,
        node: toNodeRecord(this.stmts.selectNode.get(nodeId) as NodeDbRow | undefined),
        waitingLeaseIds,
        releasedLeaseIds,
      };
    });
    this.scheduleSyncReapTimer(tx);
    return res;
  }

  deleteOfflineNode(
    nodeIdRaw: string,
    now: number = Date.now(),
    tx?: GroupCommitTx,
  ): { ok: true; deleted: boolean } | { ok: false; reason: 'node_active' | 'active_leases' } {
    const nodeId = requireNonEmpty(nodeIdRaw, 'nodeId');
    const res = this.db.inTransaction(
      (): { ok: true; deleted: boolean } | { ok: false; reason: 'node_active' | 'active_leases' } => {
        const existing = this.stmts.selectNode.get(nodeId) as NodeDbRow | undefined;
        if (existing && existing.status !== 'offline') {
          return { ok: false, reason: 'node_active' };
        }
        if (this.leases.listWorktreeLeases({ nodeId, activeOnly: true }).leases.length > 0) {
          return { ok: false, reason: 'active_leases' };
        }
        if (!existing) {
          return { ok: true, deleted: false };
        }
        const del = this.stmts.deleteNode.run(nodeId);
        const deleted = Number(del.changes) === 1;
        if (deleted) {
          this.db.appendSyncAction('node', nodeId, 'delete', { nodeId }, now);
        }
        return { ok: true, deleted };
      },
    );
    if (res.ok && res.deleted) this.scheduleSyncReapTimer(tx);
    return res;
  }

  listNodes(filter: { status?: NodeStatus } = {}): NodeListResponse {
    assertNoForbiddenControlPlaneFields(filter, 'node.list');
    const rows = filter.status !== undefined
      ? (this.stmts.selectNodesByStatus.all(normalizeNodeStatus(filter.status)) as unknown as NodeDbRow[])
      : (this.stmts.selectAllNodes.all() as unknown as NodeDbRow[]);
    return { nodes: rows.map(toNodeRecord), summary: this.getSummary() };
  }

  reapStaleNodes(now: number = Date.now(), staleMs: number = this.staleNodeMs): { offlineNodeIds: string[]; waitingLeaseIds: string[] } {
    const cutoff = now - Math.max(1, Math.floor(staleMs));
    return this.db.inTransaction(() => {
      const staleRows = this.stmts.selectStaleNodes.all(cutoff) as Array<{ node_id: string }>;
      const offlineNodeIds: string[] = [];
      const waitingLeaseIds: string[] = [];
      for (const { node_id: nodeId } of staleRows) {
        this.stmts.markNodeOffline.run(now, nodeId);
        this.db.appendSyncAction(
          'node',
          nodeId,
          'upsert',
          { nodeId, status: 'offline', drainReason: null, reason: 'stale_reaped' },
          now,
        );
        offlineNodeIds.push(nodeId);
        const transitioned = this.leases.transitionActiveLeasesToWaitingInTx(nodeId, now);
        for (const leaseId of transitioned) waitingLeaseIds.push(leaseId);
      }
      return { offlineNodeIds, waitingLeaseIds };
    });
  }

  acquireWorktreeLease(
    input: {
      leaseId?: string; nodeId: string; actorId: string; turnId?: string | null;
      worktreePath: string; branch?: string | null; ttlMs?: number; remote?: boolean;
    },
    now: number = Date.now(),
    tx?: GroupCommitTx,
  ): WorktreeLeaseAcquireResponse {
    const res = this.leases.acquireWorktreeLease(input, now);
    this.scheduleSyncReapTimer(tx);
    return res;
  }

  heartbeatWorktreeLease(
    input: { leaseId: string; leaseEpoch?: number; ttlMs?: number },
    now: number = Date.now(),
    tx?: GroupCommitTx,
  ): WorktreeLeaseHeartbeatResponse {
    const res = this.leases.heartbeatWorktreeLease(input, now);
    this.scheduleSyncReapTimer(tx);
    return res;
  }

  releaseWorktreeLease(
    input: { leaseId: string; leaseEpoch?: number },
    now: number = Date.now(),
    tx?: GroupCommitTx,
  ): WorktreeLeaseReleaseResponse {
    const res = this.leases.releaseWorktreeLease(input, now);
    this.scheduleSyncReapTimer(tx);
    return res;
  }

  markWorktreeLeasesWaitingNode(
    input: { nodeId?: string; leaseId?: string },
    now: number = Date.now(),
    tx?: GroupCommitTx,
  ): WorktreeLeaseMarkWaitingNodeResponse {
    const res = this.leases.markWorktreeLeasesWaitingNode(input, now);
    this.scheduleSyncReapTimer(tx);
    return res;
  }

  reconcileNodeWorktreeLeases(
    nodeIdRaw: string,
    reported:
      | readonly string[]
      | readonly ActiveWorktreeLeaseToken[]
      | { activeLeases?: readonly ActiveWorktreeLeaseToken[]; activeTurnIds?: readonly string[] },
    now: number = Date.now(),
    tx?: GroupCommitTx,
  ): WorktreeLeaseReconcileNodeResponse {
    const res = this.leases.reconcileNodeWorktreeLeases(nodeIdRaw, reported, now);
    this.scheduleSyncReapTimer(tx);
    return res;
  }

  listWorktreeLeases(
    filter: { nodeId?: string; actorId?: string; status?: WorktreeLeaseStatus; activeOnly?: boolean } = {},
  ): WorktreeLeaseListResponse {
    return this.leases.listWorktreeLeases(filter);
  }

  reapExpiredWorktreeLeases(now: number = Date.now()): { expiredLeaseIds: string[] } {
    return this.leases.reapExpiredWorktreeLeases(now);
  }

  getSummary(): NodeRegistrySummary {
    const nRow = this.stmts.countNodes.get() as { total: number | null; online: number | null; draining: number | null };
    const lCounts = this.leases.countLeases();
    return {
      totalNodes: Number(nRow.total ?? 0),
      onlineNodes: Number(nRow.online ?? 0),
      drainingNodes: Number(nRow.draining ?? 0),
      activeWorktreeLeases: lCounts.active,
      waitingNodeLeases: lCounts.waiting,
    };
  }
}
