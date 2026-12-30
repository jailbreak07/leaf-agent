import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  deliveredInboxSqlPredicateAt,
  EXCLUDED_USER_REPLY_KINDS,
  nonCancelledInboxSqlPredicate,
  ownerInboxSqlPredicate,
  parseInboxPayloadFlags,
} from './owner-inbox.ts';
import {
  forEachChunk,
  getTableColumns,
  getTableIndexes,
  prepareInboxQuery,
  hasTable,
  hasTableColumn,
  openReadOnlyDb,
  readDbVersionSnapshot,
  safeParseJson,
  sqlPlaceholders,
  tryPrepareStatement,
} from './db.ts';
import { CLOSED_ISSUE_SQL } from './issue-status.ts';

export const INBOX_SEQ_BASE = 1_000_000_000;
/** Upper bound for valid raw or composite (`INBOX_SEQ_BASE + rawSeq`) inbox seqs; rejects ms timestamps. */
export const INBOX_SEQ_MAX_VALID = INBOX_SEQ_BASE * 2;
/**
 * Tag & stride for monotonic composite feed cursors (`2^52 + maxInboxSeq * 2^26 + delayedRank`)
 * used when delayed inbox rows (`deliver_at > created_at`) become due after a larger `inbox.seq`
 * was already visible. Fits losslessly within IEEE-754 safe integers (`<= 2^53 - 1`).
 */
export const DELAYED_FEED_CURSOR_TAG = 4_503_599_627_370_496; // 2 ** 52
export const DELAYED_FEED_CURSOR_STRIDE = 67_108_864; // 2 ** 26
export const UNREAD_CUTOVER_KEY = 'i3573_unread_cutover_at';

export interface DecodedFeedCursor {
  readonly kind: 'hist' | 'inbox';
  readonly rowid: number;
  readonly inboxSeq: number;
  readonly delayedRank: number;
  readonly seqPart: number;
}

export function encodeFeedInboxCursor(rawInboxSeq: number, delayedRank = 0): number {
  const seq = Number.isFinite(rawInboxSeq) && rawInboxSeq > 0 ? Math.trunc(rawInboxSeq) : 0;
  if (seq <= 0) return 0;
  const rank = Number.isFinite(delayedRank) && delayedRank > 0 ? Math.trunc(delayedRank) : 0;
  if (rank <= 0 || seq >= DELAYED_FEED_CURSOR_STRIDE || rank >= DELAYED_FEED_CURSOR_STRIDE) {
    return INBOX_SEQ_BASE + seq;
  }
  return DELAYED_FEED_CURSOR_TAG + seq * DELAYED_FEED_CURSOR_STRIDE + rank;
}

export function decodeFeedCursor(cursor: number): DecodedFeedCursor {
  if (!Number.isFinite(cursor) || cursor <= 0) {
    return { kind: 'hist', rowid: 0, inboxSeq: 0, delayedRank: 0, seqPart: 0 };
  }
  const c = Math.floor(cursor);
  if (c >= DELAYED_FEED_CURSOR_TAG) {
    const payload = c - DELAYED_FEED_CURSOR_TAG;
    const inboxSeq = Math.floor(payload / DELAYED_FEED_CURSOR_STRIDE);
    const delayedRank = payload % DELAYED_FEED_CURSOR_STRIDE;
    return {
      kind: 'inbox',
      rowid: INBOX_SEQ_BASE,
      inboxSeq,
      delayedRank,
      seqPart: INBOX_SEQ_BASE + inboxSeq,
    };
  }
  if (c >= INBOX_SEQ_BASE) {
    const inboxSeq = c - INBOX_SEQ_BASE;
    return {
      kind: 'inbox',
      rowid: INBOX_SEQ_BASE,
      inboxSeq,
      delayedRank: 0,
      seqPart: c,
    };
  }
  return { kind: 'hist', rowid: c, inboxSeq: 0, delayedRank: 0, seqPart: c };
}

/**
 * Normalizes a raw or composite feed inbox seq (`INBOX_SEQ_BASE + rawSeq`) back to raw `inbox.seq`.
 * Rejects non-positive values and out-of-range values (such as millisecond timestamps >= 2e9) as `0`.
 */
export function normalizeInboxSeq(seq: number): number {
  if (!Number.isFinite(seq) || seq <= 0) return 0;
  const n = Math.trunc(seq);
  if (n >= INBOX_SEQ_MAX_VALID) return 0;
  return n >= INBOX_SEQ_BASE ? n - INBOX_SEQ_BASE : n;
}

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

export { EXCLUDED_USER_REPLY_KINDS };

export const USER_OUTBOUND_REPLY_CONTENT_WHERE = `(
  target_actor_id = 'user'
  AND kind NOT IN (${[...EXCLUDED_USER_REPLY_KINDS].map(kind => `'${kind}'`).join(', ')})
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

const DELAYED_UNREAD_EXCLUDED_KINDS = new Set(['alarm', 'idle_sweep', 'wait.satisfied', 'issue.read']);

function isDelayedUnreadPayloadExcluded(payload: string | null | undefined): boolean {
  const flags = parseInboxPayloadFlags(payload);
  return flags.cancelled || flags.cc || flags.quiet;
}

interface DelayedUserInboxEntry {
  refId: string;
  deliverAt: number;
  consoleSeenAt: number | null;
}

interface RawDelayedUserInboxRow {
  seq: number;
  ref_id: string | null;
  target_actor_id?: string;
  kind?: string;
  payload?: string;
  deliver_at: number;
  drained_at?: number | null;
  console_seen_at: number | null;
  created_at?: number;
}

const DELAYED_USER_INBOX_PREDICATE_SQL = `AND +ref_id IS NOT NULL
  AND deliver_at > created_at
  AND (console_seen_at IS NULL OR console_seen_at < deliver_at)
  AND NOT (drained_at IS NOT NULL AND drained_at < deliver_at)
  AND kind NOT IN ('alarm', 'idle_sweep', 'wait.satisfied', 'issue.read')
  AND (NOT json_valid(payload) OR (
    COALESCE(json_extract(payload, '$.cc'), 0) != 1
    AND COALESCE(LOWER(TRIM(CAST(json_extract(payload, '$.signal') AS TEXT))), '') != 'quiet'
    AND COALESCE(json_extract(payload, '$.cancelled'), 0) != 1
    AND COALESCE(json_extract(payload, '$._schedule.cancelled'), 0) != 1
  ))`;

/**
 * Single Source of Truth SQL for one-time cold seeding of active (unseen or prematurely-seen)
 * delayed Owner inbox rows (`deliver_at > created_at`).
 */
export function buildDelayedUserInboxColdSql(indexed = false): string {
  return `SELECT seq, ref_id, deliver_at, console_seen_at
FROM inbox${indexed ? ' INDEXED BY idx_inbox_delayed_user' : ''}
WHERE target_actor_id = 'user'
  ${DELAYED_USER_INBOX_PREDICATE_SQL}`;
}

/**
 * Single Source of Truth SQL for O(delta) catch-up of active delayed Owner inbox rows.
 * Locks `INTEGER PRIMARY KEY (rowid > ?)` via `+target_actor_id` and `+ref_id`.
 */
export function buildDelayedUserInboxDeltaSql(): string {
  return `SELECT seq, ref_id, deliver_at, console_seen_at
FROM inbox
WHERE seq > ?
  AND +target_actor_id = 'user'
  ${DELAYED_USER_INBOX_PREDICATE_SQL}`;
}

/**
 * Single Source of Truth primary-key lookup SQL for verifying a tracked delayed Owner inbox row
 * without dynamically compiling `WHERE seq IN (...)` statements.
 */
export function buildDelayedUserInboxBySeqSql(): string {
  return `SELECT seq, ref_id, target_actor_id, kind, payload, deliver_at, drained_at, console_seen_at, created_at
FROM inbox
WHERE seq = ?`;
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
    if (!(error instanceof Error) ||
        (error.message !== 'no query solution' && error.message !== 'no such index: idx_messages_feed_rowid')) {
      throw error;
    }
    return db.prepare(sql.replace('INDEXED BY idx_messages_feed_rowid', 'NOT INDEXED'));
  }
}

function buildActorSelectCols(flags: { hasIssueId: boolean; hasStatusLine: boolean; hasHoldReason: boolean }): string {
  const issueCol = flags.hasIssueId ? 'issue_id' : 'NULL AS issue_id';
  const statusLineCol = flags.hasStatusLine ? 'status_line' : 'NULL AS status_line';
  const holdReasonCol = flags.hasHoldReason ? 'hold_reason' : 'NULL AS hold_reason';
  // The latest actual assignment, independent of progress, drain and review status.
  const delegatedAt = flags.hasIssueId ? `CASE WHEN actors.kind = 'worker' AND actors.issue_id IS NOT NULL THEN (
    SELECT ib.created_at FROM inbox ib
    WHERE ib.ref_id = actors.issue_id AND ib.target_actor_id = actors.id
      AND ib.sender_id = actors.parent_id AND ib.kind = 'delegate'
      AND ${deliveredInboxNowSqlPredicate('ib')}
    ORDER BY ib.seq DESC LIMIT 1
  ) END` : 'NULL';
  return `id, kind, name, parent_id, project_id, ${issueCol}, ${delegatedAt} AS delegatedAt, status, ${statusLineCol}, ${holdReasonCol}, model, work_dir, budget_cents, spent_cents, updated_at`;
}
/**
 * Bounded SQL projection for issue list queries (`includeBody !== true`): avoids transferring
 * unbounded `i.body` text across SQLite -> JS -> JSON while preserving `makeIssuePreview(..., 300)`
 * and `hasBody` semantics (trims ASCII whitespace, NBSP, and CJK ideographic space).
 */
const ISSUE_LIST_BODY_PREVIEW_SQL =
  `'' AS body, SUBSTR(TRIM(COALESCE(i.body, ''), char(9, 10, 11, 12, 13, 32, 160, 12288)), 1, 300) AS body_preview`;
/**
 * Bounded SQL projection for bootstrap issue queries: transfers full `i.body` ONLY when
 * it contains `![[` artifact embeds (needed by `extractIssueArtifactTabs`), and otherwise
 * projects a trimmed 300-char preview so multi-KiB issue bodies do not bloat `/api/bootstrap`.
 */
const ISSUE_BOOTSTRAP_BODY_SQL =
  `CASE WHEN instr(COALESCE(i.body, ''), '![[') > 0 THEN i.body ELSE SUBSTR(TRIM(COALESCE(i.body, ''), char(9, 10, 11, 12, 13, 32, 160, 12288)), 1, 300) END AS body`;

export function buildIssueColumnVariants(flags: {
  hasCreatedBy: boolean;
  hasOwnerSignal: boolean;
  hasExposure: boolean;
}): { plain: string; aliased: string; list: string; bootstrap: string } {
  const base = flags.hasCreatedBy
    ? 'id, num, title, body, status, priority, assignee_id, parent_id, created_by, participants, defer_until, created_at, updated_at, meta'
    : 'id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta';
  const plain =
    base +
    (flags.hasOwnerSignal ? ', owner_signal, notify_at' : '') +
    (flags.hasExposure ? ', owner_exposed_at' : '');
  const cols = plain.split(', ');
  return {
    plain,
    aliased: cols.map((c) => `i.${c}`).join(', '),
    list: cols.map((c) => (c === 'body' ? ISSUE_LIST_BODY_PREVIEW_SQL : `i.${c}`)).join(', '),
    bootstrap: cols.map((c) => (c === 'body' ? ISSUE_BOOTSTRAP_BODY_SQL : `i.${c}`)).join(', '),
  };
}

export function buildOpenIssuesBootstrapSql(aliasedCols: string, hasOwnerRequests: boolean): string {
  // needs_reply is an unresolved, delivered Owner request, even on a todo.
  // Databases predating owner_requests only have the issue status.
  const active = hasOwnerRequests
    ? `i.status <> 'todo' OR EXISTS (
         SELECT 1 FROM owner_requests r LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
         WHERE r.issue_id = i.id AND r.resolved_at IS NULL
           AND (ib.seq IS NULL OR ${deliveredInboxNowSqlPredicate('ib')})
       )`
    : "i.status <> 'todo'";
  // Stream each tier from idx_issues_open_sort. A single ORDER BY CASE would
  // sort the whole backlog, including issue bodies, before applying the limit.
  const tier = (predicate: string) => `
      SELECT ${aliasedCols}
      FROM issues i
      WHERE i.status NOT IN ${CLOSED_ISSUE_SQL} AND (${predicate})
      ORDER BY i.priority ASC, i.updated_at DESC, i.num DESC`;
  return `SELECT * FROM (${tier(active)})
       UNION ALL
       SELECT * FROM (${tier(`NOT (${active})`)})
       LIMIT ?`;
}

export function buildAllIssuesBootstrapSql(aliasedCols: string): string {
  return `SELECT ${aliasedCols}
       FROM issues i
       ORDER BY i.updated_at DESC
       LIMIT ?`;
}

export function buildBootstrapActiveActorsSql(actorCols: string): string {
  return `SELECT ${actorCols} FROM actors
       WHERE kind = 'root' OR status NOT IN ('exited', 'closed', 'killed')
       ORDER BY updated_at DESC`;
}

export const BOOTSTRAP_RECENT_EXITED_ACTOR_NAMES_SQL = `SELECT id, name FROM actors
       WHERE kind != 'root' AND status IN ('exited', 'closed', 'killed')
       ORDER BY updated_at DESC
       LIMIT ?`;

export interface ReadOnlyStoreContextOptions {
  dbPath: string;
  tracesDir: string;
  buildId?: string;
  busyTimeoutMs?: number;
  cacheSizeKb?: number;
  /** Optional pre-opened read-only SQLite handle (caller retains ownership on close). */
  db?: DatabaseSync;
  /** Exclude closed issues (unless marked `closedUnread`) from `queryUnreadInfoByIssue`. */
  excludeClosedFromUnread?: boolean;
}

export interface RoActorRow {
  id: string;
  kind: string;
  name: string;
  parent_id: string | null;
  project_id: string | null;
  issue_id: string | null;
  delegatedAt?: number | null;
  status: string;
  status_line?: string | null;
  hold_reason?: string | null;
  model: string | null;
  work_dir: string | null;
  budget_cents: number;
  spent_cents: number;
  updated_at: number;
}

export interface MessagesMetaWatermarkParts {
  maxRowid: number;
  count: number;
  msgSyncSeq: number;
}

export interface OwnerIssueStateRecord {
  issueId: string;
  lastReadSeq: number;
  lastReadAt: number;
  manualUnread: boolean;
  starred: boolean;
  tabSeen: Record<string, number>;
  updatedAt: number;
}

interface RawOwnerIssueStateRow {
  issue_id: string;
  last_read_seq: number;
  last_read_at: number;
  manual_unread: number;
  starred?: number;
  tab_seen_json: string;
  updated_at: number;
}

const FORBIDDEN_TAB_SEEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function parseTabSeenJson(raw: string | null | undefined): Record<string, number> {
  if (!raw || raw === '{}') return {};
  const parsed = safeParseJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!k || FORBIDDEN_TAB_SEEN_KEYS.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      out[k] = Math.trunc(v);
    }
  }
  return out;
}

function mapOwnerIssueStateRow(row: RawOwnerIssueStateRow): OwnerIssueStateRecord {
  return {
    issueId: row.issue_id,
    lastReadSeq: normalizeInboxSeq(Number(row.last_read_seq ?? 0)),
    lastReadAt: Number(row.last_read_at ?? 0),
    manualUnread: Number(row.manual_unread ?? 0) === 1,
    starred: Number(row.starred ?? 0) === 1,
    tabSeen: parseTabSeenJson(row.tab_seen_json),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

const OWNER_STATE_CHUNK_SIZE = 500;

/**
 * Shared read-only SQLite handle, lazy schema probing, watermark queries,
 * and core prepared statements for Layer-1 read-only projections.
 */
export class ReadOnlyStoreContext {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly tracesDir: string;
  readonly buildId: string;
  readonly hasInboxDeliveredAt: boolean;
  private readonly _hasOwnerSignalCols: boolean;
  private readonly _hasOwnerIssueStateTable: boolean;
  private readonly _hasOwnerIssueStateStarredCol: boolean;
  private readonly issueColumns: { plain: string; aliased: string; list: string; bootstrap: string };
  private readonly _consoleSeenCol: 'console_seen_at' | 'drained_at';
  private readonly _actorSelectCols: string;
  readonly stmtActorById: StatementSync;
  private readonly unreadStatements = new Map<string, StatementSync>();
  private _cachedUnreadCutoverAt: number | null = null;
  private _stmtDbEpoch: StatementSync | null = null;
  private _stmtSyncMinSeqWithMeta: StatementSync | null = null;
  private _stmtSyncMinSeqOnly: StatementSync | null = null;
  private _delayedUserInboxDv = -1;
  private _delayedUserInboxSv = -1;
  private _delayedUserInboxTc = -1;
  private _delayedUserInboxLastSeq = -1;
  private _delayedUserInboxMinSeq = 0;
  private readonly _delayedUserInboxBySeq = new Map<number, DelayedUserInboxEntry>();
  private _stmtDelayedUserInboxCold: StatementSync | null = null;
  private _stmtDelayedUserInboxDelta: StatementSync | null = null;
  private _stmtDelayedUserInboxBySeq: StatementSync | null = null;
  private readonly stmtInboxSeqBounds: StatementSync;
  private readonly stmtKernelMetaTableExists: StatementSync;

  readonly stmtDataVersion: StatementSync;
  readonly stmtMaxSyncSeq: StatementSync;
  readonly stmtMaxInboxSeq: StatementSync;
  readonly stmtLatestVisibleFeedInbox: StatementSync;
  readonly stmtInboxBaseAtBySeq: StatementSync;
  readonly stmtInboxFallbackImmediateBaseAt: StatementSync;
  readonly stmtInboxFallbackAnyBaseAt: StatementSync;
  readonly stmtCountShadowedDelayedInbox: StatementSync;
  readonly hasInboxFeedIndex: boolean;
  private readonly inboxIndexes: Set<string>;
  readonly hasInboxScheduledIndex: boolean;
  readonly hasInboxDrainedAtIndex: boolean;
  readonly stmtMaxHistFeedRowid: StatementSync;
  readonly stmtMaxMessagesMetaRowid: StatementSync;
  readonly stmtCountMessagesMeta: StatementSync;
  readonly stmtMaxMessageSyncSeq: StatementSync;
  readonly stmtRootActorId: StatementSync;
  readonly stmtCountIssuesByState: StatementSync;
  readonly stmtMessageById: StatementSync;

  private readonly ownsDb: boolean;
  private readonly _excludeClosedFromUnread: boolean;
  private closed = false;

  constructor(opts: ReadOnlyStoreContextOptions) {
    this.dbPath = opts.dbPath;
    this.tracesDir = opts.tracesDir;
    this.buildId = opts.buildId ?? 'leaf-agent';
    this.ownsDb = !opts.db;
    this._excludeClosedFromUnread = opts.excludeClosedFromUnread === true;
    this.db =
      opts.db ??
      openReadOnlyDb(opts.dbPath, {
        busyTimeoutMs: opts.busyTimeoutMs ?? 5000,
        cacheSizeKb: opts.cacheSizeKb ?? 8192,
      });

    this.stmtKernelMetaTableExists = this.db.prepare(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kernel_meta' LIMIT 1`,
    );
    const inboxCols = getTableColumns(this.db, 'inbox');
    this._consoleSeenCol = inboxCols.has('console_seen_at') ? 'console_seen_at' : 'drained_at';
    this.hasInboxDeliveredAt = inboxCols.has('delivered_at');
    const actorCols = getTableColumns(this.db, 'actors');
    this._actorSelectCols = buildActorSelectCols({
      hasIssueId: actorCols.has('issue_id'),
      hasStatusLine: actorCols.has('status_line'),
      hasHoldReason: actorCols.has('hold_reason'),
    });
    const issueCols = getTableColumns(this.db, 'issues');
    this._hasOwnerSignalCols = issueCols.has('owner_signal') && issueCols.has('notify_at');
    this._hasOwnerIssueStateTable = hasTable(this.db, 'owner_issue_state');
    this._hasOwnerIssueStateStarredCol =
      this._hasOwnerIssueStateTable && hasTableColumn(this.db, 'owner_issue_state', 'starred');
    this.issueColumns = buildIssueColumnVariants({
      hasCreatedBy: issueCols.has('created_by'),
      hasOwnerSignal: this._hasOwnerSignalCols,
      hasExposure: issueCols.has('owner_exposed_at'),
    });

    const inboxIndexNames = getTableIndexes(this.db, 'inbox');
    this.stmtDataVersion = this.db.prepare(`PRAGMA data_version`);
    this.stmtInboxSeqBounds = this.db.prepare(
      `SELECT COALESCE((SELECT MIN(seq) FROM inbox), 0) AS min_seq, COALESCE((SELECT MAX(seq) FROM inbox), 0) AS max_seq`,
    );
    this.stmtMaxSyncSeq = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions`,
    );
    this.stmtMaxInboxSeq = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS seq FROM inbox`,
    );
    this.stmtLatestVisibleFeedInbox = prepareInboxQuery(this.db,
      `SELECT seq, MAX(created_at, deliver_at) AS base_at
       FROM inbox${inboxIndexNames.has('idx_inbox_feed') ? ' INDEXED BY idx_inbox_feed' : ''}
       WHERE ${FEED_INBOX_AT_WHERE}
       ORDER BY seq DESC
       LIMIT 1`,
    );
    this.stmtInboxBaseAtBySeq = this.db.prepare(
      `SELECT MAX(created_at, deliver_at) AS base_at FROM inbox WHERE seq = ?`,
    );
    this.stmtInboxFallbackImmediateBaseAt = this.db.prepare(
      `SELECT COALESCE(MAX(created_at), 0) AS base_at
       FROM inbox
       WHERE seq <= ? AND deliver_at <= created_at`,
    );
    this.stmtInboxFallbackAnyBaseAt = this.db.prepare(
      `SELECT COALESCE(MAX(created_at), 0) AS base_at
       FROM inbox
       WHERE seq <= ?`,
    );
    this.inboxIndexes = inboxIndexNames;
    this.hasInboxFeedIndex = inboxIndexNames.has('idx_inbox_feed');
    this.hasInboxScheduledIndex = inboxIndexNames.has('idx_inbox_scheduled');
    this.hasInboxDrainedAtIndex = inboxIndexNames.has('idx_inbox_drained_at');
    this.stmtCountShadowedDelayedInbox = this.db.prepare(
      buildCountShadowedDelayedInboxSql({
        lockScheduledIndex: this.hasInboxScheduledIndex,
        lockDrainedIndex: this.hasInboxDrainedAtIndex,
      }),
    );
    this.stmtMaxHistFeedRowid = prepareHistFeedQuery(this.db,
      `SELECT COALESCE((SELECT rowid ${HIST_FEED_ROWS_SQL} ORDER BY rowid DESC LIMIT 1), 0) AS rowid`,
    );
    this.stmtMaxMessagesMetaRowid = this.db.prepare(
      `SELECT COALESCE(MAX(rowid), 0) AS rowid FROM messages_meta`,
    );
    this.stmtCountMessagesMeta = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM messages_meta`,
    );
    this.stmtMaxMessageSyncSeq = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS seq
       FROM sync_actions
       WHERE entity_type = 'message'`,
    );
    this.stmtRootActorId = this.db.prepare(
      `SELECT id FROM actors WHERE kind = 'root' ORDER BY updated_at DESC LIMIT 1`,
    );
    this.stmtActorById = this.db.prepare(`SELECT ${this._actorSelectCols} FROM actors WHERE id = ?`);
    this.stmtCountIssuesByState = this.db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status NOT IN ${CLOSED_ISSUE_SQL} THEN 1 ELSE 0 END), 0) AS open_cnt,
         COALESCE(SUM(CASE WHEN status IN ${CLOSED_ISSUE_SQL} THEN 1 ELSE 0 END), 0) AS closed_cnt,
         COUNT(*) AS total_cnt
       FROM issues`,
    );
    this.stmtMessageById = this.db.prepare(
      `SELECT id, actor_id, role, kind, summary, trace_id, created_at, meta
       FROM messages_meta
       WHERE id = ?`,
    );
  }

  private prepareLatestUnreadSeqByIssue(col: 'console_seen_at' | 'drained_at', scoped: boolean): StatementSync {
    const excludeClosed = this.excludeClosedFromUnread;
    const byRef = 'idx_inbox_unseen_ref';
    const delayed = 'idx_inbox_delayed_user';
    const useIndex =
      col === 'drained_at'
        ? this.inboxIndexes.has('idx_inbox_pending')
        : scoped && this.inboxIndexes.has(byRef);
    const query = buildLatestUnreadSeqByIssueSql(col, {
      scoped, excludeClosed,
      useIndex,
    });
    if (!excludeClosed || col !== 'console_seen_at') return prepareInboxQuery(this.db, query);
    // Gateway filters closed issues and notifications in both branches
    // of the same snapshot, including pre-due reads below the issue cursor.
    const premature = buildLatestUnreadSeqByIssueSql(col, {
      scoped, excludeClosed, premature: true,
      useIndex: this.inboxIndexes.has(delayed),
    });
    return prepareInboxQuery(this.db, `${query} UNION ALL ${premature}`);
  }

  protected get excludeClosedFromUnread(): boolean { return this._excludeClosedFromUnread; }

  private ensureDelayedUserInboxStmts(): {
    stmtCold: StatementSync;
    stmtDelta: StatementSync;
    stmtBySeq: StatementSync;
  } {
    if (!this._stmtDelayedUserInboxCold) {
      this._stmtDelayedUserInboxCold = prepareInboxQuery(this.db,
        buildDelayedUserInboxColdSql(this.inboxIndexes.has('idx_inbox_delayed_user')),
      );
    }
    if (!this._stmtDelayedUserInboxDelta) {
      this._stmtDelayedUserInboxDelta = this.db.prepare(buildDelayedUserInboxDeltaSql());
    }
    if (!this._stmtDelayedUserInboxBySeq) {
      this._stmtDelayedUserInboxBySeq = this.db.prepare(buildDelayedUserInboxBySeqSql());
    }
    return {
      stmtCold: this._stmtDelayedUserInboxCold,
      stmtDelta: this._stmtDelayedUserInboxDelta,
      stmtBySeq: this._stmtDelayedUserInboxBySeq,
    };
  }

  /**
   * Returns current number of tracked active delayed Owner inbox entries (for tests/diagnostics).
   */
  getDelayedUserInboxCacheSize(): number {
    return this._delayedUserInboxBySeq.size;
  }

  private syncDelayedUserInboxSeqs(cutoverAt: number): void {
    const { dataVersion: dv, schemaVersion: sv, totalChanges: tc } =
      readDbVersionSnapshot(this.db) ?? { dataVersion: 0, schemaVersion: 0, totalChanges: 0 };

    const schemaChanged = this._delayedUserInboxSv !== -1 && this._delayedUserInboxSv !== sv;
    if (schemaChanged) {
      this._stmtDelayedUserInboxCold = null;
      this._stmtDelayedUserInboxDelta = null;
      this._stmtDelayedUserInboxBySeq = null;
    }

    if (
      this._delayedUserInboxLastSeq >= 0 &&
      !schemaChanged &&
      this._delayedUserInboxDv === dv &&
      this._delayedUserInboxSv === sv &&
      this._delayedUserInboxTc === tc
    ) {
      if (cutoverAt > 0 && this._delayedUserInboxBySeq.size > 0) {
        for (const [seq, entry] of this._delayedUserInboxBySeq) {
          if (entry.deliverAt < cutoverAt) {
            this._delayedUserInboxBySeq.delete(seq);
          }
        }
      }
      return;
    }

    const { stmtCold, stmtDelta, stmtBySeq } = this.ensureDelayedUserInboxStmts();

    const setCandidate = (r: RawDelayedUserInboxRow) => {
      const refId = r.ref_id;
      if (!refId) return;
      const deliverAt = Number(r.deliver_at);
      if (cutoverAt > 0 && deliverAt < cutoverAt) return;
      const consoleSeenAt =
        r.console_seen_at !== null && r.console_seen_at !== undefined
          ? Number(r.console_seen_at)
          : null;
      if (consoleSeenAt !== null && consoleSeenAt >= deliverAt) return;
      this._delayedUserInboxBySeq.set(Number(r.seq), { refId, deliverAt, consoleSeenAt });
    };

    const rebuild = () => {
      this._delayedUserInboxBySeq.clear();
      const bounds = this.stmtInboxSeqBounds.get() as { min_seq: number; max_seq: number } | undefined;
      let maxSeq = Number(bounds?.max_seq ?? 0);
      const minSeq = Number(bounds?.min_seq ?? 0);
      if (maxSeq > 0) {
        const rows = stmtCold.all() as unknown as RawDelayedUserInboxRow[];
        for (const r of rows) {
          const s = Number(r.seq);
          if (s > maxSeq) maxSeq = s;
          setCandidate(r);
        }
      }
      this._delayedUserInboxLastSeq = maxSeq;
      this._delayedUserInboxMinSeq = minSeq;
      this._delayedUserInboxDv = dv;
      this._delayedUserInboxSv = sv;
      this._delayedUserInboxTc = tc;
    };

    if (this._delayedUserInboxLastSeq < 0 || schemaChanged) {
      rebuild();
      return;
    }

    const bounds = this.stmtInboxSeqBounds.get() as { min_seq: number; max_seq: number } | undefined;
    const minSeq = Number(bounds?.min_seq ?? 0);
    const maxSeq = Number(bounds?.max_seq ?? 0);

    if (maxSeq < this._delayedUserInboxLastSeq || (this._delayedUserInboxMinSeq > 0 && minSeq > this._delayedUserInboxMinSeq)) {
      rebuild();
      return;
    }

    const existingSeqs = [...this._delayedUserInboxBySeq.keys()];

    if (maxSeq > this._delayedUserInboxLastSeq) {
      const delta = stmtDelta.all(this._delayedUserInboxLastSeq) as unknown as RawDelayedUserInboxRow[];
      for (const r of delta) {
        const s = Number(r.seq);
        if (s > this._delayedUserInboxLastSeq) this._delayedUserInboxLastSeq = s;
        setCandidate(r);
      }
      if (maxSeq > this._delayedUserInboxLastSeq) this._delayedUserInboxLastSeq = maxSeq;
    }

    // Re-verify existing tracked delayed seqs using a single pre-prepared primary-key
    // statement (zero dynamic `WHERE seq IN (...)` recompilation) and evict deleted, properly-read,
    // cancelled, excluded, or pre-cutover rows so the cache remains strictly bounded.
    for (const seq of existingSeqs) {
      const row = stmtBySeq.get(seq) as RawDelayedUserInboxRow | undefined;
      if (!row) {
        this._delayedUserInboxBySeq.delete(seq);
        continue;
      }
      const deliverAt = Number(row.deliver_at);
      const createdAt = Number(row.created_at ?? 0);
      const drainedAt =
        row.drained_at !== null && row.drained_at !== undefined ? Number(row.drained_at) : null;
      const consoleSeenAt =
        row.console_seen_at !== null && row.console_seen_at !== undefined
          ? Number(row.console_seen_at)
          : null;
      const normKind = typeof row.kind === 'string' ? row.kind.trim().toLowerCase() : '';
      const stillEligible =
        row.target_actor_id === 'user' &&
        Boolean(row.ref_id) &&
        deliverAt > createdAt &&
        (consoleSeenAt === null || consoleSeenAt < deliverAt) &&
        !(drainedAt !== null && drainedAt < deliverAt) &&
        !(cutoverAt > 0 && deliverAt < cutoverAt) &&
        !DELAYED_UNREAD_EXCLUDED_KINDS.has(normKind) &&
        !isDelayedUnreadPayloadExcluded(row.payload);
      if (!stillEligible) {
        this._delayedUserInboxBySeq.delete(seq);
      } else {
        this._delayedUserInboxBySeq.set(seq, {
          refId: row.ref_id!,
          deliverAt,
          consoleSeenAt,
        });
      }
    }

    this._delayedUserInboxMinSeq = minSeq;
    this._delayedUserInboxDv = dv;
    this._delayedUserInboxSv = sv;
    this._delayedUserInboxTc = tc;
  }

  hasOwnerSignalCols(): boolean {
    return this._hasOwnerSignalCols;
  }

  hasOwnerIssueStateTable(): boolean {
    return this._hasOwnerIssueStateTable;
  }

  get issueSelectCols(): string {
    return this.issueColumns.plain;
  }

  get aliasedIssueSelectCols(): string {
    return this.issueColumns.aliased;
  }

  get aliasedIssueListSelectCols(): string {
    return this.issueColumns.list;
  }

  getUnreadCutoverAt(): number {
    if (this._cachedUnreadCutoverAt !== null && this._cachedUnreadCutoverAt > 0) {
      return this._cachedUnreadCutoverAt;
    }
    if (!this.stmtKernelMetaTableExists.get()) return 0;
    try {
      const row = this.db
        .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
        .get(UNREAD_CUTOVER_KEY) as { val?: string } | undefined;
      const parsed = row?.val !== undefined ? Number(row.val) : 0;
      if (Number.isFinite(parsed) && parsed > 0) {
        this._cachedUnreadCutoverAt = Math.trunc(parsed);
        return this._cachedUnreadCutoverAt;
      }
    } catch {
      // Gracefully fall back to 0 on legacy DBs without kernel_meta
    }
    return 0;
  }

  batchLoadOwnerIssueState(issueIds?: readonly string[]): Map<string, OwnerIssueStateRecord> {
    const out = new Map<string, OwnerIssueStateRecord>();
    if (!this._hasOwnerIssueStateTable) return out;
    const starCol = this._hasOwnerIssueStateStarredCol ? 'starred' : '0 AS starred';
    const loadChunk = (chunk?: readonly string[]) => {
      const whereSql = chunk ? `WHERE issue_id IN (${sqlPlaceholders(chunk.length)})` : '';
      const rows = this.db
        .prepare(
          `SELECT issue_id, last_read_seq, last_read_at, manual_unread, ${starCol}, tab_seen_json, updated_at
           FROM owner_issue_state
           ${whereSql}`,
        )
        .all(...(chunk ?? [])) as unknown as RawOwnerIssueStateRow[];
      for (const r of rows) {
        out.set(r.issue_id, mapOwnerIssueStateRow(r));
      }
    };
    if (issueIds === undefined) loadChunk();
    else forEachChunk(issueIds, OWNER_STATE_CHUNK_SIZE, loadChunk);
    return out;
  }

  getOwnerIssueState(issueId: string): OwnerIssueStateRecord | null {
    if (!issueId || !this._hasOwnerIssueStateTable) return null;
    const starCol = this._hasOwnerIssueStateStarredCol ? 'starred' : '0 AS starred';
    const row = this.db
      .prepare(
        `SELECT issue_id, last_read_seq, last_read_at, manual_unread, ${starCol}, tab_seen_json, updated_at
         FROM owner_issue_state
         WHERE issue_id = ? LIMIT 1`,
      )
      .get(issueId) as unknown as RawOwnerIssueStateRow | undefined;
    return row ? mapOwnerIssueStateRow(row) : null;
  }

  /**
   * Batched `GROUP BY ref_id` over `idx_inbox_console_unseen` returning the latest unseen
   * Owner inbox seq per issue, strictly excluding `payload.signal = 'quiet'`, `cc = 1`, and
   * undelivered/pre-due-cancelled rows (F03).
   */
  queryLatestUnreadSeqByIssue(issueIds?: readonly string[]): Map<string, number> {
    const { latestUnreadSeqs } = this.queryUnreadInfoByIssue(issueIds);
    return latestUnreadSeqs;
  }

  /**
   * Returns BOTH latest unseen seq per issue AND the set of issues that have an unseen delayed
   * delivery (`deliver_at > created_at AND console_seen_at IS NULL`) so delayed holes where
   * `seq <= lastReadSeq` still project a Console unread red-dot (F04).
   */
  queryUnreadInfoByIssue(issueIds?: readonly string[]): {
    latestUnreadSeqs: Map<string, number>;
    unseenDelayedIssues: Set<string>;
  } {
    if (issueIds?.length === 0) return { latestUnreadSeqs: new Map(), unseenDelayedIssues: new Set() };
    const col = this.resolveConsoleSeenCol();
    const cutoverAt = this.getUnreadCutoverAt();
    const key = `${col}:${issueIds !== undefined}`;
    let stmt = this.unreadStatements.get(key);
    if (!stmt) {
      stmt = this.prepareLatestUnreadSeqByIssue(col, issueIds !== undefined);
      this.unreadStatements.set(key, stmt);
    }
    const rows = (issueIds ? stmt.all(cutoverAt, JSON.stringify(issueIds)) : stmt.all(cutoverAt)) as unknown as Array<{
      ref_id: string | null;
      seq: number;
      is_delayed?: number;
    }>;
    const filterSet = issueIds !== undefined ? new Set(issueIds) : null;
    const latestUnreadSeqs = new Map<string, number>();
    const unseenDelayedIssues = new Set<string>();
    const foldRow = (refId: string | null, seq: number, isDelayed: boolean) => {
      if (!refId) return;
      if (filterSet && !filterSet.has(refId)) return;
      const prev = latestUnreadSeqs.get(refId);
      if (prev === undefined || seq > prev) {
        latestUnreadSeqs.set(refId, seq);
      }
      if (isDelayed) {
        unseenDelayedIssues.add(refId);
      }
    };
    for (const r of rows) {
      foldRow(r.ref_id, Number(r.seq), Number(r.is_delayed ?? 0) > 0);
    }
    if (!this.excludeClosedFromUnread && col === 'console_seen_at') {
      this.syncDelayedUserInboxSeqs(cutoverAt);
      if (this._delayedUserInboxBySeq.size > 0) {
        const nowMs = Date.now();
        for (const [seq, entry] of this._delayedUserInboxBySeq) {
          if (
            entry.consoleSeenAt !== null &&
            entry.consoleSeenAt < entry.deliverAt &&
            entry.deliverAt <= nowMs &&
            entry.deliverAt >= cutoverAt
          ) {
            foldRow(entry.refId, seq, true);
          }
        }
      }
    }
    return { latestUnreadSeqs, unseenDelayedIssues };
  }

  get consoleSeenCol(): 'console_seen_at' | 'drained_at' {
    return this._consoleSeenCol;
  }

  resolveConsoleSeenCol(): 'console_seen_at' | 'drained_at' {
    return this._consoleSeenCol;
  }

  resolveActorSelectCols(): string {
    return this._actorSelectCols;
  }

  get actorSelectCols(): string {
    return this._actorSelectCols;
  }

  getDataVersion(): number {
    const row = this.stmtDataVersion.get() as { data_version: number } | undefined;
    return Number(row?.data_version ?? 0);
  }

  getDbEpoch(): string | null {
    if (!this._stmtDbEpoch) {
      if (!this.stmtKernelMetaTableExists.get()) return null;
      this._stmtDbEpoch = this.db.prepare(`SELECT val FROM kernel_meta WHERE key = 'db_epoch' LIMIT 1`);
    }
    try {
      const row = this._stmtDbEpoch.get() as { val?: unknown } | undefined;
      return typeof row?.val === 'string' && row.val.trim().length > 0 ? row.val.trim() : null;
    } catch {
      return null;
    }
  }

  getLatestInboxSeq(): number {
    const row = this.stmtMaxInboxSeq.get() as { seq: number };
    return Number(row.seq);
  }

  getInboxCursorBaseAt(rawSeq: number): number {
    if (!Number.isFinite(rawSeq) || rawSeq <= 0) return 0;
    const seq = Math.trunc(rawSeq);
    const exact = this.stmtInboxBaseAtBySeq.get(seq) as { base_at: number } | undefined;
    if (exact) return Number(exact.base_at);
    const imm = this.stmtInboxFallbackImmediateBaseAt.get(seq) as { base_at: number } | undefined;
    if (imm && Number(imm.base_at) > 0) return Number(imm.base_at);
    const anyRow = this.stmtInboxFallbackAnyBaseAt.get(seq) as { base_at: number } | undefined;
    return Number(anyRow?.base_at ?? 0);
  }

  countShadowedDelayedInbox(rawSeq: number, baseAt?: number, now = Date.now()): number {
    if (!Number.isFinite(rawSeq) || rawSeq <= 1) return 0;
    const seq = Math.trunc(rawSeq);
    const effectiveBaseAt = baseAt ?? this.getInboxCursorBaseAt(seq);
    if (!Number.isFinite(effectiveBaseAt) || !Number.isFinite(now) || effectiveBaseAt >= now) {
      return 0;
    }
    const row = this.stmtCountShadowedDelayedInbox.get(seq, effectiveBaseAt, now) as { cnt: number };
    return Number(row.cnt);
  }

  resolveInboxFeedCursor(rawSeq: number, baseAt?: number, now = Date.now()): number {
    if (!Number.isFinite(rawSeq) || rawSeq <= 0) return 0;
    const seq = Math.trunc(rawSeq);
    const delayedRank = this.countShadowedDelayedInbox(seq, baseAt, now);
    return encodeFeedInboxCursor(seq, delayedRank);
  }

  getLatestFeedSeq(): number {
    const now = Date.now();
    const latestInbox = this.stmtLatestVisibleFeedInbox.get(now) as
      | { seq: number; base_at: number }
      | undefined;
    if (latestInbox) {
      return this.resolveInboxFeedCursor(Number(latestInbox.seq), Number(latestInbox.base_at), now);
    }
    const histRow = this.stmtMaxHistFeedRowid.get() as { rowid: number };
    return Number(histRow.rowid);
  }

  getRootActorId(): string {
    const row = this.stmtRootActorId.get() as { id: string } | undefined;
    return row?.id ?? 'root';
  }

  getLatestSyncSeq(): number {
    const row = this.stmtMaxSyncSeq.get() as { seq: number };
    return Number(row.seq);
  }

  getSyncMinSeq(): number {
    if (!this._stmtSyncMinSeqWithMeta && this.stmtKernelMetaTableExists.get()) {
      this._stmtSyncMinSeqWithMeta = tryPrepareStatement(
        this.db,
        `SELECT COALESCE((SELECT MIN(seq) FROM sync_actions), 0) AS min_seq,
                COALESCE((SELECT CAST(val AS INTEGER) FROM kernel_meta WHERE key = 'min_retained_sync_seq' LIMIT 1), 0) AS retained_seq`,
      );
    }
    if (this._stmtSyncMinSeqWithMeta) {
      try {
        const row = this._stmtSyncMinSeqWithMeta.get() as { min_seq?: number; retained_seq?: number } | undefined;
        const tableMin = Number(row?.min_seq ?? 0);
        const wm = Number(row?.retained_seq ?? 0);
        return Math.max(Number.isFinite(tableMin) ? tableMin : 0, Number.isFinite(wm) && wm > 0 ? wm : 0);
      } catch {
        // Fallback below if kernel_meta becomes unavailable
      }
    }
    if (!this._stmtSyncMinSeqOnly) {
      this._stmtSyncMinSeqOnly = tryPrepareStatement(
        this.db,
        `SELECT COALESCE(MIN(seq), 0) AS min_seq FROM sync_actions`,
      );
    }
    if (!this._stmtSyncMinSeqOnly) return 0;
    const row = this._stmtSyncMinSeqOnly.get() as { min_seq?: number } | undefined;
    const tableMin = Number(row?.min_seq ?? 0);
    return Number.isFinite(tableMin) ? tableMin : 0;
  }

  getMessagesMetaWatermarkParts(): MessagesMetaWatermarkParts {
    const r1 = this.stmtMaxMessagesMetaRowid.get() as { rowid: number };
    const r2 = this.stmtCountMessagesMeta.get() as { cnt: number };
    const r3 = this.stmtMaxMessageSyncSeq.get() as { seq: number };
    return {
      maxRowid: Number(r1.rowid),
      count: Number(r2.cnt),
      msgSyncSeq: Number(r3.seq),
    };
  }

  getActorRow(id: string): RoActorRow | null {
    const row = this.stmtActorById.get(id) as unknown as RoActorRow | undefined;
    return row ?? null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDb) {
      this.db.close();
    }
  }
}
