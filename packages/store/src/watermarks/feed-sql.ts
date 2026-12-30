import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { CLOSED_ISSUE_SQL } from '../issue-status.ts';
import {
  EXCLUDED_USER_REPLY_KINDS,
  deliveredInboxSqlPredicateAt,
  nonCancelledInboxSqlPredicate,
  ownerInboxSqlPredicate,
} from '../owner-inbox.ts';

export const FEED_INBOX_SELECT = `
  seq, target_actor_id, sender_id, kind, ref_id,
  CASE
    WHEN json_valid(payload) THEN COALESCE(
      CASE WHEN NULLIF(TRIM(json_extract(payload, '$.text'), char(9, 10, 11, 12, 13, 32, 160, 12288)), '') IS NOT NULL THEN json_extract(payload, '$.text') END,
      CASE WHEN NULLIF(TRIM(json_extract(payload, '$.body'), char(9, 10, 11, 12, 13, 32, 160, 12288)), '') IS NOT NULL THEN json_extract(payload, '$.body') END,
      CASE WHEN NULLIF(TRIM(json_extract(payload, '$.message'), char(9, 10, 11, 12, 13, 32, 160, 12288)), '') IS NOT NULL THEN json_extract(payload, '$.message') END,
      CASE WHEN NULLIF(TRIM(json_extract(payload, '$.summary'), char(9, 10, 11, 12, 13, 32, 160, 12288)), '') IS NOT NULL THEN json_extract(payload, '$.summary') END,
      ''
    )
    ELSE payload
  END AS feed_text,
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$.about') ELSE NULL END AS feed_about,
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$.replyTo') ELSE NULL END AS feed_reply_to,
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$.turnId') ELSE NULL END AS feed_turn_id,
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$.signal') ELSE NULL END AS feed_signal,
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$.event') ELSE NULL END AS feed_event,
  CASE WHEN kind IN ('alert', 'engine_halt_alert', 'system_alert') AND json_valid(payload) THEN coalesce(
    CASE WHEN json_type(payload, '$.detail') = 'text' THEN nullif(trim(json_extract(payload, '$.detail')), '') END,
    CASE WHEN json_type(payload, '$.reason') = 'text' THEN json_extract(payload, '$.reason') END
  ) END AS feed_detail,
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$.status') ELSE NULL END AS feed_status,
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$.clientMutationId') ELSE NULL END AS feed_cmid,
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$.channel') ELSE NULL END AS feed_channel,
  drained_at,
  created_at
`;

/**
 * Single Source of Truth 0-bind-parameter SQL predicate for a delivered, non-cancelled inbox row
 * using SQLite's wall clock (`unixepoch('subsec') * 1000`). Shared across feed, replies, receipts,
 * and unread projections so future-scheduled or pre-due-cancelled rows NEVER leak prematurely (F03).
 */
export function deliveredInboxNowSqlPredicate(alias = ''): string {
  return deliveredInboxSqlPredicateAt(alias, "CAST(unixepoch('subsec') * 1000 AS INTEGER)");
}

export const USER_OUTBOUND_REPLY_CONTENT_WHERE = `(
  target_actor_id = 'user'
  AND kind NOT IN (${[...EXCLUDED_USER_REPLY_KINDS].map((kind) => `'${kind}'`).join(', ')})
  AND (NOT json_valid(payload) OR COALESCE(json_extract(payload, '$.cc'), 0) != 1)
)`;

export const FEED_INBOX_CONTENT_WHERE = `(
  (
    ${ownerInboxSqlPredicate()}
    OR (target_actor_id = 'user' AND kind NOT IN ('alarm', 'idle_sweep', 'wait.satisfied'))
  )
  AND kind NOT IN ('issue.read', 'issue.request')
  AND (
    NOT json_valid(payload)
    OR (
      COALESCE(json_extract(payload, '$.cc'), 0) != 1
      AND COALESCE(json_extract(payload, '$.cancelled'), 0) != 1
      AND COALESCE(json_extract(payload, '$._schedule.cancelled'), 0) != 1
    )
  )
)`;

export const UNREAD_INBOX_CONTENT_WHERE = `(
  kind NOT IN ('alarm', 'idle_sweep', 'wait.satisfied', 'issue.read')
  AND (NOT json_valid(payload) OR (
    COALESCE(json_extract(payload, '$.cc'), 0) != 1
    AND COALESCE(LOWER(TRIM(CAST(json_extract(payload, '$.signal') AS TEXT))), '') != 'quiet'
  ))
  AND ${nonCancelledInboxSqlPredicate()}
)`;

/**
 * Single Source of Truth SQL for unseen Owner inbox rows per issue (`queryUnreadInfoByIssue`).
 * Splits `console_seen_at IS NULL` from the rare prematurely-seen delayed-row branch
 * (`console_seen_at IS NOT NULL AND deliver_at > created_at AND console_seen_at < deliver_at`)
 * so SQLite binds BOTH leading columns of `idx_inbox_console_unseen(target_actor_id, console_seen_at, seq)`
 * on unscoped reads. Scoped reads aggregate in ref_id order using the partial unread index.
 */
export function buildLatestUnreadSeqByIssueSql(
  seenCol: 'console_seen_at' | 'drained_at',
  opts: { scoped?: boolean; excludeClosed?: boolean; useIndex?: boolean; premature?: boolean } = {},
): string {
  const index = opts.premature
    ? 'idx_inbox_delayed_user'
    : seenCol === 'drained_at'
      ? 'idx_inbox_pending'
      : opts.scoped
        ? 'idx_inbox_unseen_ref'
        : 'idx_inbox_console_unseen';
  const delayedExpr =
    seenCol === 'console_seen_at'
      ? `CASE WHEN deliver_at > created_at THEN 1 ELSE 0 END`
      : `0`;
  const projection = opts.scoped ? `MAX(seq) AS seq, MAX(${delayedExpr})` : `seq, ${delayedExpr}`;
  return `SELECT ref_id, ${projection} AS is_delayed
FROM inbox${opts.useIndex ? ` INDEXED BY ${index}` : ''}
WHERE target_actor_id = 'user'
  AND ${opts.premature ? 'deliver_at > created_at AND (console_seen_at IS NULL OR console_seen_at < deliver_at) AND console_seen_at IS NOT NULL' : `${seenCol} IS NULL`}
  AND +ref_id IS NOT NULL
  ${opts.scoped ? 'AND ref_id IN (SELECT value FROM json_each(?2))' : ''}
  ${opts.excludeClosed ? `AND kind != 'issue.closed' AND NOT EXISTS (
    SELECT 1 FROM issues i
    WHERE i.id = inbox.ref_id
      AND i.status IN ${CLOSED_ISSUE_SQL}
      AND (instr(COALESCE(i.meta, ''), '"closedUnread"') = 0 OR NOT json_valid(i.meta) OR COALESCE(json_extract(i.meta, '$.closedUnread'), 0) != 1)
  )` : ''}
  AND MAX(created_at, deliver_at) >= ?1
  AND (deliver_at <= created_at OR deliver_at <= CAST(unixepoch('subsec') * 1000 AS INTEGER))
  AND ${UNREAD_INBOX_CONTENT_WHERE}
  ${opts.scoped ? 'GROUP BY ref_id' : ''}`;
}

function buildShadowedDelayedInboxWhereBranches(opts?: {
  lockScheduledIndex?: boolean;
  lockDrainedIndex?: boolean;
}): { undrainedWhere: string; drainedWhere: string } {
  const scheduledSeq = opts?.lockScheduledIndex === false ? 'seq' : '+seq';
  const drainedSeq = opts?.lockDrainedIndex === false ? 'seq' : '+seq';
  return {
    undrainedWhere: `drained_at IS NULL
     AND deliver_at IS NOT NULL
     AND deliver_at > ?2
     AND deliver_at <= ?3
     AND deliver_at > created_at
     AND ${scheduledSeq} < ?1
     AND ${FEED_INBOX_CONTENT_WHERE}`,
    drainedWhere: `drained_at IS NOT NULL
     AND drained_at > ?2
     AND drained_at >= deliver_at
     AND deliver_at > ?2
     AND deliver_at <= ?3
     AND deliver_at > created_at
     AND ${drainedSeq} < ?1
     AND ${FEED_INBOX_CONTENT_WHERE}`,
  };
}

/**
 * Single Source of Truth SQL for `stmtCountShadowedDelayedInbox`.
 * Splits `NOT (drained_at IS NOT NULL AND drained_at < deliver_at)` into two disjoint
 * indexed branches so SQLite hits `idx_inbox_scheduled` (`deliver_at > ?2 AND deliver_at <= ?3`)
 * and `idx_inbox_drained_at` (`drained_at > ?2`, implied by `drained_at >= deliver_at > ?2`)
 * instead of scanning all historical `inbox` rows via `seq < ?1`.
 * Parameters: `?1 = seqLimit`, `?2 = baseAt`, `?3 = now`.
 */
export function buildCountShadowedDelayedInboxSql(opts?: {
  lockScheduledIndex?: boolean;
  lockDrainedIndex?: boolean;
}): string {
  const { undrainedWhere, drainedWhere } = buildShadowedDelayedInboxWhereBranches(opts);
  return `SELECT
  (SELECT COUNT(*)
   FROM inbox
   WHERE ${undrainedWhere})
  +
  (SELECT COUNT(*)
   FROM inbox
   WHERE ${drainedWhere})
  AS cnt`;
}

/**
 * Single Source of Truth SQL for `stmtShadowedDelayedInbox`.
 * Mirrors `buildCountShadowedDelayedInboxSql` so `readFeedAfter` hits `idx_inbox_scheduled`
 * and `idx_inbox_drained_at` rather than linearly scanning `seq < ?1`.
 * Parameters: `?1 = seqLimit`, `?2 = baseAt`, `?3 = now`, `?4 = limit`, `?5 = offset`.
 */
export function buildShadowedDelayedInboxSql(opts?: {
  lockScheduledIndex?: boolean;
  lockDrainedIndex?: boolean;
}): string {
  const { undrainedWhere, drainedWhere } = buildShadowedDelayedInboxWhereBranches(opts);
  return `SELECT ${FEED_INBOX_SELECT}
FROM (
  SELECT *
  FROM inbox
  WHERE ${undrainedWhere}
  UNION ALL
  SELECT *
  FROM inbox
  WHERE ${drainedWhere}
)
ORDER BY deliver_at ASC, seq ASC
LIMIT ?4 OFFSET ?5`;
}

// Keep the static part identical to idx_inbox_feed. Only visibility in time
// and pre-delivery drains remain to be checked on the indexed candidates.
const feedInboxWhere = (now: string) => `(
  ${FEED_INBOX_CONTENT_WHERE}
  AND (deliver_at <= created_at OR deliver_at <= ${now})
  AND NOT (drained_at IS NOT NULL AND drained_at < deliver_at)
)`;

export const FEED_INBOX_WHERE = feedInboxWhere("CAST(unixepoch('subsec') * 1000 AS INTEGER)");
export const FEED_INBOX_AT_WHERE = feedInboxWhere('?');

const FEED_HIST_TRIMMED_TEXT_SQL = `TRIM(
  CASE
    WHEN json_valid(meta) AND json_type(meta, '$.content') = 'text' AND length(json_extract(meta, '$.content')) > 0
      THEN json_extract(meta, '$.content')
    ELSE COALESCE(summary, '')
  END,
  char(9, 10, 11, 12, 13, 32, 160, 12288)
)`;

// Only row-local predicates can be stored in the partial index. In particular,
// vNext persists internal deliveries as user turns too, so check the sender here.
export const FEED_HIST_KIND_SQL = `(kind IN ('input', 'say', 'message', 'user'))`;
export const FEED_HIST_CONTENT_WHERE = `(
  (
    kind = 'say'
    OR (
      kind = 'user' AND CASE WHEN json_valid(meta) THEN ${ownerInboxSqlPredicate(undefined, 'messageMeta')} END
    )
    OR (
      kind = 'input'
      AND instr(${FEED_HIST_TRIMMED_TEXT_SQL}, 'stale:') != 1
      AND instr(${FEED_HIST_TRIMMED_TEXT_SQL}, 'context:') != 1
      AND instr(${FEED_HIST_TRIMMED_TEXT_SQL}, 'Master 从记忆里') != 1
      AND instr(${FEED_HIST_TRIMMED_TEXT_SQL}, '[harness') != 1
      AND instr(${FEED_HIST_TRIMMED_TEXT_SQL}, '<harness-') != 1
    )
    OR (kind = 'message' AND CASE WHEN json_valid(meta) THEN
      json_extract(meta, '$.to') = 'user' OR json_extract(meta, '$.kind') = 'report' END)
  )
  AND ${FEED_HIST_TRIMMED_TEXT_SQL} != ''
)`;

// Actor roles and original inbox rows can change independently of messages_meta.
// Recover an Owner turn only while its original delivery is missing.
export const FEED_HIST_WHERE = `(
  ${FEED_HIST_CONTENT_WHERE}
  AND (kind NOT IN ('user', 'input') OR actor_id IN (SELECT id FROM actors WHERE kind = 'root'))
  AND (kind != 'user' OR NOT EXISTS (SELECT 1 FROM inbox WHERE seq = json_extract(meta, '$.inboxSeq')))
)`;

// SQLite orders equal index keys by rowid. Seek within the single true key
// across all four kinds, in either direction, without sorting by created_at.
export const HIST_FEED_ROWS_SQL = `FROM messages_meta INDEXED BY idx_messages_feed_rowid
  WHERE ${FEED_HIST_KIND_SQL} = 1 AND ${FEED_HIST_WHERE}`;

export function prepareHistFeedQuery(db: DatabaseSync, sql: string): StatementSync {
  try {
    return db.prepare(sql);
  } catch (error) {
    // A read-only client may open before the kernel installs or repairs the
    // index. Preserve the old primary-key plan on that schema.
    if (
      !(error instanceof Error) ||
      (error.message !== 'no query solution' && error.message !== 'no such index: idx_messages_feed_rowid')
    ) {
      throw error;
    }
    return db.prepare(sql.replace('INDEXED BY idx_messages_feed_rowid', 'NOT INDEXED'));
  }
}
