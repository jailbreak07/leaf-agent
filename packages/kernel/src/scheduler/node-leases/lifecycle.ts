import crypto from 'node:crypto';
import fs from 'node:fs';
import type {
  WorktreeLeaseAcquireResponse,
  WorktreeLeaseHeartbeatResponse,
  WorktreeLeaseListResponse,
  WorktreeLeaseMarkWaitingNodeResponse,
  WorktreeLeaseRecord,
  WorktreeLeaseReleaseResponse,
  WorktreeLeaseStatus,
} from '../../protocol/node-types.ts';
import {
  VALID_LEASE_STATUS,
  assertNoForbiddenControlPlaneFields,
  badRequest,
  normalizeWorktreePath,
  optionalTrimmed,
  requireNonEmpty,
  toLeaseRecord,
  validateOptionalLeaseEpoch,
  type NodeDbRow,
  type WorktreeLeaseDbRow,
} from '../node-registry-helpers.ts';
import {
  expireExpiredLeasesByNodeInTx,
  expireExpiredLeasesByPathInTx,
  expireLeaseRowInTx,
  resolveLeaseTtlMs,
  type ExpiredLeaseRow,
  type LeaseStoreContext,
} from './statements.ts';

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:\\/;

function isHostAbsolutePath(normalized: string): boolean {
  if (process.platform === 'win32') {
    return WINDOWS_DRIVE_PATH_RE.test(normalized) || normalized.startsWith('\\\\');
  }
  return normalized.startsWith('/');
}

export function transitionActiveLeasesToWaitingInTx(
  ctx: LeaseStoreContext,
  nodeId: string,
  now: number,
): string[] {
  expireExpiredLeasesByNodeInTx(ctx, nodeId, now);
  const activeLeases = ctx.stmts.selectActiveLeasesByNode.all(nodeId, now) as unknown as WorktreeLeaseDbRow[];
  if (activeLeases.length === 0) return [];
  const graceUntil = now + ctx.waitingNodeGraceMs;
  ctx.stmts.markNodeLeasesWaiting.run(graceUntil, nodeId, now);
  const ids: string[] = [];
  for (const r of activeLeases) {
    ids.push(r.lease_id);
    ctx.db.appendSyncAction(
      'worktree_lease',
      r.lease_id,
      'upsert',
      { leaseId: r.lease_id, nodeId, status: 'waiting_node', expiresAt: Math.max(Number(r.expires_at), graceUntil) },
      now,
    );
  }
  return ids;
}

export function releaseLiveLeasesForNodeInTx(
  ctx: LeaseStoreContext,
  nodeId: string,
  now: number,
  reason = 'fast_release',
): string[] {
  expireExpiredLeasesByNodeInTx(ctx, nodeId, now);
  const liveLeases = ctx.stmts.selectLiveLeasesByNode.all(nodeId) as unknown as WorktreeLeaseDbRow[];
  if (liveLeases.length === 0) return [];
  const releasedIds: string[] = [];
  for (const r of liveLeases) {
    ctx.stmts.releaseLease.run(now, r.lease_id);
    releasedIds.push(r.lease_id);
    ctx.db.appendSyncAction(
      'worktree_lease',
      r.lease_id,
      'upsert',
      {
        leaseId: r.lease_id,
        nodeId,
        actorId: r.actor_id,
        ...(r.turn_id ? { turnId: r.turn_id } : {}),
        leaseEpoch: Number(r.lease_epoch),
        worktreePath: r.worktree_path,
        status: 'released',
        reason,
      },
      now,
    );
  }
  return releasedIds;
}

export function acquireWorktreeLease(
  ctx: LeaseStoreContext,
  input: {
    leaseId?: string;
    nodeId: string;
    actorId: string;
    turnId?: string | null;
    worktreePath: string;
    branch?: string | null;
    ttlMs?: number;
    remote?: boolean;
  },
  now: number,
): WorktreeLeaseAcquireResponse {
  assertNoForbiddenControlPlaneFields(input, 'worktree_lease.acquire');
  ctx.maybeCompensateSystemWake(now);
  const nodeId = requireNonEmpty(input.nodeId, 'nodeId');
  const actorId = requireNonEmpty(input.actorId, 'actorId');
  const preNodeRow = ctx.stmts.selectNode.get(nodeId) as NodeDbRow | undefined;
  const isRemote =
    input.remote ??
    (preNodeRow !== undefined && (preNodeRow.transport_mode !== 'local-fs' || preNodeRow.os !== process.platform));
  const normalizedPath = normalizeWorktreePath(input.worktreePath, { remote: isRemote });
  let worktreePath = normalizedPath;
  let hostCanonicalFallback: string | null = null;
  if (isRemote && isHostAbsolutePath(normalizedPath)) {
    try {
      if (fs.existsSync(normalizedPath)) {
        worktreePath = normalizeWorktreePath(normalizedPath, { remote: false });
      } else {
        const hostCandidate = normalizeWorktreePath(normalizedPath, { remote: false });
        if (hostCandidate !== normalizedPath) {
          hostCanonicalFallback = hostCandidate;
        }
      }
    } catch {
      // Best-effort canonicalization: preserve normalized lexical path for remote-only paths.
    }
  }
  const turnId = optionalTrimmed(input.turnId);
  const branch = optionalTrimmed(input.branch);
  const ttlMs = resolveLeaseTtlMs(input.ttlMs, ctx.defaultLeaseTtlMs, ctx.maxLeaseTtlMs);
  const expiresAt = now + ttlMs;
  const requestedLeaseId = optionalTrimmed(input.leaseId) ?? undefined;

  return ctx.db.inTransaction((): WorktreeLeaseAcquireResponse => {
    // target node liveness guard: reject offline/draining nodes and unknown non-local nodes.
    const nodeRow = ctx.stmts.selectNode.get(nodeId) as NodeDbRow | undefined;
    if (!nodeRow) {
      if (nodeId !== ctx.localNodeId) {
        return { ok: false, reason: 'node_not_found', nodeId };
      }
    } else if (nodeRow.status === 'offline' || nodeRow.status === 'draining') {
      return { ok: false, reason: 'node_not_online', nodeId, nodeStatus: nodeRow.status };
    }

    let resolvedPath = worktreePath;
    if (hostCanonicalFallback !== null) {
      const fallbackEpoch = Number(
        (ctx.stmts.selectMaxEpochByPath.get(hostCanonicalFallback) as { max_epoch: number }).max_epoch,
      );
      if (fallbackEpoch > 0) {
        resolvedPath = hostCanonicalFallback;
      }
    }

    // Inline-expire any stale leases on this host worktreePath across all nodes before checking lock holders or inserting
    expireExpiredLeasesByPathInTx(ctx, resolvedPath, now);
    const existing = ctx.stmts.selectActiveLeaseByPath.get(resolvedPath) as WorktreeLeaseDbRow | undefined;
    const maxEpoch = Number(
      (ctx.stmts.selectMaxEpochByPath.get(resolvedPath) as { max_epoch: number }).max_epoch,
    );

    if (existing) {
      // Local runners share a node ID and claim the worktree before turn.acquire.
      // Even the same actor can be a different contender. Only heartbeat may renew this lease.
      if (nodeId === ctx.localNodeId || existing.actor_id !== actorId || existing.node_id !== nodeId) {
        return { ok: false, reason: 'worktree_locked', holderLeaseId: existing.lease_id, holderNodeId: existing.node_id };
      }
      const nextEpoch = Math.max(Number(existing.lease_epoch), maxEpoch) + 1;
      const nextBranch = input.branch !== undefined ? branch : existing.branch;
      if (!requestedLeaseId || requestedLeaseId === existing.lease_id) {
        ctx.stmts.updateReacquiredLease.run(nodeId, turnId, nextBranch, nextEpoch, now, expiresAt, existing.lease_id);
        const lease = toLeaseRecord(ctx.stmts.selectLease.get(existing.lease_id) as WorktreeLeaseDbRow | undefined);
        ctx.db.appendSyncAction('worktree_lease', lease.leaseId, 'upsert', { leaseId: lease.leaseId, nodeId, actorId, worktreePath: resolvedPath, leaseEpoch: lease.leaseEpoch, status: lease.status }, now);
        return { ok: true, lease, reacquired: true };
      }
      if (ctx.stmts.selectLease.get(requestedLeaseId)) {
        return { ok: false, reason: 'lease_conflict', leaseId: requestedLeaseId };
      }
      ctx.stmts.releaseLease.run(now, existing.lease_id);
      ctx.stmts.insertLease.run(requestedLeaseId, nodeId, actorId, turnId, resolvedPath, nextBranch, nextEpoch, now, now, expiresAt);
      const lease = toLeaseRecord(ctx.stmts.selectLease.get(requestedLeaseId) as WorktreeLeaseDbRow | undefined);
      ctx.db.appendSyncAction('worktree_lease', lease.leaseId, 'upsert', { leaseId: lease.leaseId, nodeId, actorId, worktreePath: resolvedPath, leaseEpoch: lease.leaseEpoch, status: lease.status }, now);
      return { ok: true, lease, reacquired: true };
    }

    if (requestedLeaseId && ctx.stmts.selectLease.get(requestedLeaseId)) {
      return { ok: false, reason: 'lease_conflict', leaseId: requestedLeaseId };
    }
    const leaseId = requestedLeaseId ?? `wl-${crypto.randomUUID()}`;
    ctx.stmts.insertLease.run(leaseId, nodeId, actorId, turnId, resolvedPath, branch, maxEpoch + 1, now, now, expiresAt);
    const lease = toLeaseRecord(ctx.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined);
    ctx.db.appendSyncAction('worktree_lease', lease.leaseId, 'upsert', { leaseId: lease.leaseId, nodeId, actorId, worktreePath: resolvedPath, leaseEpoch: lease.leaseEpoch, status: lease.status }, now);
    return { ok: true, lease, reacquired: false };
  });
}

export function heartbeatWorktreeLease(
  ctx: LeaseStoreContext,
  input: { leaseId: string; leaseEpoch?: number; ttlMs?: number },
  now: number,
): WorktreeLeaseHeartbeatResponse {
  assertNoForbiddenControlPlaneFields(input, 'worktree_lease.heartbeat');
  ctx.maybeCompensateSystemWake(now);
  const leaseId = requireNonEmpty(input.leaseId, 'leaseId');
  const leaseEpoch = validateOptionalLeaseEpoch(input.leaseEpoch);
  const ttlMs = resolveLeaseTtlMs(input.ttlMs, ctx.defaultLeaseTtlMs, ctx.maxLeaseTtlMs);
  return ctx.db.inTransaction((): WorktreeLeaseHeartbeatResponse => {
    const row = ctx.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined;
    if (!row) return { ok: false, reason: 'lease_not_found' };
    if (row.status !== 'active' && row.status !== 'waiting_node') return { ok: false, reason: 'lease_not_active' };
    if (Number(row.expires_at) <= now) {
      expireLeaseRowInTx(ctx, row, now);
      return { ok: false, reason: 'lease_not_active' };
    }
    if (leaseEpoch !== undefined && Number(row.lease_epoch) !== leaseEpoch) return { ok: false, reason: 'stale_epoch' };
    ctx.stmts.heartbeatLease.run(now, now + ttlMs, leaseId);
    return { ok: true, lease: toLeaseRecord(ctx.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined) };
  });
}

export function releaseWorktreeLease(
  ctx: LeaseStoreContext,
  input: { leaseId: string; leaseEpoch?: number },
  now: number,
): WorktreeLeaseReleaseResponse {
  assertNoForbiddenControlPlaneFields(input, 'worktree_lease.release');
  const leaseId = requireNonEmpty(input.leaseId, 'leaseId');
  const leaseEpoch = validateOptionalLeaseEpoch(input.leaseEpoch);
  return ctx.db.inTransaction((): WorktreeLeaseReleaseResponse => {
    const row = ctx.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined;
    if (!row) return { ok: true, released: false, lease: null };
    if (leaseEpoch !== undefined && Number(row.lease_epoch) !== leaseEpoch) {
      return { ok: false, reason: 'stale_epoch', lease: toLeaseRecord(row) };
    }
    if (row.status === 'released' || row.status === 'expired') return { ok: true, released: false, lease: toLeaseRecord(row) };
    ctx.stmts.releaseLease.run(now, leaseId);
    const updated = toLeaseRecord(ctx.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined);
    ctx.db.appendSyncAction(
      'worktree_lease',
      leaseId,
      'upsert',
      {
        leaseId,
        nodeId: updated.nodeId,
        actorId: updated.actorId,
        ...(updated.turnId ? { turnId: updated.turnId } : {}),
        leaseEpoch: updated.leaseEpoch,
        worktreePath: updated.worktreePath,
        status: 'released',
      },
      now,
    );
    return { ok: true, released: true, lease: updated };
  });
}

export function markWorktreeLeasesWaitingNode(
  ctx: LeaseStoreContext,
  input: { nodeId?: string; leaseId?: string },
  now: number,
): WorktreeLeaseMarkWaitingNodeResponse {
  assertNoForbiddenControlPlaneFields(input, 'worktree_lease.mark_waiting_node');
  ctx.maybeCompensateSystemWake(now);
  const nodeId = optionalTrimmed(input.nodeId);
  const leaseId = optionalTrimmed(input.leaseId);
  if (!nodeId && !leaseId) throw badRequest('worktree_lease.mark_waiting_node requires nodeId or leaseId');
  return ctx.db.inTransaction((): WorktreeLeaseMarkWaitingNodeResponse => {
    const updatedLeaseIds: string[] = [];
    const leases: WorktreeLeaseRecord[] = [];
    if (leaseId) {
      const row = ctx.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined;
      if (row && row.status === 'active' && (!nodeId || row.node_id === nodeId)) {
        if (Number(row.expires_at) <= now) {
          expireLeaseRowInTx(ctx, row, now);
        } else {
          const graceUntil = now + ctx.waitingNodeGraceMs;
          ctx.stmts.markSingleLeaseWaiting.run(graceUntil, leaseId, now);
          const rec = toLeaseRecord(ctx.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined);
          updatedLeaseIds.push(leaseId);
          leases.push(rec);
          ctx.db.appendSyncAction('worktree_lease', leaseId, 'upsert', { leaseId, nodeId: rec.nodeId, status: 'waiting_node', expiresAt: rec.expiresAt }, now);
        }
      }
    } else if (nodeId) {
      const ids = transitionActiveLeasesToWaitingInTx(ctx, nodeId, now);
      for (const id of ids) {
        updatedLeaseIds.push(id);
        leases.push(toLeaseRecord(ctx.stmts.selectLease.get(id) as WorktreeLeaseDbRow | undefined));
      }
    }
    return { ok: true, updatedLeaseIds, leases };
  });
}

export function listWorktreeLeases(
  ctx: LeaseStoreContext,
  filter: { nodeId?: string; actorId?: string; status?: WorktreeLeaseStatus; activeOnly?: boolean } = {},
): WorktreeLeaseListResponse {
  assertNoForbiddenControlPlaneFields(filter, 'worktree_lease.list');
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.nodeId !== undefined) { clauses.push('node_id = ?'); params.push(requireNonEmpty(filter.nodeId, 'nodeId')); }
  if (filter.actorId !== undefined) { clauses.push('actor_id = ?'); params.push(requireNonEmpty(filter.actorId, 'actorId')); }
  if (filter.status !== undefined) {
    if (!VALID_LEASE_STATUS.has(filter.status)) throw badRequest(`Invalid worktree lease status: ${String(filter.status)}`);
    clauses.push('status = ?');
    params.push(filter.status);
  } else if (filter.activeOnly) {
    clauses.push(`status IN ('active', 'waiting_node')`);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = ctx.db.raw
    .prepare(`SELECT * FROM worktree_leases ${whereSql} ORDER BY acquired_at DESC, lease_id ASC`)
    .all(...params) as unknown as WorktreeLeaseDbRow[];
  return { leases: rows.map(toLeaseRecord) };
}

export function reapExpiredWorktreeLeases(
  ctx: LeaseStoreContext,
  now: number,
): { expiredLeaseIds: string[] } {
  ctx.maybeCompensateSystemWake(now);
  return ctx.db.inTransaction(() => {
    const rows = ctx.stmts.selectExpiredLeases.all(now) as ExpiredLeaseRow[];
    const expiredLeaseIds: string[] = [];
    for (const row of rows) {
      expireLeaseRowInTx(ctx, row, now);
      expiredLeaseIds.push(row.lease_id);
    }
    return { expiredLeaseIds };
  });
}

export function countWorktreeLeases(ctx: LeaseStoreContext): { active: number; waiting: number } {
  const lRow = ctx.stmts.countLeases.get() as { active: number | null; waiting: number | null };
  return {
    active: Number(lRow.active ?? 0),
    waiting: Number(lRow.waiting ?? 0),
  };
}
