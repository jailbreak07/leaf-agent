import { FEED_INBOX_CONTENT_WHERE } from '../watermarks.ts';

export interface IssueInboxRow {
  seq: number;
  ref_id: string;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  created_at: number;
  drained_at: number | null;
}

export interface ScheduledSeqRow {
  seq: number;
  deliver_at: number;
}

export const SCHEDULED_LOOKAHEAD_LIMIT = 256;

/**
 * Pairwise-disjoint, exhaustive ASCII `sender_id` ranges covering every string that can match
 * `ownerInboxSqlPredicate()` (`LOWER(TRIM(sender_id)) IN ('user', 'owner')` or `im:...`),
 * including mixed-case variants like `uSeR`/`oWnEr`.
 * Each branch hits `idx_inbox_sender_created_seq_desc` as a covering index `SEARCH`.
 */
export const OWNER_AUTHORED_SENDER_RANGES: readonly string[] = [
  `sender_id >= 'u' AND sender_id < 'v'`,
  `sender_id >= 'o' AND sender_id < 'p'`,
  `sender_id >= 'im:' AND sender_id < 'im;'`,
  `sender_id >= 'IM:' AND sender_id < 'IM;'`,
  `sender_id >= 'Im:' AND sender_id < 'Im;'`,
  `sender_id >= 'iM:' AND sender_id < 'iM;'`,
  `sender_id >= 'U' AND sender_id < 'V'`,
  `sender_id >= 'O' AND sender_id < 'P'`,
  `sender_id < '!'`,
];

/**
 * Single Source of Truth SQL for fetching the latest visible feed inbox row for a single issue.
 * Uses `idx_inbox_ref_id (ref_id=?)` in reverse implicit rowid (`seq DESC`) order with `LIMIT 1`.
 * Parameters: `?1 = ref_id`, `?2 = nowMs`.
 */
export function buildLatestIssueInboxForIssueSql(): string {
  return `SELECT seq, ref_id, target_actor_id, sender_id, kind, created_at, drained_at
FROM inbox
WHERE ref_id IS NOT NULL
  AND ref_id = ?1
  AND (deliver_at <= created_at OR deliver_at <= ?2)
  AND NOT (drained_at IS NOT NULL AND drained_at < deliver_at)
  AND ${FEED_INBOX_CONTENT_WHERE}
ORDER BY seq DESC
LIMIT 1`;
}

/**
 * Single Source of Truth SQL for incremental delta sync of new issue-linked inbox rows.
 * Uses `+ref_id IS NOT NULL` to lock `INTEGER PRIMARY KEY (rowid > ?1)` and avoid `idx_inbox_ref_id` hijack.
 * Parameters: `?1 = lastSeq`, `?2 = nowMs`.
 */
export function buildLatestIssueInboxDeltaSql(): string {
  return `SELECT seq, ref_id, target_actor_id, sender_id, kind, created_at, drained_at
FROM inbox NOT INDEXED
WHERE seq > ?1
  AND +ref_id IS NOT NULL
  AND (deliver_at <= created_at OR deliver_at <= ?2)
  AND NOT (drained_at IS NOT NULL AND drained_at < deliver_at)
  AND ${FEED_INBOX_CONTENT_WHERE}
ORDER BY seq ASC`;
}

/**
 * Single Source of Truth SQL for probing upcoming undrained scheduled issue inbox rows.
 * Uses partial index `idx_inbox_scheduled(deliver_at ASC) WHERE drained_at IS NULL AND deliver_at IS NOT NULL`
 * with `+ref_id IS NOT NULL` so SQLite never scans all historical `idx_inbox_ref_id` rows.
 * Parameters: `?1 = nowMs`.
 */
export function buildNextScheduledIssueInboxUndrainedSql(): string {
  return `SELECT seq, deliver_at
FROM inbox
WHERE drained_at IS NULL
  AND deliver_at IS NOT NULL
  AND deliver_at > ?1
  AND deliver_at > created_at
  AND +ref_id IS NOT NULL
  AND ${FEED_INBOX_CONTENT_WHERE}
ORDER BY deliver_at ASC
LIMIT ${SCHEDULED_LOOKAHEAD_LIMIT}`;
}

/**
 * Single Source of Truth SQL for probing upcoming future-drained scheduled issue inbox rows.
 * Uses partial index `idx_inbox_drained_at(drained_at) WHERE drained_at IS NOT NULL` (`drained_at >= deliver_at > ?1`).
 * Parameters: `?1 = nowMs`.
 */
export function buildNextScheduledIssueInboxDrainedSql(): string {
  return `SELECT seq, deliver_at
FROM inbox
WHERE drained_at IS NOT NULL
  AND drained_at > ?1
  AND drained_at >= deliver_at
  AND deliver_at > ?1
  AND deliver_at > created_at
  AND +ref_id IS NOT NULL
  AND ${FEED_INBOX_CONTENT_WHERE}
LIMIT ${SCHEDULED_LOOKAHEAD_LIMIT}`;
}

function buildDueScheduledIssueInboxSql(drained: boolean, lockIndex: boolean): string {
  const seqExpr = lockIndex ? '+seq' : 'seq';
  const drainedPred = drained
    ? `drained_at IS NOT NULL
  AND drained_at >= ?1
  AND drained_at >= deliver_at`
    : `drained_at IS NULL
  AND deliver_at IS NOT NULL`;
  return `SELECT seq, ref_id, target_actor_id, sender_id, kind, created_at, drained_at
FROM inbox
WHERE ${drainedPred}
  AND deliver_at >= ?1
  AND deliver_at <= ?2
  AND deliver_at > created_at
  AND ${seqExpr} <= ?3
  AND +ref_id IS NOT NULL
  AND ${FEED_INBOX_CONTENT_WHERE}`;
}

/**
 * Single Source of Truth SQL for incremental catch-up of newly-due undrained scheduled rows.
 * Hits `idx_inbox_scheduled (deliver_at >= ?1 AND deliver_at <= ?2)` without clearing the index cache.
 * Parameters: `?1 = fromDeliverAt`, `?2 = nowMs`, `?3 = maxSeq`.
 */
export function buildDueScheduledIssueInboxUndrainedSql(lockScheduledIndex = true): string {
  return buildDueScheduledIssueInboxSql(false, lockScheduledIndex);
}

/**
 * Single Source of Truth SQL for incremental catch-up of newly-due drained scheduled rows.
 * Hits `idx_inbox_drained_at (drained_at >= ?1)` without clearing the index cache.
 * Parameters: `?1 = fromDeliverAt`, `?2 = nowMs`, `?3 = maxSeq`.
 */
export function buildDueScheduledIssueInboxDrainedSql(lockDrainedIndex = true): string {
  return buildDueScheduledIssueInboxSql(true, lockDrainedIndex);
}
