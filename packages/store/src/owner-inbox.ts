import { ownerInboxSqlPredicate } from '../../platform/src/owner-inbox.ts';
import { safeParseJson, SQL_TRIM_CHARS } from './json.ts';

// Single Source of Truth re-export from @leaf/platform (/ Red Team B1):
// Zero duplicated Owner inbox predicate logic across packages.

export {
  extractImChannel,
  isOwnerInboxMessage,
  isReservedOwnerInboxKind,
  isTrustedOwnerSenderId,
  ownerInboxSqlPredicate,
  parseImSenderId,
  type OwnerInboxMessageInput,
  type ParsedImSenderId,
} from '../../platform/src/owner-inbox.ts';

/**
 * Stable priority expression used by the turn-attempt inbox claim query.
 * Keep this expression in one place so the matching expression index and the
 * claim's ORDER BY clause cannot drift apart.
 */
export function inboxClaimPrioritySql(columnPrefix = ''): string {
  const p = columnPrefix ? `${columnPrefix}.` : '';
  return `CASE
    WHEN ${ownerInboxSqlPredicate(columnPrefix)} THEN 0
    WHEN ${p}read_urgency = 'interrupt' OR ${p}kind IN ('alert', 'engine_halt_alert') THEN 1
    WHEN ${p}read_urgency = 'now' THEN 2
    ELSE 3 END`;
}

export const EXCLUDED_USER_REPLY_KINDS: ReadonlySet<string> = new Set([
  'alarm', 'idle_sweep', 'wait.satisfied', 'issue.read', 'issue.request', 'alert', 'engine_halt_alert', 'system_alert',
]);

export function isIdempotentInboxDedup(key: string, kind: string): boolean {
  return key.startsWith('im:') || key.startsWith('cmid:') ||
    (typeof kind === 'string' && kind.trim().toLowerCase() === 'delegate');
}

/** Covering-index range predicates matching Owner-authored `sender_id` values (`user`/`owner`/`im:*`). */
export const OWNER_AUTHORED_SENDER_RANGES: readonly string[] = [
  `sender_id >= 'user' AND sender_id < 'uses'`,
  `sender_id >= 'owner' AND sender_id < 'ownes'`,
  `sender_id >= 'im:' AND sender_id < 'im;'`,
  `sender_id >= 'IM:' AND sender_id < 'IM;'`,
  `sender_id >= 'Im:' AND sender_id < 'Im;'`,
  `sender_id >= 'iM:' AND sender_id < 'iM;'`,
  `sender_id >= 'U' AND sender_id < 'V'`,
  `sender_id >= 'O' AND sender_id < 'P'`,
  `sender_id < '!'`,
];

/** Direct chat inputs eligible for Stop. Exclude future deliveries, silent CCs and system work. */
export const PENDING_CHAT_INPUT_SQL = `inbox.drained_at IS NULL AND inbox.deliver_at <= ?
  AND ${ownerInboxSqlPredicate('inbox')} AND inbox.kind IN ('user_message', 'user', 'issue_say')
  AND inbox.read_urgency != 'next'`;

/**
 * Single Source of Truth SQL predicate for a non-cancelled inbox row (0 bind parameters).
 * - Excludes pre-due cancellations (`drained_at IS NOT NULL AND drained_at < deliver_at`) without
 *   excluding ordinary post-delivery drains (`drained_at >= deliver_at`).
 * - Excludes payload-cancelled schedules (`$.cancelled = 1` or `$._schedule.cancelled = 1`).
 */
export function nonCancelledInboxSqlPredicate(alias = ''): string {
  const p = alias ? `${alias}.` : '';
  return `(NOT (${p}drained_at IS NOT NULL AND ${p}drained_at < ${p}deliver_at) AND (NOT json_valid(${p}payload) OR (COALESCE(json_extract(${p}payload, '$.cancelled'), 0) != 1 AND COALESCE(json_extract(${p}payload, '$._schedule.cancelled'), 0) != 1)))`;
}

/**
 * Single Source of Truth SQL predicate for a delivered, non-cancelled inbox row against `nowSql`
 * (either `'?'` for a caller-bound `nowMs` or SQLite's current unixepoch expression).
 */
export function deliveredInboxSqlPredicateAt(alias: string, nowSql: string): string {
  const p = alias ? `${alias}.` : '';
  return `((${p}deliver_at <= ${p}created_at OR ${p}deliver_at <= ${nowSql}) AND ${nonCancelledInboxSqlPredicate(alias).slice(1)}`;
}

export function soonFlushedSql(alias = 'inbox'): string {
  return `(json_valid(${alias}.payload) AND json_extract(${alias}.payload, '$._soonFlushedAt') IS NOT NULL)`;
}

// A wall-clock rollback must not hide a committed batch from a reader
// between its wakeup, claim and final drain. Future timers still need a
// committed delivery before they can participate in a batch.
export function inboxDueSql(alias = 'inbox', hasDeliveredAt = true): string {
  return `((${alias}.deliver_at <= ? OR (
    ${alias}.read_urgency = 'soon' AND ${soonFlushedSql(alias)}
    AND (${alias}.deliver_at <= ${alias}.created_at${hasDeliveredAt ? ` OR ${alias}.delivered_at IS NOT NULL` : ''})
  )) AND ${inboxDeliveryReadySql(alias, hasDeliveredAt)})`;
}

// Scheduled delegations require issue binding, and conditional timers require
// a verdict. A reader can reach deliver_at before the timer transaction commits.
export function inboxDeliveryReadySql(alias = 'inbox', hasDeliveredAt = true): string {
  if (!hasDeliveredAt) return `(${alias}.deliver_at <= ${alias}.created_at)`;
  const payload = `${alias}.payload`;
  return `(${alias}.deliver_at <= ${alias}.created_at OR ${alias}.delivered_at IS NOT NULL OR (
    lower(trim(${alias}.kind,${SQL_TRIM_CHARS})) != 'delegate'
    AND CASE WHEN json_valid(${payload}) THEN
      json_extract(${payload}, '$._schedule.kind') IS NOT 'conditional'
      OR json_extract(${payload}, '$.timedOut') IS 1
      OR json_extract(${payload}, '$.conditionSatisfiedAt') IS NOT NULL
    ELSE 1 END
  ))`;
}

// Shared by the timer list and the Kernel's conditional cancellation write.
// Bind the current time at execution, including when a write waited in a batch.
export function pendingScheduledInboxSql(hasDeliveredAt = true): string {
  return `drained_at IS NULL${hasDeliveredAt ? ' AND delivered_at IS NULL' : ''}
  AND deliver_at IS NOT NULL AND deliver_at > ? AND deliver_at > created_at
  AND ${nonCancelledInboxSqlPredicate()}
  AND (NOT json_valid(payload) OR COALESCE(json_extract(payload, '$._schedule.rearmed'), 0) != 1)`;
}

// The settings page excludes owner requests. CLI cancellation also supports
// the sender withdrawing a scheduled request before its first delivery.
export function pendingInboxTimerSql(hasDeliveredAt = true): string {
  return `${pendingScheduledInboxSql(hasDeliveredAt)}
  AND (target_actor_id != 'user' OR (
    json_valid(payload)
    AND COALESCE(json_extract(payload, '$.needsReply'), 0) != 1
    AND json_extract(payload, '$.ownerRequest') IS NULL
  ))`;
}

export const PENDING_SCHEDULED_INBOX_SQL = pendingScheduledInboxSql(true);
export const PENDING_INBOX_TIMER_SQL = pendingInboxTimerSql(true);

export interface InboxPayloadFlags {
  cancelled: boolean;
  cc: boolean;
  quiet: boolean;
}

const DEFAULT_INBOX_PAYLOAD_FLAGS: InboxPayloadFlags = Object.freeze({
  cancelled: false,
  cc: false,
  quiet: false,
});

/**
 * Fast-path JS parser mirroring SQL `deliveredInboxSqlPredicateAt` / `ownerVisibleAiInboxSqlPredicate`
 * payload checks (`cancelled`, `_schedule.cancelled`, `cc`, `signal === 'quiet'`).
 * Invalid JSON returns all-false to match SQL `NOT json_valid(payload)`.
 */
export function parseInboxPayloadFlags(payload: string | null | undefined): InboxPayloadFlags {
  if (
    !payload ||
    (!payload.includes('cancelled') &&
      !payload.includes('"cc"') &&
      !payload.includes('"signal"') &&
      !payload.includes('\\u'))
  ) {
    return DEFAULT_INBOX_PAYLOAD_FLAGS;
  }
  const parsed = safeParseJson(payload);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return DEFAULT_INBOX_PAYLOAD_FLAGS;
  }
  const obj = parsed as Record<string, unknown>;
  const isOne = (v: unknown) => v === true || v === 1;
  const sched = obj._schedule;
  const schedCancelled =
    Boolean(sched && typeof sched === 'object' && !Array.isArray(sched)) &&
    isOne((sched as Record<string, unknown>).cancelled);
  const cancelled = isOne(obj.cancelled) || schedCancelled;
  const cc = isOne(obj.cc);
  const sig = obj.signal;
  const quiet = typeof sig === 'string' && sig.trim().toLowerCase() === 'quiet';
  return { cancelled, cc, quiet };
}
