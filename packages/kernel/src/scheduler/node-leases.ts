// Cohesive SQLite control-plane worktree lease store extracted from NodeRegistry.

import crypto from 'node:crypto';
import fs from 'node:fs';
import type {
  ActiveWorktreeLeaseToken,
  WorktreeLeaseAcquireResponse,
  WorktreeLeaseHeartbeatResponse,
  WorktreeLeaseListResponse,
  WorktreeLeaseMarkWaitingNodeResponse,
  WorktreeLeaseReconcileDirective,
  WorktreeLeaseReconcileNodeResponse,
  WorktreeLeaseRecord,
  WorktreeLeaseReleaseResponse,
  WorktreeLeaseStatus,
} from '../protocol/node-types.ts';
import type { KernelDb } from '../store/db.ts';
import { findRecoverableKernelRestartRemoteAttemptInDb } from './turn-attempts.ts';
import {
  VALID_LEASE_STATUS,
  assertNoForbiddenControlPlaneFields,
  badRequest,
  normalizeWorktreePath,
  optionalTrimmed,
  parseReconcileReported,
  requireNonEmpty,
  toLeaseRecord,
  validateOptionalLeaseEpoch,
  type NodeDbRow,
  type WorktreeLeaseDbRow,
} from './node-registry-helpers.ts';

export const DEFAULT_LOCAL_NODE_ID = 'local';
export const DEFAULT_WORKTREE_LEASE_TTL_MS = 120_000;
export const MIN_WORKTREE_LEASE_TTL_MS = 1_000;
export const MAX_WORKTREE_LEASE_TTL_MS = 86_400_000;
export const DEFAULT_WAITING_NODE_GRACE_MS = 90_000;
export const DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS = 15_000;
const LIVE_WALL_CLOCK_TOLERANCE_MS = 5_000;
const NATIVE_DATE_NOW = Date.now;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:\\/;

function isHostAbsolutePath(normalized: string): boolean {
  if (process.platform === 'win32') {
    return WINDOWS_DRIVE_PATH_RE.test(normalized) || normalized.startsWith('\\\\');
  }
  return normalized.startsWith('/');
}

function prepareLeaseStatements(db: KernelDb) {
  const p = (sql: string) => db.raw.prepare(sql);
  return {
    selectNode: p(`SELECT * FROM nodes WHERE node_id = ?`),
    selectLease: p(`SELECT * FROM worktree_leases WHERE lease_id = ?`),
    selectActiveLeaseByPath: p(
      `SELECT * FROM worktree_leases WHERE worktree_path = ? AND status IN ('active', 'waiting_node')
       ORDER BY lease_epoch DESC, acquired_at DESC LIMIT 1`,
    ),
    selectMaxEpochByPath: p(
      `SELECT COALESCE(MAX(lease_epoch), 0) AS max_epoch FROM worktree_leases WHERE worktree_path = ?`,
    ),
    insertLease: p(
      `INSERT INTO worktree_leases (lease_id, node_id, actor_id, turn_id, worktree_path, branch,
         lease_epoch, status, acquired_at, heartbeat_at, expires_at, released_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL)`,
    ),
    updateReacquiredLease: p(
      `UPDATE worktree_leases SET node_id=?, turn_id=?, branch=?, lease_epoch=?,
         status='active', heartbeat_at=?, expires_at=?, released_at=NULL WHERE lease_id=?`,
    ),
    heartbeatLease: p(`UPDATE worktree_leases SET status = 'active', heartbeat_at = ?, expires_at = ? WHERE lease_id = ?`),
    reviveCompletingLease: p(
      `UPDATE worktree_leases SET status = 'active', heartbeat_at = ?, expires_at = ?, released_at = NULL WHERE lease_id = ?`,
    ),
    releaseLease: p(`UPDATE worktree_leases SET status = 'released', released_at = ? WHERE lease_id = ?`),
    selectActiveLeasesByNode: p(
      `SELECT * FROM worktree_leases WHERE node_id = ? AND status = 'active' AND expires_at > ? ORDER BY acquired_at ASC, lease_id ASC`,
    ),
    selectLiveLeasesByNode: p(
      `SELECT * FROM worktree_leases WHERE node_id = ? AND status IN ('active', 'waiting_node') ORDER BY acquired_at ASC, lease_id ASC`,
    ),
    selectExpiredLeasesByNode: p(
      `SELECT lease_id, node_id, actor_id, turn_id, lease_epoch, worktree_path
       FROM worktree_leases
       WHERE node_id = ? AND status IN ('active', 'waiting_node') AND expires_at <= ?`,
    ),
    selectExpiredLeasesByPath: p(
      `SELECT lease_id, node_id, actor_id, turn_id, lease_epoch, worktree_path
       FROM worktree_leases
       WHERE worktree_path = ? AND status IN ('active', 'waiting_node') AND expires_at <= ?`,
    ),
    selectAnyWorktreeLeaseByTurn: p(
      `SELECT 1 AS found FROM worktree_leases WHERE turn_id = ? LIMIT 1`,
    ),
    selectLatestWorktreeLeaseByTurn: p(
      `SELECT * FROM worktree_leases WHERE turn_id = ? ORDER BY lease_epoch DESC, acquired_at DESC LIMIT 1`,
    ),
    selectWakeExtendableLeases: p(
      `SELECT * FROM worktree_leases WHERE status IN ('active', 'waiting_node') AND expires_at > ? ORDER BY acquired_at ASC, lease_id ASC`,
    ),
    extendLeaseExpiry: p(
      `UPDATE worktree_leases SET expires_at = ? WHERE lease_id = ? AND status IN ('active', 'waiting_node')`,
    ),
    selectLatestTurnAttemptByTurn: p(
      `SELECT status FROM turn_attempts WHERE turn_id = ? AND remote_node_id = ? ORDER BY lease_epoch DESC LIMIT 1`,
    ),
    selectLatestLocalTurnAttemptByTurn: p(
      `SELECT status, remote_node_id FROM turn_attempts WHERE turn_id = ? ORDER BY lease_epoch DESC LIMIT 1`,
    ),
    markNodeLeasesWaiting: p(
      `UPDATE worktree_leases SET status = 'waiting_node', expires_at = MAX(expires_at, ?)
       WHERE node_id = ? AND status = 'active' AND expires_at > ?`,
    ),
    markSingleLeaseWaiting: p(
      `UPDATE worktree_leases SET status = 'waiting_node', expires_at = MAX(expires_at, ?)
       WHERE lease_id = ? AND status = 'active' AND expires_at > ?`,
    ),
    selectExpiredLeases: p(
      `SELECT lease_id, node_id, actor_id, turn_id, lease_epoch, worktree_path
       FROM worktree_leases
       WHERE status IN ('active', 'waiting_node') AND expires_at <= ?
       ORDER BY expires_at ASC, lease_id ASC`,
    ),
    expireLease: p(`UPDATE worktree_leases SET status = 'expired', released_at = COALESCE(released_at, ?) WHERE lease_id = ?`),
    countLeases: p(`SELECT SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN status='waiting_node' THEN 1 ELSE 0 END) AS waiting FROM worktree_leases WHERE status IN ('active', 'waiting_node')`),
  };
}

export interface WorktreeLeaseStoreOptions {
  localNodeId: string;
  defaultLeaseTtlMs: number;
  maxLeaseTtlMs: number;
  waitingNodeGraceMs: number;
}

export class WorktreeLeaseStore {
  private readonly db: KernelDb;
  private readonly stmts: ReturnType<typeof prepareLeaseStatements>;
  private readonly localNodeId: string;
  private readonly defaultLeaseTtlMs: number;
  private readonly maxLeaseTtlMs: number;
  private readonly waitingNodeGraceMs: number;
  private lastLiveWallClockAt: number | null = null;
  private lastLiveMonotonicNs: bigint | null = null;

  constructor(db: KernelDb, opts: WorktreeLeaseStoreOptions) {
    this.db = db;
    this.stmts = prepareLeaseStatements(db);
    this.localNodeId = opts.localNodeId;
    this.defaultLeaseTtlMs = opts.defaultLeaseTtlMs;
    this.maxLeaseTtlMs = opts.maxLeaseTtlMs;
    this.waitingNodeGraceMs = opts.waitingNodeGraceMs;
  }

  extendLeasesForSystemWake(
    sleepMs: number,
    now: number = Date.now(),
  ): { extendedLeaseIds: string[]; graceUntil: number } {
    const cleanSleepMs = Number.isFinite(sleepMs) ? Math.max(0, Math.floor(sleepMs)) : 0;
    const graceUntil = now + this.waitingNodeGraceMs;
    if (cleanSleepMs <= 0) {
      return { extendedLeaseIds: [], graceUntil };
    }
    return this.db.inTransaction(() => {
      const preSleepCutoff = now - cleanSleepMs;
      const candidates = this.stmts.selectWakeExtendableLeases.all(preSleepCutoff) as unknown as WorktreeLeaseDbRow[];
      const extendedLeaseIds: string[] = [];
      for (const row of candidates) {
        const currentExpiresAt = Number(row.expires_at);
        const nextExpiresAt = Math.min(
          now + this.maxLeaseTtlMs,
          Math.max(currentExpiresAt + cleanSleepMs, graceUntil),
        );
        if (nextExpiresAt <= currentExpiresAt) continue;
        this.stmts.extendLeaseExpiry.run(nextExpiresAt, row.lease_id);
        this.db.appendSyncAction(
          'worktree_lease',
          row.lease_id,
          'upsert',
          {
            leaseId: row.lease_id,
            nodeId: row.node_id,
            actorId: row.actor_id,
            ...(row.turn_id ? { turnId: row.turn_id } : {}),
            leaseEpoch: Number(row.lease_epoch),
            worktreePath: row.worktree_path,
            status: row.status,
            expiresAt: nextExpiresAt,
          },
          now,
        );
        extendedLeaseIds.push(row.lease_id);
      }
      return { extendedLeaseIds, graceUntil };
    });
  }

  private maybeCompensateSystemWake(now: number): number {
    if (Date.now !== NATIVE_DATE_NOW) return 0;
    const wallNow = NATIVE_DATE_NOW();
    if (!Number.isFinite(now) || Math.abs(now - wallNow) > LIVE_WALL_CLOCK_TOLERANCE_MS) {
      return 0;
    }
    const monoNow = process.hrtime.bigint();
    if (this.lastLiveWallClockAt !== null && this.lastLiveMonotonicNs !== null) {
      const wallDeltaMs = now - this.lastLiveWallClockAt;
      const monoDeltaMs = Math.max(0, Number(monoNow - this.lastLiveMonotonicNs) / 1_000_000);
      this.lastLiveWallClockAt = now;
      this.lastLiveMonotonicNs = monoNow;
      const sleepDeltaMs = Math.floor(wallDeltaMs - monoDeltaMs);
      if (sleepDeltaMs >= DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS) {
        this.extendLeasesForSystemWake(sleepDeltaMs, now);
        return sleepDeltaMs;
      }
      return 0;
    }
    this.lastLiveWallClockAt = now;
    this.lastLiveMonotonicNs = monoNow;
    return 0;
  }

  private resolveLeaseTtlMs(raw: unknown): number {
    if (raw === undefined) return this.defaultLeaseTtlMs;
    if (
      typeof raw !== 'number' ||
      !Number.isFinite(raw) ||
      !Number.isInteger(raw) ||
      raw < MIN_WORKTREE_LEASE_TTL_MS ||
      raw > this.maxLeaseTtlMs
    ) {
      throw badRequest(`ttlMs must be an integer in [${MIN_WORKTREE_LEASE_TTL_MS}, ${this.maxLeaseTtlMs}]`);
    }
    return raw;
  }

  private expireLeaseRowInTx(
    row: {
      lease_id: string;
      node_id: string;
      actor_id: string;
      turn_id: string | null;
      lease_epoch: number;
      worktree_path: string;
    },
    now: number,
  ): void {
    this.stmts.expireLease.run(now, row.lease_id);
    this.db.appendSyncAction(
      'worktree_lease',
      row.lease_id,
      'upsert',
      {
        leaseId: row.lease_id,
        nodeId: row.node_id,
        actorId: row.actor_id,
        ...(row.turn_id ? { turnId: row.turn_id } : {}),
        leaseEpoch: Number(row.lease_epoch),
        worktreePath: row.worktree_path,
        status: 'expired',
      },
      now,
    );
  }

  private expireExpiredLeasesByNodeInTx(nodeId: string, now: number): Set<string> {
    const expiredRows = this.stmts.selectExpiredLeasesByNode.all(nodeId, now) as Array<{
      lease_id: string;
      node_id: string;
      actor_id: string;
      turn_id: string | null;
      lease_epoch: number;
      worktree_path: string;
    }>;
    const expiredTurns = new Set<string>();
    for (const row of expiredRows) {
      this.expireLeaseRowInTx(row, now);
      if (row.turn_id) expiredTurns.add(row.turn_id);
    }
    return expiredTurns;
  }

  private expireExpiredLeasesByPathInTx(worktreePath: string, now: number): void {
    const expiredRows = this.stmts.selectExpiredLeasesByPath.all(worktreePath, now) as Array<{
      lease_id: string;
      node_id: string;
      actor_id: string;
      turn_id: string | null;
      lease_epoch: number;
      worktree_path: string;
    }>;
    for (const row of expiredRows) {
      this.expireLeaseRowInTx(row, now);
    }
  }

  transitionActiveLeasesToWaitingInTx(nodeId: string, now: number): string[] {
    this.expireExpiredLeasesByNodeInTx(nodeId, now);
    const activeLeases = this.stmts.selectActiveLeasesByNode.all(nodeId, now) as unknown as WorktreeLeaseDbRow[];
    if (activeLeases.length === 0) return [];
    const graceUntil = now + this.waitingNodeGraceMs;
    this.stmts.markNodeLeasesWaiting.run(graceUntil, nodeId, now);
    const ids: string[] = [];
    for (const r of activeLeases) {
      ids.push(r.lease_id);
      this.db.appendSyncAction(
        'worktree_lease',
        r.lease_id,
        'upsert',
        { leaseId: r.lease_id, nodeId, status: 'waiting_node', expiresAt: Math.max(Number(r.expires_at), graceUntil) },
        now,
      );
    }
    return ids;
  }

  releaseLiveLeasesForNodeInTx(nodeId: string, now: number, reason = 'fast_release'): string[] {
    this.expireExpiredLeasesByNodeInTx(nodeId, now);
    const liveLeases = this.stmts.selectLiveLeasesByNode.all(nodeId) as unknown as WorktreeLeaseDbRow[];
    if (liveLeases.length === 0) return [];
    const releasedIds: string[] = [];
    for (const r of liveLeases) {
      this.stmts.releaseLease.run(now, r.lease_id);
      releasedIds.push(r.lease_id);
      this.db.appendSyncAction(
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

  acquireWorktreeLease(
    input: {
      leaseId?: string; nodeId: string; actorId: string; turnId?: string | null;
      worktreePath: string; branch?: string | null; ttlMs?: number; remote?: boolean;
    },
    now: number = Date.now(),
  ): WorktreeLeaseAcquireResponse {
    assertNoForbiddenControlPlaneFields(input, 'worktree_lease.acquire');
    this.maybeCompensateSystemWake(now);
    const nodeId = requireNonEmpty(input.nodeId, 'nodeId');
    const actorId = requireNonEmpty(input.actorId, 'actorId');
    const preNodeRow = this.stmts.selectNode.get(nodeId) as NodeDbRow | undefined;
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
    const ttlMs = this.resolveLeaseTtlMs(input.ttlMs);
    const expiresAt = now + ttlMs;
    const requestedLeaseId = optionalTrimmed(input.leaseId) ?? undefined;

    return this.db.inTransaction((): WorktreeLeaseAcquireResponse => {
      // target node liveness guard: reject offline/draining nodes and unknown non-local nodes.
      const nodeRow = this.stmts.selectNode.get(nodeId) as NodeDbRow | undefined;
      if (!nodeRow) {
        if (nodeId !== this.localNodeId) {
          return { ok: false, reason: 'node_not_found', nodeId };
        }
      } else if (nodeRow.status === 'offline' || nodeRow.status === 'draining') {
        return { ok: false, reason: 'node_not_online', nodeId, nodeStatus: nodeRow.status };
      }

      let resolvedPath = worktreePath;
      if (hostCanonicalFallback !== null) {
        const fallbackEpoch = Number(
          (this.stmts.selectMaxEpochByPath.get(hostCanonicalFallback) as { max_epoch: number }).max_epoch,
        );
        if (fallbackEpoch > 0) {
          resolvedPath = hostCanonicalFallback;
        }
      }

      // Inline-expire any stale leases on this host worktreePath across all nodes before checking lock holders or inserting
      this.expireExpiredLeasesByPathInTx(resolvedPath, now);
      const existing = this.stmts.selectActiveLeaseByPath.get(resolvedPath) as WorktreeLeaseDbRow | undefined;
      const maxEpoch = Number(
        (this.stmts.selectMaxEpochByPath.get(resolvedPath) as { max_epoch: number }).max_epoch,
      );

      if (existing) {
        // Local runners share a node ID and claim the worktree before turn.acquire.
        // Even the same actor can be a different contender. Only heartbeat may renew this lease.
        if (nodeId === this.localNodeId || existing.actor_id !== actorId || existing.node_id !== nodeId) {
          return { ok: false, reason: 'worktree_locked', holderLeaseId: existing.lease_id, holderNodeId: existing.node_id };
        }
        const nextEpoch = Math.max(Number(existing.lease_epoch), maxEpoch) + 1;
        const nextBranch = input.branch !== undefined ? branch : existing.branch;
        if (!requestedLeaseId || requestedLeaseId === existing.lease_id) {
          this.stmts.updateReacquiredLease.run(nodeId, turnId, nextBranch, nextEpoch, now, expiresAt, existing.lease_id);
          const lease = toLeaseRecord(this.stmts.selectLease.get(existing.lease_id) as WorktreeLeaseDbRow | undefined);
          this.db.appendSyncAction('worktree_lease', lease.leaseId, 'upsert', { leaseId: lease.leaseId, nodeId, actorId, worktreePath: resolvedPath, leaseEpoch: lease.leaseEpoch, status: lease.status }, now);
          return { ok: true, lease, reacquired: true };
        }
        if (this.stmts.selectLease.get(requestedLeaseId)) {
          return { ok: false, reason: 'lease_conflict', leaseId: requestedLeaseId };
        }
        this.stmts.releaseLease.run(now, existing.lease_id);
        this.stmts.insertLease.run(requestedLeaseId, nodeId, actorId, turnId, resolvedPath, nextBranch, nextEpoch, now, now, expiresAt);
        const lease = toLeaseRecord(this.stmts.selectLease.get(requestedLeaseId) as WorktreeLeaseDbRow | undefined);
        this.db.appendSyncAction('worktree_lease', lease.leaseId, 'upsert', { leaseId: lease.leaseId, nodeId, actorId, worktreePath: resolvedPath, leaseEpoch: lease.leaseEpoch, status: lease.status }, now);
        return { ok: true, lease, reacquired: true };
      }

      if (requestedLeaseId && this.stmts.selectLease.get(requestedLeaseId)) {
        return { ok: false, reason: 'lease_conflict', leaseId: requestedLeaseId };
      }
      const leaseId = requestedLeaseId ?? `wl-${crypto.randomUUID()}`;
      this.stmts.insertLease.run(leaseId, nodeId, actorId, turnId, resolvedPath, branch, maxEpoch + 1, now, now, expiresAt);
      const lease = toLeaseRecord(this.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined);
      this.db.appendSyncAction('worktree_lease', lease.leaseId, 'upsert', { leaseId: lease.leaseId, nodeId, actorId, worktreePath: resolvedPath, leaseEpoch: lease.leaseEpoch, status: lease.status }, now);
      return { ok: true, lease, reacquired: false };
    });
  }

  heartbeatWorktreeLease(
    input: { leaseId: string; leaseEpoch?: number; ttlMs?: number },
    now: number = Date.now(),
  ): WorktreeLeaseHeartbeatResponse {
    assertNoForbiddenControlPlaneFields(input, 'worktree_lease.heartbeat');
    this.maybeCompensateSystemWake(now);
    const leaseId = requireNonEmpty(input.leaseId, 'leaseId');
    const leaseEpoch = validateOptionalLeaseEpoch(input.leaseEpoch);
    const ttlMs = this.resolveLeaseTtlMs(input.ttlMs);
    return this.db.inTransaction((): WorktreeLeaseHeartbeatResponse => {
      const row = this.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined;
      if (!row) return { ok: false, reason: 'lease_not_found' };
      if (row.status !== 'active' && row.status !== 'waiting_node') return { ok: false, reason: 'lease_not_active' };
      if (Number(row.expires_at) <= now) {
        this.expireLeaseRowInTx(row, now);
        return { ok: false, reason: 'lease_not_active' };
      }
      if (leaseEpoch !== undefined && Number(row.lease_epoch) !== leaseEpoch) return { ok: false, reason: 'stale_epoch' };
      this.stmts.heartbeatLease.run(now, now + ttlMs, leaseId);
      return { ok: true, lease: toLeaseRecord(this.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined) };
    });
  }

  releaseWorktreeLease(input: { leaseId: string; leaseEpoch?: number }, now: number = Date.now()): WorktreeLeaseReleaseResponse {
    assertNoForbiddenControlPlaneFields(input, 'worktree_lease.release');
    const leaseId = requireNonEmpty(input.leaseId, 'leaseId');
    const leaseEpoch = validateOptionalLeaseEpoch(input.leaseEpoch);
    return this.db.inTransaction((): WorktreeLeaseReleaseResponse => {
      const row = this.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined;
      if (!row) return { ok: true, released: false, lease: null };
      if (leaseEpoch !== undefined && Number(row.lease_epoch) !== leaseEpoch) {
        return { ok: false, reason: 'stale_epoch', lease: toLeaseRecord(row) };
      }
      if (row.status === 'released' || row.status === 'expired') return { ok: true, released: false, lease: toLeaseRecord(row) };
      this.stmts.releaseLease.run(now, leaseId);
      const updated = toLeaseRecord(this.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined);
      this.db.appendSyncAction(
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

  markWorktreeLeasesWaitingNode(
    input: { nodeId?: string; leaseId?: string },
    now: number = Date.now(),
  ): WorktreeLeaseMarkWaitingNodeResponse {
    assertNoForbiddenControlPlaneFields(input, 'worktree_lease.mark_waiting_node');
    this.maybeCompensateSystemWake(now);
    const nodeId = optionalTrimmed(input.nodeId);
    const leaseId = optionalTrimmed(input.leaseId);
    if (!nodeId && !leaseId) throw badRequest('worktree_lease.mark_waiting_node requires nodeId or leaseId');
    return this.db.inTransaction((): WorktreeLeaseMarkWaitingNodeResponse => {
      const updatedLeaseIds: string[] = [];
      const leases: WorktreeLeaseRecord[] = [];
      if (leaseId) {
        const row = this.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined;
        if (row && row.status === 'active' && (!nodeId || row.node_id === nodeId)) {
          if (Number(row.expires_at) <= now) {
            this.expireLeaseRowInTx(row, now);
          } else {
            const graceUntil = now + this.waitingNodeGraceMs;
            this.stmts.markSingleLeaseWaiting.run(graceUntil, leaseId, now);
            const rec = toLeaseRecord(this.stmts.selectLease.get(leaseId) as WorktreeLeaseDbRow | undefined);
            updatedLeaseIds.push(leaseId);
            leases.push(rec);
            this.db.appendSyncAction('worktree_lease', leaseId, 'upsert', { leaseId, nodeId: rec.nodeId, status: 'waiting_node', expiresAt: rec.expiresAt }, now);
          }
        }
      } else if (nodeId) {
        const ids = this.transitionActiveLeasesToWaitingInTx(nodeId, now);
        for (const id of ids) {
          updatedLeaseIds.push(id);
          leases.push(toLeaseRecord(this.stmts.selectLease.get(id) as WorktreeLeaseDbRow | undefined));
        }
      }
      return { ok: true, updatedLeaseIds, leases };
    });
  }

  reconcileNodeWorktreeLeases(
    nodeIdRaw: string,
    reported:
      | readonly string[]
      | readonly ActiveWorktreeLeaseToken[]
      | { activeLeases?: readonly ActiveWorktreeLeaseToken[]; activeTurnIds?: readonly string[] },
    now: number = Date.now(),
  ): WorktreeLeaseReconcileNodeResponse {
    const nodeId = requireNonEmpty(nodeIdRaw, 'nodeId');
    this.maybeCompensateSystemWake(now);
    const parsed = parseReconcileReported(reported);
    const reportedSet = new Set(parsed.entries.map((e) => e.turnId));

    return this.db.inTransaction((): WorktreeLeaseReconcileNodeResponse => {
      const nodeRow = this.stmts.selectNode.get(nodeId) as NodeDbRow | undefined;
      const isLocalFsNode = nodeRow?.transport_mode === 'local-fs';
      const isRemoteCasNode = nodeRow?.transport_mode === 'remote-cas';
      const expiredTurnsOnNode = this.expireExpiredLeasesByNodeInTx(nodeId, now);

      const liveRows = this.stmts.selectLiveLeasesByNode.all(nodeId) as unknown as WorktreeLeaseDbRow[];
      const liveByTurn = new Map<string, WorktreeLeaseDbRow[]>();
      for (const row of liveRows) {
        if (!row.turn_id) {
          this.stmts.releaseLease.run(now, row.lease_id);
          this.db.appendSyncAction(
            'worktree_lease',
            row.lease_id,
            'upsert',
            {
              leaseId: row.lease_id,
              nodeId,
              actorId: row.actor_id,
              leaseEpoch: Number(row.lease_epoch),
              worktreePath: row.worktree_path,
              status: 'released',
              reason: 'orphan_reconnect',
            },
            now,
          );
          continue;
        }
        const bucket = liveByTurn.get(row.turn_id) ?? [];
        bucket.push(row);
        liveByTurn.set(row.turn_id, bucket);
      }

      const continuedTurnIds: string[] = [];
      const cancelTurnIds: string[] = [];
      const missingTurnIds: string[] = [];
      const directives: WorktreeLeaseReconcileDirective[] = [];

      for (const entry of parsed.entries) {
        const matched = liveByTurn.get(entry.turnId);
        if (!matched || matched.length === 0) {
          const wlRow = this.stmts.selectLatestWorktreeLeaseByTurn.get(entry.turnId) as WorktreeLeaseDbRow | undefined;
          if (wlRow !== undefined) {
            if (isRemoteCasNode && entry.state === 'completing' && wlRow.node_id === nodeId) {
              const wlEpoch = Number(wlRow.lease_epoch);
              if (parsed.mode === 'leases' && entry.leaseEpoch !== undefined && wlEpoch !== entry.leaseEpoch) {
                cancelTurnIds.push(entry.turnId);
                directives.push({
                  turnId: entry.turnId,
                  action: 'cancel_stale',
                  reason: 'stale_epoch',
                  expectedLeaseEpoch: wlEpoch,
                  reportedLeaseEpoch: entry.leaseEpoch,
                });
                continue;
              }
              const activeOnPath = this.stmts.selectActiveLeaseByPath.get(wlRow.worktree_path) as
                | WorktreeLeaseDbRow
                | undefined;
              const maxEpochOnPath = Number(
                (this.stmts.selectMaxEpochByPath.get(wlRow.worktree_path) as { max_epoch: number }).max_epoch,
              );
              const pathUncontested =
                (!activeOnPath || activeOnPath.lease_id === wlRow.lease_id) && maxEpochOnPath === wlEpoch;
              const attemptRow = this.stmts.selectLatestTurnAttemptByTurn.get(entry.turnId, nodeId) as
                | { status?: string }
                | undefined;
              const attemptRecoverable =
                attemptRow?.status === 'running' ||
                (attemptRow?.status === 'interrupted' &&
                  findRecoverableKernelRestartRemoteAttemptInDb(
                    this.db.raw,
                    { turnId: entry.turnId, remoteNodeId: nodeId, actorId: wlRow.actor_id },
                    now,
                  ) !== null);
              if (pathUncontested && attemptRecoverable) {
                const revivedExpiresAt = now + this.defaultLeaseTtlMs;
                this.stmts.reviveCompletingLease.run(now, revivedExpiresAt, wlRow.lease_id);
                this.db.appendSyncAction(
                  'worktree_lease',
                  wlRow.lease_id,
                  'upsert',
                  {
                    leaseId: wlRow.lease_id,
                    nodeId,
                    actorId: wlRow.actor_id,
                    turnId: entry.turnId,
                    leaseEpoch: wlEpoch,
                    worktreePath: wlRow.worktree_path,
                    status: 'active',
                    expiresAt: revivedExpiresAt,
                  },
                  now,
                );
                continuedTurnIds.push(entry.turnId);
                directives.push({
                  turnId: entry.turnId,
                  action: 'continue',
                  expectedLeaseEpoch: wlEpoch,
                  ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
                });
                continue;
              }
              if (attemptRow?.status === 'completed') {
                cancelTurnIds.push(entry.turnId);
                directives.push({
                  turnId: entry.turnId,
                  action: 'cancel_stale',
                  reason: 'already_completed',
                  ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
                });
                continue;
              }
            }
            if (expiredTurnsOnNode.has(entry.turnId)) {
              cancelTurnIds.push(entry.turnId);
              directives.push({
                turnId: entry.turnId,
                action: 'cancel_stale',
                reason: 'lease_expired',
                ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
              });
              continue;
            }
            cancelTurnIds.push(entry.turnId);
            directives.push({
              turnId: entry.turnId,
              action: 'cancel_stale',
              reason: 'unknown_turn',
              ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
            });
            continue;
          }
          // Non-worktree remote turns (workspace.kind === 'dir' | 'none') do not hold a
          // worktree_leases row; reconcile them against Kernel's active turn_attempts table.
          if (true) {
            let attemptRow = this.stmts.selectLatestTurnAttemptByTurn.get(entry.turnId, nodeId) as
              | { status?: string }
              | undefined;
            if (!attemptRow && isLocalFsNode) {
              const localAttempt = this.stmts.selectLatestLocalTurnAttemptByTurn.get(entry.turnId) as
                | { status?: string; remote_node_id?: string | null }
                | undefined;
              if (localAttempt && localAttempt.remote_node_id === null) {
                attemptRow = localAttempt;
              }
            }
            if (attemptRow?.status === 'running') {
              continuedTurnIds.push(entry.turnId);
              directives.push({
                turnId: entry.turnId,
                action: 'continue',
                ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
              });
              continue;
            }
            // Allow a remote-cas node carrying a completed checkpoint (`state === 'completing'`)
            // to deliver its original output, files, and usage when Kernel+Gateway restarted mid-turn,
            // while keeping genuine cancellations and superseded/drained turns strictly `already_cancelled`.
            if (
              attemptRow?.status === 'interrupted' &&
              isRemoteCasNode &&
              entry.state === 'completing' &&
              findRecoverableKernelRestartRemoteAttemptInDb(
                this.db.raw,
                { turnId: entry.turnId, remoteNodeId: nodeId },
                now,
              ) !== null
            ) {
              continuedTurnIds.push(entry.turnId);
              directives.push({
                turnId: entry.turnId,
                action: 'continue',
                ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
              });
              continue;
            }
            if (attemptRow?.status) {
              const terminalReason: WorktreeLeaseReconcileDirective['reason'] =
                attemptRow.status === 'completed'
                  ? 'already_completed'
                  : attemptRow.status === 'interrupted' ||
                      attemptRow.status === 'superseded' ||
                      attemptRow.status === 'released'
                    ? 'already_cancelled'
                    : 'already_terminal';
              cancelTurnIds.push(entry.turnId);
              directives.push({
                turnId: entry.turnId,
                action: 'cancel_stale',
                reason: terminalReason,
                ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
              });
              continue;
            }
          }
          cancelTurnIds.push(entry.turnId);
          directives.push({
            turnId: entry.turnId,
            action: 'cancel_stale',
            reason: 'unknown_turn',
            ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
          });
          continue;
        }

        if (parsed.mode === 'leases' && entry.leaseEpoch !== undefined) {
          const mismatched = matched.find((row) => Number(row.lease_epoch) !== entry.leaseEpoch);
          if (mismatched) {
            cancelTurnIds.push(entry.turnId);
            directives.push({
              turnId: entry.turnId,
              action: 'cancel_stale',
              reason: 'stale_epoch',
              expectedLeaseEpoch: Number(mismatched.lease_epoch),
              reportedLeaseEpoch: entry.leaseEpoch,
            });
            continue;
          }
        }

        for (const row of matched) {
          this.stmts.heartbeatLease.run(now, Math.max(Number(row.expires_at), now + this.defaultLeaseTtlMs), row.lease_id);
        }
        continuedTurnIds.push(entry.turnId);
        directives.push({
          turnId: entry.turnId,
          action: 'continue',
          expectedLeaseEpoch: Number(matched[0]!.lease_epoch),
          ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
        });
      }

      for (const [turnId, rows] of liveByTurn) {
        if (!reportedSet.has(turnId)) {
          missingTurnIds.push(turnId);
          for (const row of rows) {
            this.stmts.releaseLease.run(now, row.lease_id);
            this.db.appendSyncAction(
              'worktree_lease',
              row.lease_id,
              'upsert',
              {
                leaseId: row.lease_id,
                nodeId,
                actorId: row.actor_id,
                ...(row.turn_id ? { turnId: row.turn_id } : {}),
                leaseEpoch: Number(row.lease_epoch),
                worktreePath: row.worktree_path,
                status: 'released',
                reason: 'missing_on_reconnect',
              },
              now,
            );
          }
        }
      }

      return { ok: true, continuedTurnIds, missingTurnIds, cancelTurnIds, directives };
    });
  }

  listWorktreeLeases(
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
    const rows = this.db.raw
      .prepare(`SELECT * FROM worktree_leases ${whereSql} ORDER BY acquired_at DESC, lease_id ASC`)
      .all(...params) as unknown as WorktreeLeaseDbRow[];
    return { leases: rows.map(toLeaseRecord) };
  }

  reapExpiredWorktreeLeases(now: number = Date.now()): { expiredLeaseIds: string[] } {
    this.maybeCompensateSystemWake(now);
    return this.db.inTransaction(() => {
      const rows = this.stmts.selectExpiredLeases.all(now) as Array<{
        lease_id: string;
        node_id: string;
        actor_id: string;
        turn_id: string | null;
        lease_epoch: number;
        worktree_path: string;
      }>;
      const expiredLeaseIds: string[] = [];
      for (const row of rows) {
        this.expireLeaseRowInTx(row, now);
        expiredLeaseIds.push(row.lease_id);
      }
      return { expiredLeaseIds };
    });
  }

  countLeases(): { active: number; waiting: number } {
    const lRow = this.stmts.countLeases.get() as { active: number | null; waiting: number | null };
    return {
      active: Number(lRow.active ?? 0),
      waiting: Number(lRow.waiting ?? 0),
    };
  }
}
