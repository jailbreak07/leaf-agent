import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { hasTable } from '../db.ts';
import {
  deliveredInboxSqlPredicateAt,
  isTrustedOwnerSenderId,
  nonCancelledInboxSqlPredicate,
  ownerInboxSqlPredicate,
} from '../owner-inbox.ts';
import { deliveredInboxNowSqlPredicate } from '../watermarks.ts';
import type { OwnerRailCloseSummary } from './types.ts';

/**
 * Single Source of Truth for inbox kinds that NEVER expose an issue or appear as Owner-visible activity.
 */
export const OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS: ReadonlySet<string> = new Set([
  'alarm',
  'idle_sweep',
  'wait.satisfied',
  'issue.read',
  'settings.update',
  'dream',
  'compact',
  'memory.changed',
  'drain',
  'seen',
]);

export const OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL = `'alarm', 'idle_sweep', 'wait.satisfied', 'issue.read', 'settings.update', 'dream', 'compact', 'memory.changed', 'drain', 'seen'`;
export const NON_OWNER_VISIBLE_REPLY_KINDS_SQL = `${OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL}, 'issue.request'`;

/**
 * Single Source of Truth SQL `WHERE` predicate for Owner-visible issue replies shared across
 * `IssuesStore.getIssueDetail` and `FeedReadOnlyQueries.getReplies({ about })`.
 * Strictly excludes internal agent/worker/project messages, silent `cc=1` rows, and synthetic
 * non-Owner kinds (`alarm`, `idle_sweep`, `wait.satisfied`, `dream`, `compact`, etc.), while
 * preserving Owner-authored messages (`ownerInboxSqlPredicate()`) and `target_actor_id = 'user'`
 * messages (including `issue.closed`).
 */
export function buildOwnerVisibleIssueRepliesWhere(opts?: {
  includeDeliverAtGate?: boolean;
  deliverAtGateMode?: 'param' | 'now';
  excludeQuiet?: boolean;
}): string {
  const deliveryClause = opts?.includeDeliverAtGate
    ? opts.deliverAtGateMode === 'now'
      ? `AND ${deliveredInboxNowSqlPredicate('')}`
      : `AND ${deliveredInboxSqlPredicate('')}`
    : `AND ${nonCancelledInboxSqlPredicate('')}`;
  const payloadClause = opts?.excludeQuiet
    ? `(NOT json_valid(payload) OR (
        COALESCE(json_extract(payload, '$.cc'), 0) != 1
        AND COALESCE(LOWER(TRIM(CAST(json_extract(payload, '$.signal') AS TEXT))), '') != 'quiet'
      ))`
    : `(NOT json_valid(payload) OR COALESCE(json_extract(payload, '$.cc'), 0) != 1)`;
  return `ref_id IS NOT NULL AND ref_id = ? AND kind != 'issue.read'
    AND LOWER(TRIM(COALESCE(kind, ''))) NOT IN (${NON_OWNER_VISIBLE_REPLY_KINDS_SQL})
    AND ${payloadClause}
    AND (${ownerInboxSqlPredicate()} OR target_actor_id = 'user')
    ${deliveryClause}`;
}

/**
 * Single Source of Truth SQL predicate for a delivered, non-cancelled inbox row.
 * - Requires `deliver_at <= ?` (1 bind parameter: `nowMs`).
 * - Excludes pre-due cancellations (`drained_at IS NOT NULL AND drained_at < deliver_at`) without
 *   excluding ordinary post-delivery drains (`drained_at >= deliver_at`).
 * - Excludes payload-cancelled schedules (`$.cancelled = 1` or `$._schedule.cancelled = 1`).
 */
export function deliveredInboxSqlPredicate(alias = ''): string {
  return deliveredInboxSqlPredicateAt(alias, '?');
}

/**
 * Single Source of Truth SQL predicate for a timeline-visible AI->user inbox message
 * (excludes quiet, cc, excluded kinds, Owner-authored; preserves `issue.closed` for timeline activity).
 */
export function ownerVisibleAiInboxSqlPredicate(alias = ''): string {
  const p = alias ? `${alias}.` : '';
  return `(${p}target_actor_id = 'user' AND LOWER(TRIM(COALESCE(${p}sender_id, ''))) NOT IN ('user', 'owner') AND ${p}sender_id NOT LIKE 'im:%' AND LOWER(TRIM(COALESCE(${p}kind, ''))) NOT IN (${OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL}) AND (${p}kind = 'issue.closed' OR NOT json_valid(${p}payload) OR (COALESCE(json_extract(${p}payload, '$.cc'), 0) != 1 AND COALESCE(LOWER(TRIM(CAST(json_extract(${p}payload, '$.signal') AS TEXT))), '') != 'quiet')))`;
}

/**
 * Single Source of Truth SQL predicate for an AI->user inbox message eligible to mark an open
 * issue as unread / pending. Explicitly excludes `issue.closed` so closing notifications stay
 * timeline-visible in `recent` without ever floating closed or reopened issues into `pending`.
 */
export function ownerPendingEligibleAiInboxSqlPredicate(alias = ''): string {
  const p = alias ? `${alias}.` : '';
  return `(${ownerVisibleAiInboxSqlPredicate(alias)} AND LOWER(TRIM(COALESCE(${p}kind, ''))) != 'issue.closed')`;
}

/**
 * Single Source of Truth SQL predicate for an inbox row that exposes its referenced issue to Owner (1 bind parameter: `nowMs`).
 */
export function ownerExposureInboxSqlPredicate(alias = 'ib', issueIdExpr = 'issues.id'): string {
  const p = alias ? `${alias}.` : '';
  return `(${p}ref_id = ${issueIdExpr} AND ${deliveredInboxSqlPredicate(alias)} AND LOWER(TRIM(COALESCE(${p}kind, ''))) NOT IN (${OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL}) AND (NOT json_valid(${p}payload) OR COALESCE(json_extract(${p}payload, '$.cc'), 0) != 1) AND (LOWER(TRIM(COALESCE(${p}sender_id, ''))) IN ('user', 'owner') OR ${p}sender_id LIKE 'im:%' OR (${p}target_actor_id = 'user' AND (${p}kind = 'issue.closed' OR NOT json_valid(${p}payload) OR COALESCE(LOWER(TRIM(CAST(json_extract(${p}payload, '$.signal') AS TEXT))), '') != 'quiet'))))`;
}

/**
 * Single Source of Truth runtime policy deciding whether an inbox message latches `issues.owner_exposed_at`.
 * Shared by `context-inbox.ts` (live post) and `timers.ts` (scheduled delivery).
 */
export function shouldExposeIssueForInboxMessage(input: {
  refId: string | null | undefined;
  kind: string | null | undefined;
  targetActorId: string | null | undefined;
  senderId: string | null | undefined;
  signal?: string | null;
  cc?: unknown;
}): boolean {
  const refId = typeof input.refId === 'string' ? input.refId.trim() : '';
  if (!refId) return false;
  const kind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : '';
  if (OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS.has(kind)) return false;
  if (input.cc === true || input.cc === 1 || input.cc === '1') return false;
  if (isTrustedOwnerSenderId(input.senderId)) return true;
  if (input.targetActorId !== 'user') return false;
  if (kind === 'issue.closed') return true;
  const sig = typeof input.signal === 'string' ? input.signal.trim().toLowerCase() : '';
  return sig !== 'quiet';
}

/**
 * Single Source of Truth canonical issue close result projection (F16):
 * - Once a canonical `issue_close_events` row exists, its `summary` is authoritative (even if empty `""` -> `null`).
 * - Falls back to legacy `meta.result` ONLY when NO canonical close event exists.
 */
export function resolveCanonicalIssueResult(
  latestClose: Pick<OwnerRailCloseSummary, 'summary'> | null | undefined,
  meta?: Record<string, unknown> | null,
): string | null {
  if (latestClose) {
    return latestClose.summary.length > 0 ? latestClose.summary : null;
  }
  const legacy = meta && typeof meta.result === 'string' && meta.result.length > 0 ? meta.result : null;
  return legacy;
}

interface NextScheduledInboxStmtCache {
  stmtGlobal: StatementSync;
  stmtByIssue: StatementSync;
}

const nextScheduledInboxStmtCache = new WeakMap<DatabaseSync, NextScheduledInboxStmtCache>();

/**
 * Single Source of Truth SQL for `queryNextScheduledOwnerInboxDeliverAt`.
 * Explicit `drained_at IS NULL AND deliver_at IS NOT NULL` enables SQLite to hit the partial
 * covering index `idx_inbox_scheduled(deliver_at ASC) WHERE drained_at IS NULL AND deliver_at IS NOT NULL`
 * instead of full-scanning `inbox`.
 */
export function buildNextScheduledOwnerInboxSql(byIssue = false): string {
  const issueClause = byIssue ? 'AND ref_id IS NOT NULL AND ref_id = ?' : '';
  return `SELECT MIN(deliver_at) AS next_deliver_at
       FROM inbox
       WHERE drained_at IS NULL
         AND deliver_at IS NOT NULL
         AND deliver_at > ?
         ${issueClause}
         AND (${ownerInboxSqlPredicate()} OR target_actor_id = 'user')
         AND ${nonCancelledInboxSqlPredicate('')}`;
}

/**
 * Returns the earliest future `deliver_at` (> `nowMs`) for a non-cancelled Owner-facing inbox row
 * (optionally scoped to `issueId`), or `null` if none exists. Used to bound Gateway cache TTLs (F02).
 */
export function queryNextScheduledOwnerInboxDeliverAt(
  db: DatabaseSync,
  nowMs: number = Date.now(),
  issueId?: string,
): number | null {
  let cached = nextScheduledInboxStmtCache.get(db);
  if (!cached) {
    if (!hasTable(db, 'inbox')) return null;
    cached = {
      stmtGlobal: db.prepare(buildNextScheduledOwnerInboxSql(false)),
      stmtByIssue: db.prepare(buildNextScheduledOwnerInboxSql(true)),
    };
    nextScheduledInboxStmtCache.set(db, cached);
  }
  const row = (
    issueId ? cached.stmtByIssue.get(nowMs, issueId) : cached.stmtGlobal.get(nowMs)
  ) as { next_deliver_at: number | null } | undefined;
  const val = row?.next_deliver_at;
  return typeof val === 'number' && Number.isFinite(val) && val > nowMs ? Math.trunc(val) : null;
}
