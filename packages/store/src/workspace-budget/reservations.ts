import type { DatabaseSync } from 'node:sqlite';
import { getCachedPreparedStatement, hasTable } from '../db.ts';
import {
  budgetLimits,
  nextBudgetResetAt,
  period,
  queryCommittedWorkspaceSpend,
  sumCents,
} from './committed-spend.ts';
import { SPEND_REVISIONS_DDL } from './spend-ledger.ts';

export const DEFAULT_WORKSPACE_BUDGET_RESERVE_CENTS = 25;
export const DEFAULT_WORKSPACE_BUDGET_RESERVATION_TTL_MS = 30 * 60_000;

// A dispatch awaiting a local runner has a TTL. Once bound to a running
// attempt, its renewable turn lease owns the row until terminal settlement.
const RESERVATIONS_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS workspace_budget_reservations (
    reservation_id TEXT PRIMARY KEY,
    actor_id TEXT,
    lease_epoch INTEGER,
    reserved_microcents INTEGER NOT NULL CHECK (reserved_microcents > 0),
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    CHECK ((lease_epoch IS NULL AND expires_at IS NOT NULL)
        OR (lease_epoch IS NOT NULL AND actor_id IS NOT NULL AND expires_at IS NULL))
  ) STRICT, WITHOUT ROWID;
`;

// Kernel migrations include this block in the schema fingerprint. Direct
// reservation callers can also run on a partial schema without spend tables.
export const WORKSPACE_BUDGET_RESERVATIONS_DDL = RESERVATIONS_TABLE_DDL + SPEND_REVISIONS_DDL;

/**
 * Unclaimed workspace reservations are a short-lived hand-off between a
 * Gateway and a Runner. Keep the issuer identity beside the SQLite row while
 * it is unclaimed so a different RPC connection cannot cancel the hand-off by
 * guessing its actor/turn tuple. The map is deliberately per DatabaseSync
 * handle. It is process-local, and an entry that outlives a Kernel process is
 * rejected until the normal reservation TTL removes the durable row.
 */
const workspaceBudgetReservationOwners = new WeakMap<DatabaseSync, Map<string, string>>();

function workspaceBudgetReservationOwnerMap(db: DatabaseSync): Map<string, string> {
  let owners = workspaceBudgetReservationOwners.get(db);
  if (!owners) {
    owners = new Map<string, string>();
    workspaceBudgetReservationOwners.set(db, owners);
  }
  return owners;
}

interface WorkspaceBudgetReservationRow {
  lease_epoch?: number | bigint | null;
  expires_at?: number | bigint | null;
}

function readWorkspaceBudgetReservationRow(
  db: DatabaseSync,
  reservationId: string,
): WorkspaceBudgetReservationRow | undefined {
  if (!hasTable(db, 'workspace_budget_reservations')) return undefined;
  return db.prepare(`SELECT lease_epoch, expires_at
    FROM workspace_budget_reservations WHERE reservation_id = ? LIMIT 1`).get(reservationId) as
    | WorkspaceBudgetReservationRow
    | undefined;
}

/** Remove an owner entry once the durable reservation is gone or claimed. */
function pruneWorkspaceBudgetReservationOwner(
  db: DatabaseSync,
  reservationId: string,
  now = Date.now(),
  pruneExpired = true,
): WorkspaceBudgetReservationRow | undefined {
  const row = readWorkspaceBudgetReservationRow(db, reservationId);
  if (!row || row.lease_epoch !== null && row.lease_epoch !== undefined ||
      pruneExpired && row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= now) {
    workspaceBudgetReservationOwners.get(db)?.delete(reservationId);
    return undefined;
  }
  return row;
}

function workspaceBudgetReservationOwnerConflict(): Error & { code: string } {
  return Object.assign(
    new Error('Workspace budget reservation belongs to another connection'),
    { code: 'WORKSPACE_BUDGET_RESERVATION_NOT_OWNED' },
  );
}

// A local-fs dispatch and its runner share a turn, but two actors may
// independently receive the same turnId.
export function workspaceTurnReservationId(actorId: string, turnId: string): string {
  return JSON.stringify([actorId, turnId]);
}

export interface WorkspaceBudgetBlockDetail {
  reason: string;
  /** Blocking period that must reset (or have its limit raised) before execution can resume. */
  period: 'daily' | 'monthly';
  resetAt: number;
  dailyBudgetCents: number | null;
  monthlyBudgetCents: number | null;
  dailySpentCents: number;
  monthlySpentCents: number;
  inFlightCents: number;
}

export interface WorkspaceBudgetReserveOptions {
  reservationId: string;
  reserveCents?: number;
  billingMode?: 'local_free' | 'subscription_estimated' | 'billed';
  actorId?: string;
  leaseEpoch?: number;
  now?: number;
  ttlMs?: number;
  /** Process-local issuer identity for an unclaimed RPC hand-off. */
  ownerId?: string;
}

export type WorkspaceBudgetReserveResult =
  | {
      ok: true;
      reservationId: string;
      reservedCents: number;
      inFlightCents: number;
      dailySpentCents: number;
      monthlySpentCents: number;
    }
  | {
      ok: false;
      detail: WorkspaceBudgetBlockDetail;
      inFlightCents: number;
    };

const IN_FLIGHT_SQL = `SELECT coalesce(sum(reserved_microcents), 0) AS total
  FROM workspace_budget_reservations
  WHERE created_at <= ? AND (expires_at IS NULL OR expires_at > ?)
    AND reservation_id IS NOT ?`;

export function getWorkspaceBudgetInFlightCents(
  db: DatabaseSync,
  now = Date.now(),
  excludeReservationId?: string,
): number {
  const stmt = getCachedPreparedStatement(db, IN_FLIGHT_SQL);
  // Pre-migration read-only handles must never try to create or prune rows.
  if (!stmt && !hasTable(db, 'workspace_budget_reservations')) return 0;
  const row = (stmt ?? db.prepare(IN_FLIGHT_SQL)).get(now, now, excludeReservationId ?? null);
  return Number(row!.total) / 1e6;
}

// Only unclaimed dispatches can be released by id. A late Gateway cancel
// must not drop the live runner's lease or a newer attempt of the same turn.
// When ownerId is supplied, it must match the connection that created the
// unclaimed reservation. Calls without ownerId remain compatible with legacy
// and direct-store rows that have no connection binding.
export function releaseWorkspaceBudgetReservation(
  db: DatabaseSync,
  reservationId: string,
  ownerId?: string,
): boolean {
  const cleanId = reservationId.trim();
  if (!cleanId || !hasTable(db, 'workspace_budget_reservations')) {
    workspaceBudgetReservationOwners.get(db)?.delete(cleanId);
    return false;
  }
  // Release has no caller-supplied clock. Preserve the historical direct-store
  // behavior of releasing an existing row even when its test/harness timestamp
  // is older than wall time. Reservation admission still prunes expired rows.
  const row = pruneWorkspaceBudgetReservationOwner(db, cleanId, Date.now(), false);
  if (!row) return false;
  const owner = workspaceBudgetReservationOwners.get(db)?.get(cleanId);
  if (owner !== undefined && owner !== ownerId) return false;
  if (owner === undefined && ownerId !== undefined) return false;
  const released = db.prepare('DELETE FROM workspace_budget_reservations WHERE reservation_id = ? AND lease_epoch IS NULL')
    .run(cleanId).changes > 0;
  if (released) workspaceBudgetReservationOwners.get(db)?.delete(cleanId);
  return released;
}

export function workspaceBudget(
  db: DatabaseSync,
  limits: ReturnType<typeof budgetLimits>,
  now = Date.now(),
  excludeReservationId?: string,
) {
  const { dailyCents, monthlyCents } = queryCommittedWorkspaceSpend(db, now);
  const inFlightCents = getWorkspaceBudgetInFlightCents(db, now, excludeReservationId);
  return {
    daily: period(dailyCents, limits.dailyBudgetCents, inFlightCents),
    monthly: period(monthlyCents, limits.monthlyBudgetCents, inFlightCents),
  };
}

function admissionBlock(
  limits: ReturnType<typeof budgetLimits>,
  { daily, monthly }: ReturnType<typeof workspaceBudget>,
  requestedCents: number,
  now: number,
): WorkspaceBudgetBlockDetail | null {
  // Let the first turn use even a small balance. Concurrent turns must
  // each fit their whole estimate in both periods.
  const blocked = (p: typeof daily) => p.exceeded || (p.inFlightCents > 0 && p.limitCents !== null &&
    sumCents(p.effectiveCents, requestedCents) > p.limitCents);
  const dailyBlocked = blocked(daily);
  const monthlyBlocked = blocked(monthly);
  if (!dailyBlocked && !monthlyBlocked) return null;
  const { spentCents: dailySpentCents, inFlightCents } = daily;
  const monthlySpentCents = monthly.spentCents;
  // When monthly is exceeded, waiting for tomorrow's daily reset will not unblock execution.
  const blockingPeriod: 'daily' | 'monthly' = monthlyBlocked ? 'monthly' : 'daily';
  const dailyCommittedExceeded = dailyBlocked && limits.dailyBudgetCents !== null && dailySpentCents >= limits.dailyBudgetCents;
  const monthlyCommittedExceeded = monthlyBlocked && limits.monthlyBudgetCents !== null && monthlySpentCents >= limits.monthlyBudgetCents;
  const reservedOnly = inFlightCents > 0 && !dailyCommittedExceeded && !monthlyCommittedExceeded;
  const periodLabel = dailyBlocked ? '每日' : '每月';
  const reason = !daily.exceeded && !monthly.exceeded
    ? `计入在途预留后，新回合的预计费用将超过工作区${periodLabel} API 预算上限。请等待进行中的请求结算，或在设置「额度与花费」提高上限后重试。`
    : reservedOnly
    ? `工作区已达到${periodLabel} API 预算上限（含在途预留），请等待进行中请求结算释放，或在设置「额度与花费」提高上限后重试。`
    : `工作区已达到${periodLabel} API 预算上限，请在设置「额度与花费」提高或清除上限，或等待预算重置后重试。`;
  return {
    reason,
    period: blockingPeriod,
    resetAt: nextBudgetResetAt(blockingPeriod, now),
    dailyBudgetCents: limits.dailyBudgetCents,
    monthlyBudgetCents: limits.monthlyBudgetCents,
    dailySpentCents,
    monthlySpentCents,
    inFlightCents,
  };
}

export function reserveWorkspaceBudget(
  db: DatabaseSync,
  settings: Record<string, unknown>,
  opts: WorkspaceBudgetReserveOptions,
): WorkspaceBudgetReserveResult {
  const reservationId = opts.reservationId.trim();
  if (!reservationId) throw new Error('reservationId is required');
  const ownerId = typeof opts.ownerId === 'string' && opts.ownerId.length > 0 ? opts.ownerId : undefined;
  const limits = budgetLimits(settings);
  if (opts.billingMode === 'local_free' || opts.billingMode === 'subscription_estimated' ||
      (!limits.dailyBudgetCents && !limits.monthlyBudgetCents)) {
    return {
      ok: true, reservationId, reservedCents: 0,
      inFlightCents: getWorkspaceBudgetInFlightCents(db, opts.now),
      dailySpentCents: 0, monthlySpentCents: 0,
    };
  }

  // Kernel's write queue already holds BEGIN IMMEDIATE. Standalone writers
  // must take the same lock *before* sampling the clock and both ledgers.
  const ownTx = !db.isTransaction;
  if (ownTx) db.exec('BEGIN IMMEDIATE');
  try {
    const now = opts.now ?? Date.now();
    if (!hasTable(db, 'workspace_budget_reservations')) db.exec(RESERVATIONS_TABLE_DDL);
    db.prepare('DELETE FROM workspace_budget_reservations WHERE expires_at <= ?').run(now);
    // A TTL sweep may have removed the durable row since the last RPC. Do not
    // let its stale owner entry prevent a fresh hand-off with the same id.
    const existing = pruneWorkspaceBudgetReservationOwner(db, reservationId, now);
    const knownOwner = workspaceBudgetReservationOwners.get(db)?.get(reservationId);
    if (existing && existing.lease_epoch === null && knownOwner !== undefined && knownOwner !== ownerId) {
      throw workspaceBudgetReservationOwnerConflict();
    }
    const snapshot = workspaceBudget(db, limits, now, reservationId);
    const { daily, monthly } = snapshot;
    const raw = opts.reserveCents ?? DEFAULT_WORKSPACE_BUDGET_RESERVE_CENTS;
    const requested = Number.isFinite(raw) && raw > 0 ? sumCents(raw, 0) : 0;
    const detail = admissionBlock(limits, snapshot, requested, now);
    if (detail) {
      if (ownTx) db.exec('COMMIT');
      return { ok: false, detail, inFlightCents: detail.inFlightCents };
    }
    const remaining = (p: typeof daily) => p.limitCents === null ? Infinity : sumCents(p.limitCents, -p.effectiveCents);
    const reservedCents = Math.min(requested, remaining(daily), remaining(monthly));
    if (reservedCents > 0) {
      const ttl = opts.ttlMs && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
        ? Math.max(1, Math.floor(opts.ttlMs)) : DEFAULT_WORKSPACE_BUDGET_RESERVATION_TTL_MS;
      const result = db.prepare(`INSERT INTO workspace_budget_reservations
          (reservation_id, actor_id, lease_epoch, reserved_microcents, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(reservation_id) DO UPDATE SET
          actor_id = excluded.actor_id, lease_epoch = excluded.lease_epoch,
          reserved_microcents = excluded.reserved_microcents, created_at = excluded.created_at,
          expires_at = excluded.expires_at
        WHERE lease_epoch IS NULL OR lease_epoch = excluded.lease_epoch`)
        .run(reservationId, opts.actorId ?? null, opts.leaseEpoch ?? null, Math.round(reservedCents * 1e6),
          now, opts.leaseEpoch === undefined ? now + ttl : null);
      if (!result.changes) throw new Error('Workspace budget reservation belongs to another turn lease');
      if (opts.leaseEpoch === undefined && ownerId !== undefined) {
        workspaceBudgetReservationOwnerMap(db).set(reservationId, ownerId);
      }
    } else {
      releaseWorkspaceBudgetReservation(db, reservationId, ownerId);
    }
    if (ownTx) db.exec('COMMIT');
    return {
      ok: true, reservationId, reservedCents,
      inFlightCents: sumCents(daily.inFlightCents, reservedCents),
      dailySpentCents: daily.spentCents, monthlySpentCents: monthly.spentCents,
    };
  } catch (error) {
    if (ownTx && db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/** Dispatch and waiting schedulers must agree on whether the next estimate fits. */
export function workspaceBudgetBlockDetail(
  db: DatabaseSync,
  settings: Record<string, unknown>,
  billingMode?: 'local_free' | 'subscription_estimated' | 'billed',
  now = Date.now(),
  excludeReservationId?: string,
  requestedCents = DEFAULT_WORKSPACE_BUDGET_RESERVE_CENTS,
): WorkspaceBudgetBlockDetail | null {
  if (billingMode === 'local_free' || billingMode === 'subscription_estimated') return null;
  const limits = budgetLimits(settings);
  if (!limits.dailyBudgetCents && !limits.monthlyBudgetCents) return null;
  return admissionBlock(limits, workspaceBudget(db, limits, now, excludeReservationId), requestedCents, now);
}

export function budgetBlock(
  db: DatabaseSync,
  settings: Record<string, unknown>,
  billingMode?: 'local_free' | 'subscription_estimated' | 'billed',
  now = Date.now(),
  excludeReservationId?: string,
) {
  // Intake and mid-turn checks only test exhaustion, not admission of another turn.
  return workspaceBudgetBlockDetail(db, settings, billingMode, now, excludeReservationId, 0)?.reason ?? null;
}
