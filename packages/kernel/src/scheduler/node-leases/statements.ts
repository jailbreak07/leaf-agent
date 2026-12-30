import type { KernelDb } from '../../store/db.ts';
import { badRequest } from '../node-registry-helpers.ts';

export const DEFAULT_LOCAL_NODE_ID = 'local';
export const DEFAULT_WORKTREE_LEASE_TTL_MS = 120_000;
export const MIN_WORKTREE_LEASE_TTL_MS = 1_000;
export const MAX_WORKTREE_LEASE_TTL_MS = 86_400_000;
export const DEFAULT_WAITING_NODE_GRACE_MS = 90_000;
export const DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS = 15_000;

export interface WorktreeLeaseStoreOptions {
  localNodeId: string;
  defaultLeaseTtlMs: number;
  maxLeaseTtlMs: number;
  waitingNodeGraceMs: number;
}

export type ExpiredLeaseRow = {
  lease_id: string;
  node_id: string;
  actor_id: string;
  turn_id: string | null;
  lease_epoch: number;
  worktree_path: string;
};

export function prepareLeaseStatements(db: KernelDb) {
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

export type LeaseStatements = ReturnType<typeof prepareLeaseStatements>;

export interface LeaseStoreContext {
  readonly db: KernelDb;
  readonly stmts: LeaseStatements;
  readonly localNodeId: string;
  readonly defaultLeaseTtlMs: number;
  readonly maxLeaseTtlMs: number;
  readonly waitingNodeGraceMs: number;
  readonly maybeCompensateSystemWake: (now: number) => number;
}

export function resolveLeaseTtlMs(
  raw: unknown,
  defaultLeaseTtlMs: number,
  maxLeaseTtlMs: number,
): number {
  if (raw === undefined) return defaultLeaseTtlMs;
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < MIN_WORKTREE_LEASE_TTL_MS ||
    raw > maxLeaseTtlMs
  ) {
    throw badRequest(`ttlMs must be an integer in [${MIN_WORKTREE_LEASE_TTL_MS}, ${maxLeaseTtlMs}]`);
  }
  return raw;
}

export function expireLeaseRowInTx(
  ctx: LeaseStoreContext,
  row: ExpiredLeaseRow,
  now: number,
): void {
  ctx.stmts.expireLease.run(now, row.lease_id);
  ctx.db.appendSyncAction(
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

export function expireExpiredLeasesByNodeInTx(
  ctx: LeaseStoreContext,
  nodeId: string,
  now: number,
): Set<string> {
  const expiredRows = ctx.stmts.selectExpiredLeasesByNode.all(nodeId, now) as ExpiredLeaseRow[];
  const expiredTurns = new Set<string>();
  for (const row of expiredRows) {
    expireLeaseRowInTx(ctx, row, now);
    if (row.turn_id) expiredTurns.add(row.turn_id);
  }
  return expiredTurns;
}

export function expireExpiredLeasesByPathInTx(
  ctx: LeaseStoreContext,
  worktreePath: string,
  now: number,
): void {
  const expiredRows = ctx.stmts.selectExpiredLeasesByPath.all(worktreePath, now) as ExpiredLeaseRow[];
  for (const row of expiredRows) {
    expireLeaseRowInTx(ctx, row, now);
  }
}
