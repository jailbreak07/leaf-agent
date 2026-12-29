// Owner 2-Section Left-Rail Projection & Read-Only helpers for
// `owner_requests` and `issue_close_events`.
// Pure read-only SQLite queries, 100% backward-compatible with legacy DBs.

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  forEachChunk,
  getTableIndexes,
  hasTable,
  hasTableColumn,
  parseJsonObject,
  readDbVersionSnapshot,
  sqlPlaceholders,
  withPinnedDbSchema,
} from './db.ts';
import {
  isClosedIssueStatus,
  resolveEffectiveOwnerSignal,
  type OwnerSignal,
  type OwnerSignalIssueInput,
} from './issue-status.ts';
import {
  OWNER_AUTHORED_SENDER_RANGES,
  deliveredInboxSqlPredicateAt,
  isTrustedOwnerSenderId,
  nonCancelledInboxSqlPredicate,
  ownerInboxSqlPredicate,
  parseInboxPayloadFlags,
} from './owner-inbox.ts';
import {
  UNREAD_CUTOVER_KEY,
  deliveredInboxNowSqlPredicate,
  normalizeInboxSeq,
  parseTabSeenJson,
  type OwnerIssueStateRecord,
} from './watermarks.ts';

export { nonCancelledInboxSqlPredicate };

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

interface RawOwnerRailInboxRow {
  seq: number;
  ref_id: string | null;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  payload: string;
  deliver_at: number;
  drained_at: number | null;
  console_seen_at: number | null;
  created_at: number;
}

interface ImmediateOwnerRailAgg {
  hasOwnerActivity: boolean;
  seq: number;
  createdAt: number;
}

interface DelayedOwnerRailEntry {
  seq: number;
  refId: string;
  deliverAt: number;
  createdAt: number;
  consoleSeenAt: number | null;
  isPendingEligibleAi: boolean;
  isTimelineVisible: boolean;
  hasOwnerActivity: boolean;
}

interface OwnerRailInboxIndex {
  dv: number;
  sv: number;
  tc: number;
  hasConsoleSeenCol: boolean;
  hasSenderCreatedIndex: boolean;
  hasConsoleUnseenIndex: boolean;
  lastSeq: number;
  lastOwnerRelevantSeq: number;
  minSeq: number;
  userRowCount: number;
  ownerAuthoredCount: number | null;
  immediateByIssue: Map<string, ImmediateOwnerRailAgg>;
  delayedBySeq: Map<number, DelayedOwnerRailEntry>;
  delayedSeqsByIssue: Map<string, Set<number>>;
  stmtSeqBounds: StatementSync;
  stmtUserCountAt: StatementSync;
  stmtOwnerAuthoredCountBranches: StatementSync[];
  stmtColdUserTarget: StatementSync;
  stmtColdOwnerAuthored: StatementSync;
  stmtDelta: StatementSync;
  stmtInboxBySeq: StatementSync;
  stmtUnseenDelayedUser: StatementSync | null;
}

const ownerRailInboxIndexByDb = new WeakMap<DatabaseSync, OwnerRailInboxIndex>();
const OWNER_RAIL_IM_SENDER_RE = /^im:/i;

/**
 * Single Source of Truth SQL for cold-loading Owner-targeted (`target_actor_id = 'user'`) inbox rows
 * for `queryOwnerLeftRail`. Hits `idx_inbox_console_unseen` / `idx_inbox_pending` instead of
 * scanning all historical rows via `ref_id IN (...)`.
 */
export function buildOwnerRailUserInboxSql(hasConsoleSeenCol: boolean): string {
  const consoleSeenExpr = hasConsoleSeenCol ? 'console_seen_at' : 'NULL AS console_seen_at';
  return `SELECT seq, ref_id, target_actor_id, sender_id, kind, payload, deliver_at, drained_at, ${consoleSeenExpr}, created_at
FROM inbox
WHERE target_actor_id = 'user'
  AND +ref_id IS NOT NULL
  AND LOWER(TRIM(COALESCE(kind, ''))) NOT IN (${OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL})`;
}

/**
 * Single Source of Truth SQL for cold-loading Owner-authored `issue_say` / `issue.closed` inbox rows
 * (`target_actor_id != 'user'`) for `queryOwnerLeftRail`. Each `UNION ALL` branch hits
 * `idx_inbox_sender_created_seq_desc` (`sender_id` range seek) with zero full-table scan.
 */
export function buildOwnerRailOwnerAuthoredInboxSql(
  hasConsoleSeenCol: boolean,
  hasSenderCreatedIndex = true,
): string {
  const consoleSeenExpr = hasConsoleSeenCol ? 'console_seen_at' : 'NULL AS console_seen_at';
  if (!hasSenderCreatedIndex) {
    return `SELECT seq, ref_id, target_actor_id, sender_id, kind, payload, deliver_at, drained_at, ${consoleSeenExpr}, created_at
FROM inbox
WHERE +ref_id IS NOT NULL
  AND target_actor_id != 'user'
  AND kind IN ('issue_say', 'issue.closed', 'user_message')
  AND (LOWER(TRIM(COALESCE(sender_id, ''))) IN ('user', 'owner') OR sender_id LIKE 'im:%')`;
  }
  const branch = (senderRangeSql: string) =>
    `SELECT seq, ref_id, target_actor_id, sender_id, kind, payload, deliver_at, drained_at, ${consoleSeenExpr}, created_at
FROM inbox
WHERE ${senderRangeSql}
  AND +ref_id IS NOT NULL
  AND target_actor_id != 'user'
  AND kind IN ('issue_say', 'issue.closed', 'user_message')`;
  return OWNER_AUTHORED_SENDER_RANGES.map(branch).join('\nUNION ALL\n');
}

/**
 * Single Source of Truth SQL for incremental O(delta) `queryOwnerLeftRail` inbox catch-up.
 * Locks `INTEGER PRIMARY KEY (rowid > ?1)` via `+ref_id IS NOT NULL`.
 */
export function buildOwnerRailInboxDeltaSql(hasConsoleSeenCol: boolean): string {
  const consoleSeenExpr = hasConsoleSeenCol ? 'console_seen_at' : 'NULL AS console_seen_at';
  return `SELECT seq, ref_id, target_actor_id, sender_id, kind, payload, deliver_at, drained_at, ${consoleSeenExpr}, created_at
FROM inbox
WHERE seq > ?1
  AND +ref_id IS NOT NULL
  AND (
    target_actor_id = 'user'
    OR (
      kind IN ('issue_say', 'issue.closed', 'user_message')
      AND (LOWER(TRIM(COALESCE(sender_id, ''))) IN ('user', 'owner') OR sender_id LIKE 'im:%')
    )
  )
  AND LOWER(TRIM(COALESCE(kind, ''))) NOT IN (${OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL})
ORDER BY seq ASC`;
}

interface ClassifiedOwnerRailRow {
  seq: number;
  refId: string;
  deliverAt: number;
  createdAt: number;
  consoleSeenAt: number | null;
  isDelayed: boolean;
  isPendingEligibleAi: boolean;
  isTimelineVisible: boolean;
  hasOwnerActivity: boolean;
}

function containsDeliverable(payload: string): boolean {
  if (!payload.includes('deliverables') && !payload.includes('\\u')) return false;
  const message = parseJsonObject(payload);
  return [message?.text, message?.body, message?.summary].some(
    value => typeof value === 'string' && (value.includes('![[deliverables/') || value.includes('/deliverables/')),
  );
}

function classifyOwnerRailInboxRow(row: RawOwnerRailInboxRow): ClassifiedOwnerRailRow | null {
  const refId = row.ref_id;
  if (!refId) return null;
  const rawKind = row.kind ?? '';
  const normKind = rawKind.trim().toLowerCase();
  if (OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS.has(normKind)) return null;

  const deliverAt = Number(row.deliver_at);
  const createdAt = Number(row.created_at);
  const drainedAt =
    row.drained_at !== null && row.drained_at !== undefined ? Number(row.drained_at) : null;
  if (drainedAt !== null && drainedAt < deliverAt) return null;

  const flags = parseInboxPayloadFlags(row.payload);
  if (flags.cancelled) return null;

  const rawSender = row.sender_id ?? '';
  const normSender = rawSender.trim().toLowerCase();
  const isOwnerSender =
    normSender === 'user' || normSender === 'owner' || OWNER_RAIL_IM_SENDER_RE.test(rawSender);
  const isUserTarget = row.target_actor_id === 'user';

  const isPendingEligibleAi =
    isUserTarget && !isOwnerSender && normKind !== 'issue.closed' && !flags.cc && !flags.quiet;
  const isTimelineVisible =
    (isUserTarget && (rawKind === 'issue.closed' || (!flags.cc && !flags.quiet))) ||
    (isOwnerSender && (rawKind === 'issue_say' || rawKind === 'issue.closed' || rawKind === 'user_message') && !flags.cc);

  if (!isPendingEligibleAi && !isTimelineVisible) return null;

  const consoleSeenAt =
    row.console_seen_at !== null && row.console_seen_at !== undefined
      ? Number(row.console_seen_at)
      : null;

  return {
    seq: Number(row.seq),
    refId,
    deliverAt,
    createdAt,
    consoleSeenAt,
    isDelayed: deliverAt > createdAt,
    isPendingEligibleAi,
    isTimelineVisible,
    hasOwnerActivity:
      isTimelineVisible &&
      (isOwnerSender || isPendingEligibleAi || (isUserTarget && containsDeliverable(row.payload))),
  };
}

function foldImmediateOwnerRailRow(
  immediateByIssue: Map<string, ImmediateOwnerRailAgg>,
  c: ClassifiedOwnerRailRow,
): void {
  let agg = immediateByIssue.get(c.refId);
  if (!agg) {
    agg = { seq: 0, createdAt: 0, hasOwnerActivity: false };
    immediateByIssue.set(c.refId, agg);
  }
  agg.hasOwnerActivity ||= c.hasOwnerActivity;
  if (c.isPendingEligibleAi && c.seq > agg.seq) {
    agg.seq = c.seq;
  }
  if (c.isTimelineVisible) {
    const ts = Math.max(c.createdAt, c.deliverAt);
    if (ts > agg.createdAt) agg.createdAt = ts;
  }
}

function setDelayedOwnerRailEntry(idx: OwnerRailInboxIndex, c: ClassifiedOwnerRailRow): void {
  const prev = idx.delayedBySeq.get(c.seq);
  if (prev && prev.refId !== c.refId) {
    const prevSet = idx.delayedSeqsByIssue.get(prev.refId);
    if (prevSet) {
      prevSet.delete(c.seq);
      if (prevSet.size === 0) idx.delayedSeqsByIssue.delete(prev.refId);
    }
  }
  idx.delayedBySeq.set(c.seq, {
    seq: c.seq,
    refId: c.refId,
    deliverAt: c.deliverAt,
    createdAt: c.createdAt,
    consoleSeenAt: c.consoleSeenAt,
    isPendingEligibleAi: c.isPendingEligibleAi,
    isTimelineVisible: c.isTimelineVisible,
    hasOwnerActivity: c.hasOwnerActivity,
  });
  let seqSet = idx.delayedSeqsByIssue.get(c.refId);
  if (!seqSet) {
    seqSet = new Set();
    idx.delayedSeqsByIssue.set(c.refId, seqSet);
  }
  seqSet.add(c.seq);
}

function removeDelayedOwnerRailEntry(idx: OwnerRailInboxIndex, seq: number): void {
  const prev = idx.delayedBySeq.get(seq);
  if (!prev) return;
  idx.delayedBySeq.delete(seq);
  const seqSet = idx.delayedSeqsByIssue.get(prev.refId);
  if (seqSet) {
    seqSet.delete(seq);
    if (seqSet.size === 0) idx.delayedSeqsByIssue.delete(prev.refId);
  }
}

function shouldFoldDelayedIntoImmediate(
  idx: Pick<OwnerRailInboxIndex, 'hasConsoleSeenCol'>,
  c: Pick<DelayedOwnerRailEntry, 'deliverAt' | 'consoleSeenAt' | 'isPendingEligibleAi'>,
  evalNowMs: number,
): boolean {
  if (c.deliverAt > evalNowMs) return false;
  if (!c.isPendingEligibleAi) return true;
  if (!idx.hasConsoleSeenCol) return true;
  return c.consoleSeenAt !== null && c.consoleSeenAt >= c.deliverAt;
}

function ingestOwnerRailInboxRow(
  idx: OwnerRailInboxIndex,
  row: RawOwnerRailInboxRow,
  evalNowMs: number,
): void {
  const c = classifyOwnerRailInboxRow(row);
  if (!c) return;
  if (c.isDelayed && !shouldFoldDelayedIntoImmediate(idx, c, evalNowMs)) {
    setDelayedOwnerRailEntry(idx, c);
  } else {
    removeDelayedOwnerRailEntry(idx, c.seq);
    foldImmediateOwnerRailRow(idx.immediateByIssue, c);
  }
}

function countUserRowsAt(
  idx: OwnerRailInboxIndex,
  prevSeq: number,
  currSeq: number,
): { prevCnt: number; totalCnt: number } {
  const row = idx.stmtUserCountAt.get(prevSeq, currSeq) as
    | { prev_cnt?: number; total_cnt?: number }
    | undefined;
  return {
    prevCnt: Number(row?.prev_cnt ?? 0),
    totalCnt: Number(row?.total_cnt ?? 0),
  };
}

function countOwnerAuthoredRowsAt(
  idx: OwnerRailInboxIndex,
  prevSeq: number,
  currSeq: number,
): { prevCnt: number; totalCnt: number } | null {
  if (!idx.hasSenderCreatedIndex) return null;
  let prevCnt = 0;
  let totalCnt = 0;
  for (const stmt of idx.stmtOwnerAuthoredCountBranches) {
    const row = stmt.get(prevSeq, currSeq) as
      | { prev_cnt?: number; total_cnt?: number }
      | undefined;
    prevCnt += Number(row?.prev_cnt ?? 0);
    totalCnt += Number(row?.total_cnt ?? 0);
  }
  return { prevCnt, totalCnt };
}

function createOwnerRailInboxIndex(db: DatabaseSync): OwnerRailInboxIndex {
  const hasConsoleSeenCol = hasTableColumn(db, 'inbox', 'console_seen_at');
  const consoleSeenExpr = hasConsoleSeenCol ? 'console_seen_at' : 'NULL AS console_seen_at';
  const indexNames = getTableIndexes(db, 'inbox');
  const hasSenderCreatedIndex = indexNames.has('idx_inbox_sender_created_seq_desc');
  const hasConsoleUnseenIndex = indexNames.has('idx_inbox_console_unseen');
  const stmtOwnerAuthoredCountBranches = hasSenderCreatedIndex
    ? OWNER_AUTHORED_SENDER_RANGES.map((rangeSql) =>
        db.prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN seq <= ?1 THEN 1 ELSE 0 END), 0) AS prev_cnt,
             COUNT(*) AS total_cnt
           FROM inbox
           WHERE ${rangeSql} AND seq <= ?2`,
        ),
      )
    : [];
  const stmtUnseenDelayedUser =
    hasConsoleSeenCol && hasConsoleUnseenIndex
      ? db.prepare(
          `SELECT seq, ref_id, target_actor_id, sender_id, kind, payload, deliver_at, drained_at, console_seen_at, created_at
           FROM inbox
           WHERE target_actor_id = 'user'
             AND console_seen_at IS NULL
             AND +ref_id IS NOT NULL
             AND deliver_at > created_at`,
        )
      : null;
  return {
    dv: -1,
    sv: -1,
    tc: -1,
    hasConsoleSeenCol,
    hasSenderCreatedIndex,
    hasConsoleUnseenIndex,
    lastSeq: -1,
    lastOwnerRelevantSeq: 0,
    minSeq: 0,
    userRowCount: 0,
    ownerAuthoredCount: null,
    immediateByIssue: new Map(),
    delayedBySeq: new Map(),
    delayedSeqsByIssue: new Map(),
    stmtSeqBounds: db.prepare(
      `SELECT COALESCE(MIN(seq), 0) AS min_seq, COALESCE(MAX(seq), 0) AS max_seq FROM inbox`,
    ),
    stmtUserCountAt: db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN seq <= ?1 THEN 1 ELSE 0 END), 0) AS prev_cnt,
         COUNT(*) AS total_cnt
       FROM inbox
       WHERE target_actor_id = 'user' AND seq <= ?2`,
    ),
    stmtOwnerAuthoredCountBranches,
    stmtColdUserTarget: db.prepare(buildOwnerRailUserInboxSql(hasConsoleSeenCol)),
    stmtColdOwnerAuthored: db.prepare(
      buildOwnerRailOwnerAuthoredInboxSql(hasConsoleSeenCol, hasSenderCreatedIndex),
    ),
    stmtDelta: db.prepare(buildOwnerRailInboxDeltaSql(hasConsoleSeenCol)),
    stmtInboxBySeq: db.prepare(
      `SELECT seq, ref_id, target_actor_id, sender_id, kind, payload, deliver_at, drained_at, ${consoleSeenExpr}, created_at
       FROM inbox
       WHERE seq = ?`,
    ),
    stmtUnseenDelayedUser,
  };
}

function rebuildOwnerRailInboxIndex(idx: OwnerRailInboxIndex, evalNowMs: number): void {
  idx.immediateByIssue.clear();
  idx.delayedBySeq.clear();
  idx.delayedSeqsByIssue.clear();
  const bounds = idx.stmtSeqBounds.get() as { min_seq: number; max_seq: number } | undefined;
  let maxSeq = Number(bounds?.max_seq ?? 0);
  let maxOwnerRelevantSeq = 0;
  const minSeq = Number(bounds?.min_seq ?? 0);
  for (const r of idx.stmtColdUserTarget.iterate() as unknown as Iterable<RawOwnerRailInboxRow>) {
    const seq = Number(r.seq);
    if (seq > maxSeq) maxSeq = seq;
    if (seq > maxOwnerRelevantSeq) maxOwnerRelevantSeq = seq;
    ingestOwnerRailInboxRow(idx, r, evalNowMs);
  }
  for (const r of idx.stmtColdOwnerAuthored.iterate() as unknown as Iterable<RawOwnerRailInboxRow>) {
    const seq = Number(r.seq);
    if (seq > maxSeq) maxSeq = seq;
    if (seq > maxOwnerRelevantSeq) maxOwnerRelevantSeq = seq;
    ingestOwnerRailInboxRow(idx, r, evalNowMs);
  }
  idx.lastSeq = maxSeq;
  idx.lastOwnerRelevantSeq = maxOwnerRelevantSeq;
  idx.minSeq = minSeq;
  idx.userRowCount = countUserRowsAt(idx, maxSeq, maxSeq).totalCnt;
  const ownerCounts = countOwnerAuthoredRowsAt(idx, maxSeq, maxSeq);
  idx.ownerAuthoredCount = ownerCounts ? ownerCounts.totalCnt : null;
}

function pruneSettledDelayedEntries(idx: OwnerRailInboxIndex, evalNowMs: number): void {
  if (idx.delayedBySeq.size === 0) return;
  for (const [seq, d] of idx.delayedBySeq) {
    if (shouldFoldDelayedIntoImmediate(idx, d, evalNowMs)) {
      removeDelayedOwnerRailEntry(idx, seq);
      foldImmediateOwnerRailRow(idx.immediateByIssue, {
        ...d,
        isDelayed: false,
      });
    }
  }
}

function getOrSyncOwnerRailInboxIndex(db: DatabaseSync, evalNowMs: number): OwnerRailInboxIndex {
  let idx = ownerRailInboxIndexByDb.get(db);
  if (!idx) {
    idx = createOwnerRailInboxIndex(db);
    ownerRailInboxIndexByDb.set(db, idx);
  }
  const { dataVersion: dv, schemaVersion: sv, totalChanges: tc } =
    readDbVersionSnapshot(db) ?? { dataVersion: 0, schemaVersion: 0, totalChanges: 0 };

  if (idx.sv !== -1 && idx.sv !== sv) {
    idx = createOwnerRailInboxIndex(db);
    ownerRailInboxIndexByDb.set(db, idx);
  }

  if (idx.lastSeq < 0) {
    rebuildOwnerRailInboxIndex(idx, evalNowMs);
    idx.dv = dv;
    idx.sv = sv;
    idx.tc = tc;
    return idx;
  }

  if (idx.dv === dv && idx.sv === sv && idx.tc === tc) {
    pruneSettledDelayedEntries(idx, evalNowMs);
    return idx;
  }

  const bounds = idx.stmtSeqBounds.get() as { min_seq: number; max_seq: number } | undefined;
  const minSeq = Number(bounds?.min_seq ?? 0);
  const maxSeq = Number(bounds?.max_seq ?? 0);

  // Routine RetentionGc deletes old consumed non-Owner rows, advancing `minSeq` (and
  // occasionally lowering `maxSeq` if a trailing internal row was pruned) without touching
  // any Owner-relevant row. When covering-index counts for both `target_actor_id = 'user'`
  // and Owner-authored senders are available, only rebuild if the Owner-relevant watermark
  // regressed or those Owner-relevant counts actually dropped; fall back to `minSeq` guard
  // solely on legacy schemas lacking `idx_inbox_sender_created_seq_desc`.
  const hasFullOwnerCountGuard = idx.hasSenderCreatedIndex && idx.ownerAuthoredCount !== null;
  const watermarkRegressed = hasFullOwnerCountGuard
    ? maxSeq < idx.lastOwnerRelevantSeq ||
      (maxSeq === 0 && (idx.userRowCount > 0 || (idx.ownerAuthoredCount ?? 0) > 0))
    : maxSeq < idx.lastSeq || (idx.minSeq > 0 && minSeq > idx.minSeq);
  if (watermarkRegressed) {
    rebuildOwnerRailInboxIndex(idx, evalNowMs);
    idx.dv = dv;
    idx.sv = sv;
    idx.tc = tc;
    return idx;
  }

  const prevLastSeq = idx.lastSeq;
  const delta: RawOwnerRailInboxRow[] = [];
  let newLastSeq = maxSeq > prevLastSeq ? maxSeq : Math.min(prevLastSeq, maxSeq);
  let newOwnerRelevantSeq = idx.lastOwnerRelevantSeq;
  if (maxSeq > prevLastSeq) {
    for (const r of idx.stmtDelta.iterate(prevLastSeq) as unknown as Iterable<RawOwnerRailInboxRow>) {
      const seq = Number(r.seq);
      if (seq > newLastSeq) newLastSeq = seq;
      if (seq > newOwnerRelevantSeq) newOwnerRelevantSeq = seq;
      delta.push(r);
    }
  }

  // Detect ANY Owner-relevant mid-stream DELETE (e.g. dedupKey replacement deleting an older
  // user/Owner seq while inserting a newer seq, or direct recall DELETE) via atomic covering-index
  // row counts at seq <= prevLastSeq. Non-Owner RetentionGc deletions leave both counts intact.
  const countUpperSeq = Math.max(prevLastSeq, newLastSeq);
  const userCounts = countUserRowsAt(idx, prevLastSeq, countUpperSeq);
  const ownerCounts = countOwnerAuthoredRowsAt(idx, prevLastSeq, countUpperSeq);
  const midStreamDeleteDetected =
    userCounts.prevCnt !== idx.userRowCount ||
    (ownerCounts !== null &&
      idx.ownerAuthoredCount !== null &&
      ownerCounts.prevCnt !== idx.ownerAuthoredCount);
  if (midStreamDeleteDetected) {
    rebuildOwnerRailInboxIndex(idx, evalNowMs);
    idx.dv = dv;
    idx.sv = sv;
    idx.tc = tc;
    return idx;
  }

  for (const r of delta) {
    ingestOwnerRailInboxRow(idx, r, evalNowMs);
  }
  idx.lastSeq = newLastSeq;
  idx.lastOwnerRelevantSeq = newOwnerRelevantSeq;
  idx.userRowCount = userCounts.totalCnt;
  idx.ownerAuthoredCount = ownerCounts ? ownerCounts.totalCnt : null;

  // Re-verify tracked delayed seqs using a single pre-prepared primary-key statement
  // (zero dynamic `WHERE seq IN (...)` recompilation) and evict deleted, cancelled, non-delayed,
  // or already-delivered+seen rows (folding settled rows into `immediateByIssue`).
  if (idx.delayedBySeq.size > 0) {
    const seqs = [...idx.delayedBySeq.keys()];
    for (const seq of seqs) {
      const r = idx.stmtInboxBySeq.get(seq) as RawOwnerRailInboxRow | undefined;
      if (!r) {
        removeDelayedOwnerRailEntry(idx, seq);
        continue;
      }
      const c = classifyOwnerRailInboxRow(r);
      if (!c) {
        removeDelayedOwnerRailEntry(idx, seq);
      } else if (!c.isDelayed || shouldFoldDelayedIntoImmediate(idx, c, evalNowMs)) {
        removeDelayedOwnerRailEntry(idx, seq);
        foldImmediateOwnerRailRow(idx.immediateByIssue, c);
      } else {
        setDelayedOwnerRailEntry(idx, c);
      }
    }
  }

  // Re-ingest any delayed user inbox row whose `console_seen_at` was rolled back to NULL
  // after it was previously folded/evicted (bounded indexed lookup via `idx_inbox_console_unseen`).
  if (idx.stmtUnseenDelayedUser) {
    for (const r of idx.stmtUnseenDelayedUser.iterate() as unknown as Iterable<RawOwnerRailInboxRow>) {
      const seq = Number(r.seq);
      if (seq <= idx.lastSeq && !idx.delayedBySeq.has(seq)) {
        ingestOwnerRailInboxRow(idx, r, evalNowMs);
      }
    }
  }

  idx.minSeq = minSeq;
  idx.dv = dv;
  idx.sv = sv;
  idx.tc = tc;
  return idx;
}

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

export interface OwnerRailRequestSummary {
  inboxSeq: number;
  issueId: string;
  requestNum: number;
  requestRef: string;
  senderId: string;
  summary: string;
  createdAt: number;
  resolvedAt: number | null;
  resolvedReason: 'answered' | 'obsolete' | 'issue_closed' | null;
  resolvedBy: string | null;
  resolvedSourceSeq: number | null;
}

export interface OwnerRailCloseSummary {
  id: number;
  issueId: string;
  status: 'done' | 'cancelled';
  summary: string;
  closedBy: string;
  inboxSeq: number | null;
  createdAt: number;
}

export interface OwnerRailItem {
  id: string;
  num: number;
  title: string;
  status: string;
  priority: number;
  assigneeId: string | null;
  deferUntil: number | null;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
  ownerExposedAt: number;
  section: 'pending' | 'recent';
  attentionKind: 'needs_reply' | 'unread' | null;
  openRequestCount: number;
  openRequests: OwnerRailRequestSummary[];
  latestOpenRequestAt: number;
  latestVisibleSeq: number;
  lastReadSeq: number;
  lastReadAt: number;
  manualUnread: boolean;
  starred: boolean;
  isUnread: boolean;
  hasUnreadDeliverable?: boolean;
  lastActivityAt: number;
  latestClose: OwnerRailCloseSummary | null;
  result: string | null;
}

export const DEFAULT_OWNER_RAIL_CLOSED_RECENT_LIMIT = 200;

export interface OwnerRailProjection {
  pending: OwnerRailItem[];
  recent: OwnerRailItem[];
  counts: {
    pending: number;
    pendingNeedsReply: number;
    pendingUnread: number;
    recent: number;
    unread: number;
    totalExposed: number;
  };
  hasMoreRecent?: boolean;
}

export interface OwnerRailQueryOptions {
  limitPending?: number;
  limitRecent?: number;
  limitClosedRecent?: number;
  offsetRecent?: number;
  includeAllClosed?: boolean;
  nowMs?: number;
}

const OWNER_REQUEST_SELECT_COLS =
  'r.inbox_seq, r.issue_id, r.request_num, r.sender_id, r.summary, r.created_at, r.resolved_at, r.resolved_reason, r.resolved_by, r.resolved_source_seq';

interface RawOwnerRequestRow {
  inbox_seq: number;
  issue_id: string;
  request_num: number;
  sender_id: string;
  summary: string;
  created_at: number;
  resolved_at: number | null;
  resolved_reason: string | null;
  resolved_by: string | null;
  resolved_source_seq: number | null;
}

function mapRequestRow(row: RawOwnerRequestRow): OwnerRailRequestSummary {
  return {
    inboxSeq: Number(row.inbox_seq),
    issueId: row.issue_id,
    requestNum: Number(row.request_num),
    requestRef: `Q${Number(row.request_num)}`,
    senderId: row.sender_id,
    summary: row.summary ?? '',
    createdAt: Number(row.created_at),
    resolvedAt: row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null,
    resolvedReason:
      (row.resolved_reason as 'answered' | 'obsolete' | 'issue_closed' | null) ?? null,
    resolvedBy: row.resolved_by ?? null,
    resolvedSourceSeq:
      row.resolved_source_seq !== null && row.resolved_source_seq !== undefined
        ? Number(row.resolved_source_seq)
        : null,
  };
}

export function queryIssueOwnerRequests(
  db: DatabaseSync,
  issueId?: string,
  opts: { openOnly?: boolean; nowMs?: number } = {},
): OwnerRailRequestSummary[] {
  if (!hasTable(db, 'owner_requests')) return [];
  const hasInbox = hasTable(db, 'inbox');
  const nowMs =
    typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? Math.trunc(opts.nowMs) : Date.now();
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (hasInbox) {
    where.push(`(ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})`);
    params.push(nowMs);
  }
  if (issueId) {
    where.push('r.issue_id = ?');
    params.push(issueId);
  }
  if (opts.openOnly) {
    where.push('r.resolved_at IS NULL');
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const joinSql = hasInbox ? 'LEFT JOIN inbox ib ON ib.seq = r.inbox_seq' : '';
  const rows = db
    .prepare(
      `SELECT ${OWNER_REQUEST_SELECT_COLS}
       FROM owner_requests r
       ${joinSql}
       ${whereSql}
       ORDER BY r.created_at ASC, r.inbox_seq ASC`,
    )
    .all(...params) as unknown as RawOwnerRequestRow[];
  return rows.map(mapRequestRow);
}

export function loadIssueCloseEvents(
  db: DatabaseSync,
  issueId: string,
): OwnerRailCloseSummary[] {
  if (!issueId || !hasTable(db, 'issue_close_events')) return [];
  const rows = db
    .prepare(
      `SELECT id, issue_id, status, summary, closed_by, inbox_seq, created_at
       FROM issue_close_events
       WHERE issue_id = ?
       ORDER BY created_at DESC, id DESC`,
    )
    .all(issueId) as unknown as Array<{
    id: number;
    issue_id: string;
    status: string;
    summary: string;
    closed_by: string;
    inbox_seq: number | null;
    created_at: number;
  }>;
  return rows.map((r) => ({
    id: Number(r.id),
    issueId: r.issue_id,
    status: r.status === 'cancelled' ? 'cancelled' : 'done',
    summary: r.summary ?? '',
    closedBy: r.closed_by,
    inboxSeq: r.inbox_seq !== null && r.inbox_seq !== undefined ? Number(r.inbox_seq) : null,
    createdAt: Number(r.created_at),
  }));
}

export function batchLoadLatestCloseEvents(
  db: DatabaseSync,
  issueIds?: readonly string[],
): Map<string, OwnerRailCloseSummary> {
  const out = new Map<string, OwnerRailCloseSummary>();
  if (!hasTable(db, 'issue_close_events')) return out;
  if (issueIds && issueIds.length === 0) return out;

  const loadChunk = (chunk?: readonly string[]) => {
    const whereSql = chunk ? `WHERE issue_id IN (${sqlPlaceholders(chunk.length)})` : '';
    const rows = db
      .prepare(
        `SELECT id, issue_id, status, summary, closed_by, inbox_seq, created_at
         FROM issue_close_events
         ${whereSql}
         ORDER BY created_at DESC, id DESC`,
      )
      .all(...(chunk ?? [])) as unknown as Array<{
      id: number;
      issue_id: string;
      status: string;
      summary: string;
      closed_by: string;
      inbox_seq: number | null;
      created_at: number;
    }>;
    for (const r of rows) {
      if (out.has(r.issue_id)) continue;
      out.set(r.issue_id, {
        id: Number(r.id),
        issueId: r.issue_id,
        status: r.status === 'cancelled' ? 'cancelled' : 'done',
        summary: r.summary ?? '',
        closedBy: r.closed_by,
        inboxSeq: r.inbox_seq !== null && r.inbox_seq !== undefined ? Number(r.inbox_seq) : null,
        createdAt: Number(r.created_at),
      });
    }
  };

  if (!issueIds) loadChunk();
  else forEachChunk(issueIds, 500, loadChunk);
  return out;
}

export function batchLoadOpenOwnerRequests(
  db: DatabaseSync,
  issueIds?: readonly string[],
  nowMs: number = Date.now(),
): Map<string, OwnerRailRequestSummary[]> {
  const out = new Map<string, OwnerRailRequestSummary[]>();
  if (!hasTable(db, 'owner_requests')) return out;
  if (issueIds && issueIds.length === 0) return out;

  const hasInbox = hasTable(db, 'inbox');
  const joinSql = hasInbox ? 'LEFT JOIN inbox ib ON ib.seq = r.inbox_seq' : '';
  const inboxFilter = hasInbox ? `AND (ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})` : '';
  const loadChunk = (chunk?: readonly string[]) => {
    const issueFilter = chunk ? `AND r.issue_id IN (${sqlPlaceholders(chunk.length)})` : '';
    const sql = `SELECT ${OWNER_REQUEST_SELECT_COLS}
         FROM owner_requests r
         ${joinSql}
         WHERE r.resolved_at IS NULL
           ${inboxFilter}
           ${issueFilter}
         ORDER BY r.created_at DESC, r.inbox_seq DESC`;
    const params: Array<string | number> = hasInbox ? [nowMs, ...(chunk ?? [])] : [...(chunk ?? [])];
    const rows = db.prepare(sql).all(...params) as unknown as RawOwnerRequestRow[];
    for (const r of rows) {
      const mapped = mapRequestRow(r);
      const list = out.get(mapped.issueId) ?? [];
      list.push(mapped);
      out.set(mapped.issueId, list);
    }
  };

  if (!issueIds) loadChunk();
  else forEachChunk(issueIds, 500, loadChunk);
  return out;
}

/**
 * Projects the canonical 2-section Owner Left-Rail (`pending` + `recent`, per Owner spec):
 * - Visibility gate: ONLY `owner_exposed_at IS NOT NULL` issues enter the rail.
 * - Upper section `pending` (Needs Attention) contains TWO tiers:
 *   1. `attentionKind: 'needs_reply'`: active issues (`status NOT IN ('done','cancelled')`) with
 *      `openRequestCount > 0` (even when `defer_until` is set). Reading clears `isUnread` only
 *      and NEVER removes from `pending` until all open requests resolve or the issue closes.
 *   2. `attentionKind: 'unread'`: active exposed issues without open `needs_reply` that still have
 *      unread pending-eligible AI activity (new non-`issue.closed` messages, newly exposed AI issue,
 *      or `manualUnread = true`), PLUS closed exposed issues explicitly marked with
 *      `meta.closedUnread` (unread AI delivery preserved across AI close) or
 *      `meta.closedManualUnread` (Owner explicitly marked a closed issue unread, or preserved
 *      manual unread across AI close). Reading (`seenSeq` / `lastReadAt`) immediately sinks to `recent`.
 *   Closed issues (`done` / `cancelled`) NEVER carry open `needs_reply` requests, NEVER trigger
 *   `hasUnseenAiExposure` (0-message issues), and `issue.closed` notifications alone NEVER float
 *   closed or historical pre-upgrade issues into `pending`; they only affect ordering for eligible issues.
 *   Sorted by: `priority ASC`, `attentionKind` (`needs_reply` strictly before `unread`),
 *   `lastActivityAt DESC`, `num DESC`.
 * - Lower section `recent` (Recent):
 *   Read issues with Owner participation, a non-quiet AI message posted to Owner,
 *   a request history, or a visible deliverable.
 *   Purely sorted by: `lastActivityAt DESC`, `num DESC`.
 *   Active issues re-float immediately to `pending` on any new pending-eligible AI message,
 *   `needs_reply`, or `manualUnread = true`; closed issues re-float when Owner explicitly marks
 *   them unread (`manualUnread = true`).
 */
function batchLoadLatestCloseCreatedAt(
  db: DatabaseSync,
  issueIds: readonly string[],
): Map<string, number> {
  const out = new Map<string, number>();
  if (issueIds.length === 0 || !hasTable(db, 'issue_close_events')) return out;
  forEachChunk(issueIds, 500, (chunk) => {
    const rows = db
      .prepare(
        `SELECT issue_id, MAX(created_at) AS max_at
         FROM issue_close_events
         WHERE issue_id IN (${sqlPlaceholders(chunk.length)})
         GROUP BY issue_id`,
      )
      .all(...chunk) as unknown as Array<{ issue_id: string; max_at: number | null }>;
    for (const r of rows) {
      if (r.max_at !== null && r.max_at !== undefined) {
        out.set(r.issue_id, Number(r.max_at));
      }
    }
  });
  return out;
}

interface OwnerRailFreshnessProbeRow {
  issue_sync_seq: number;
  inbox_sync_seq: number;
  max_issue_ts: number;
  max_issue_rowid: number;
  max_exposed_ts: number;
  max_inbox_seq: number;
  min_inbox_seq: number;
  max_unseen_user_seq: number;
  max_req_rowid: number;
  min_open_req_issue: string;
  max_open_req_issue: string;
  max_close_id: number;
  max_ois_rowid: number;
}

interface OwnerRailFreshnessState {
  dv: number;
  sv: number;
  tc: number;
  initialized: boolean;
  seed: string;
  token: string;
  exposedIssueGen: number;
  prevDirectOwnerEdges: string;
  prevIssueSyncSeq: number;
  prevInboxSyncSeq: number;
  prevMaxIssueTs: number;
  prevMaxIssueRowid: number;
  prevMaxInboxSeq: number;
  prevMinInboxSeq: number;
  knownExposedIssueIds: Set<string>;
  stmtProbe: StatementSync;
  stmtIssueSyncDelta: StatementSync | null;
  stmtIssueIsExposed: StatementSync | null;
  stmtInboxSyncDelta: StatementSync | null;
  stmtInboxDeltaOwnerHit: StatementSync | null;
  stmtInboxBySeqOwnerCheck: StatementSync | null;
}

const ownerRailFreshnessByDb = new WeakMap<DatabaseSync, OwnerRailFreshnessState>();

const OWNER_RELEVANT_INBOX_PREDICATE_SQL =
  "(target_actor_id = 'user' OR LOWER(TRIM(COALESCE(sender_id, ''))) IN ('user', 'owner') OR sender_id LIKE 'im:%')";
const MAX_OWNER_RAIL_SYNC_DELTA_ROWS = 4096;

function didOwnerInboxSyncDeltaMutate(
  delta: ReadonlyArray<{ seq: number; entity_id: string; op: string }>,
  prevMaxInboxSeq: number,
  newRowsCheckedClean: boolean,
  stmtInboxBySeqOwnerCheck: StatementSync | null,
): boolean {
  if (delta.length === 0 || delta.length > MAX_OWNER_RAIL_SYNC_DELTA_ROWS || !stmtInboxBySeqOwnerCheck) return true;
  for (const d of delta) {
    if (d.op === 'delete') return true;
    const rawIds = d.entity_id.trim();
    if (!rawIds) continue;
    const parts = rawIds.split(',');
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const seqNum = Number(trimmed);
      if (!Number.isInteger(seqNum) || seqNum <= 0) return true;
      if (seqNum > prevMaxInboxSeq && newRowsCheckedClean) continue;
      const row = stmtInboxBySeqOwnerCheck.get(seqNum) as { owner_rel?: number } | undefined;
      if (!row || Number(row.owner_rel) === 1) return true;
    }
  }
  return false;
}

function createOwnerRailFreshnessState(db: DatabaseSync): OwnerRailFreshnessState {
  const hasExposedCol = hasTableColumn(db, 'issues', 'owner_exposed_at');
  const issuesIndexes = getTableIndexes(db, 'issues');
  const hasIssuesUpdatedIndex = issuesIndexes.has('idx_issues_updated');
  const hasOwnerExposedIndex = hasExposedCol && issuesIndexes.has('idx_issues_owner_exposed');
  const hasSyncActions = hasTable(db, 'sync_actions');
  const syncIndexes = hasSyncActions ? getTableIndexes(db, 'sync_actions') : new Set<string>();
  const hasSyncEntitySeqIndex = syncIndexes.has('idx_sync_actions_entity_seq');
  const hasOwnerRequests = hasTable(db, 'owner_requests');
  const reqIndexes = hasOwnerRequests ? getTableIndexes(db, 'owner_requests') : new Set<string>();
  const hasOpenReqIndex = reqIndexes.has('idx_owner_requests_issue_open');
  const hasOwnerIssueState = hasTable(db, 'owner_issue_state');
  const hasCloseEvents = hasTable(db, 'issue_close_events');
  const hasInbox = hasTable(db, 'inbox');
  const hasConsoleSeenCol = hasInbox && hasTableColumn(db, 'inbox', 'console_seen_at');
  const inboxIndexes = hasInbox ? getTableIndexes(db, 'inbox') : new Set<string>();
  const hasConsoleUnseenIndex = hasConsoleSeenCol && inboxIndexes.has('idx_inbox_console_unseen');

  const issueSyncExpr = hasSyncEntitySeqIndex
    ? "(SELECT COALESCE(MAX(seq), 0) FROM sync_actions WHERE entity_type = 'issue')"
    : hasSyncActions
      ? '(SELECT COALESCE(MAX(seq), 0) FROM sync_actions)'
      : '0';
  const inboxSyncExpr = hasSyncEntitySeqIndex
    ? "(SELECT COALESCE(MAX(seq), 0) FROM sync_actions WHERE entity_type = 'inbox')"
    : hasSyncActions
      ? '(SELECT COALESCE(MAX(seq), 0) FROM sync_actions)'
      : '0';
  const maxIssueTsExpr = hasIssuesUpdatedIndex
    ? '(SELECT COALESCE(MAX(updated_at), 0) FROM issues)'
    : '0';
  const maxExposedTsExpr = hasOwnerExposedIndex
    ? '(SELECT COALESCE(MAX(owner_exposed_at), 0) FROM issues WHERE owner_exposed_at IS NOT NULL)'
    : '0';
  const maxInboxSeqExpr = hasInbox ? '(SELECT COALESCE(MAX(seq), 0) FROM inbox)' : '0';
  const minInboxSeqExpr = hasInbox ? '(SELECT COALESCE(MIN(seq), 0) FROM inbox)' : '0';
  const maxUnseenUserSeqExpr = hasConsoleUnseenIndex
    ? "(SELECT COALESCE(MAX(seq), 0) FROM inbox WHERE target_actor_id = 'user' AND console_seen_at IS NULL)"
    : '0';
  const maxReqRowidExpr = hasOwnerRequests ? '(SELECT COALESCE(MAX(rowid), 0) FROM owner_requests)' : '0';
  const minOpenReqExpr = hasOpenReqIndex
    ? "(SELECT COALESCE(MIN(issue_id), '') FROM owner_requests WHERE resolved_at IS NULL)"
    : "''";
  const maxOpenReqExpr = hasOpenReqIndex
    ? "(SELECT COALESCE(MAX(issue_id), '') FROM owner_requests WHERE resolved_at IS NULL)"
    : "''";
  const maxCloseIdExpr = hasCloseEvents ? '(SELECT COALESCE(MAX(id), 0) FROM issue_close_events)' : '0';
  const maxOisRowidExpr = hasOwnerIssueState ? '(SELECT COALESCE(MAX(rowid), 0) FROM owner_issue_state)' : '0';

  return {
    dv: -1,
    sv: -1,
    tc: -1,
    initialized: false,
    seed: '',
    token: '',
    exposedIssueGen: 0,
    prevDirectOwnerEdges: '',
    prevIssueSyncSeq: -1,
    prevInboxSyncSeq: -1,
    prevMaxIssueTs: -1,
    prevMaxIssueRowid: -1,
    prevMaxInboxSeq: -1,
    prevMinInboxSeq: -1,
    knownExposedIssueIds: new Set<string>(),
    stmtProbe: db.prepare(
      `SELECT
         ${issueSyncExpr} AS issue_sync_seq,
         ${inboxSyncExpr} AS inbox_sync_seq,
         ${maxIssueTsExpr} AS max_issue_ts,
         (SELECT COALESCE(MAX(rowid), 0) FROM issues) AS max_issue_rowid,
         ${maxExposedTsExpr} AS max_exposed_ts,
         ${maxInboxSeqExpr} AS max_inbox_seq,
         ${minInboxSeqExpr} AS min_inbox_seq,
         ${maxUnseenUserSeqExpr} AS max_unseen_user_seq,
         ${maxReqRowidExpr} AS max_req_rowid,
         ${minOpenReqExpr} AS min_open_req_issue,
         ${maxOpenReqExpr} AS max_open_req_issue,
         ${maxCloseIdExpr} AS max_close_id,
         ${maxOisRowidExpr} AS max_ois_rowid`,
    ),
    stmtIssueSyncDelta: hasSyncEntitySeqIndex
      ? db.prepare(
          `SELECT seq, entity_id, op FROM sync_actions WHERE entity_type = 'issue' AND seq > ? ORDER BY seq ASC LIMIT ${MAX_OWNER_RAIL_SYNC_DELTA_ROWS + 1}`,
        )
      : null,
    stmtIssueIsExposed: hasExposedCol
      ? db.prepare(
          hasOwnerIssueState
            ? `SELECT 1 AS ok FROM issues WHERE id = ? AND (owner_exposed_at IS NOT NULL OR EXISTS (SELECT 1 FROM owner_issue_state s WHERE s.issue_id = issues.id)) LIMIT 1`
            : `SELECT 1 AS ok FROM issues WHERE id = ? AND owner_exposed_at IS NOT NULL LIMIT 1`,
        )
      : null,
    stmtInboxSyncDelta: hasSyncEntitySeqIndex
      ? db.prepare(
          `SELECT seq, entity_id, op FROM sync_actions WHERE entity_type = 'inbox' AND seq > ? ORDER BY seq ASC LIMIT ${MAX_OWNER_RAIL_SYNC_DELTA_ROWS + 1}`,
        )
      : null,
    stmtInboxDeltaOwnerHit: hasInbox
      ? db.prepare(
          `SELECT 1 AS hit FROM inbox WHERE seq > ? AND ${OWNER_RELEVANT_INBOX_PREDICATE_SQL} LIMIT 1`,
        )
      : null,
    stmtInboxBySeqOwnerCheck: hasInbox
      ? db.prepare(
          `SELECT (CASE WHEN ${OWNER_RELEVANT_INBOX_PREDICATE_SQL} THEN 1 ELSE 0 END) AS owner_rel FROM inbox WHERE seq = ? LIMIT 1`,
        )
      : null,
  };
}

function noteKnownExposedIssueIds(db: DatabaseSync, ids: Iterable<string>): void {
  const st = ownerRailFreshnessByDb.get(db);
  if (!st) return;
  for (const id of ids) {
    if (st.knownExposedIssueIds.size >= 10_000) break;
    st.knownExposedIssueIds.add(id);
  }
}

/**
 * O(1) `sync_actions(entity_type, seq)` + B-tree edge-seek freshness token for `GET /api/issues/owner-rail`.
 * Immune to unrelated writes (`messages_meta`, `view_entries`, `actors`, `turn_attempts`, internal worker `inbox`,
 * and unexposed internal `issues`) with zero table or covering-index scans on `owner_requests`, `owner_issue_state`,
 * `issues`, or `inbox`, while invalidating immediately on any Owner-visible mutation.
 */
export function getOwnerRailFreshnessToken(db: DatabaseSync): string {
  const snap = readDbVersionSnapshot(db) ?? { dataVersion: 0, schemaVersion: 0, totalChanges: 0 };
  let st = ownerRailFreshnessByDb.get(db);
  if (!st || (st.sv !== -1 && st.sv !== snap.schemaVersion)) {
    st = createOwnerRailFreshnessState(db);
    ownerRailFreshnessByDb.set(db, st);
  }
  if (st.dv === snap.dataVersion && st.sv === snap.schemaVersion && st.tc === snap.totalChanges && st.token) {
    return st.token;
  }

  const p = st.stmtProbe.get() as unknown as OwnerRailFreshnessProbeRow;
  const issueSyncSeq = Number(p.issue_sync_seq ?? 0);
  const inboxSyncSeq = Number(p.inbox_sync_seq ?? 0);
  const maxIssueTs = Number(p.max_issue_ts ?? 0);
  const maxIssueRowid = Number(p.max_issue_rowid ?? 0);
  const maxExposedTs = Number(p.max_exposed_ts ?? 0);
  const maxInboxSeq = Number(p.max_inbox_seq ?? 0);
  const minInboxSeq = Number(p.min_inbox_seq ?? 0);
  const maxUnseenUserSeq = Number(p.max_unseen_user_seq ?? 0);
  const maxReqRowid = Number(p.max_req_rowid ?? 0);
  const minOpenReqIssue = String(p.min_open_req_issue ?? '');
  const maxOpenReqIssue = String(p.max_open_req_issue ?? '');
  const maxCloseId = Number(p.max_close_id ?? 0);
  const maxOisRowid = Number(p.max_ois_rowid ?? 0);

  const directOwnerEdges = `${maxExposedTs}:${maxUnseenUserSeq}:${maxReqRowid}:${minOpenReqIssue}:${maxOpenReqIssue}:${maxCloseId}:${maxOisRowid}`;

  if (!st.initialized) {
    st.initialized = true;
    st.seed = `${snap.schemaVersion}:${issueSyncSeq}:${inboxSyncSeq}:${maxIssueTs}:${maxIssueRowid}:${maxInboxSeq}:${minInboxSeq}:${directOwnerEdges}`;
  } else {
    let railMutated = directOwnerEdges !== st.prevDirectOwnerEdges;

    if (!railMutated) {
      const issueTableMoved = maxIssueTs !== st.prevMaxIssueTs || maxIssueRowid !== st.prevMaxIssueRowid;
      if (issueSyncSeq < st.prevIssueSyncSeq) {
        railMutated = true;
      } else if (issueSyncSeq > st.prevIssueSyncSeq) {
        if (!st.stmtIssueSyncDelta) {
          railMutated = true;
        } else {
          const delta = st.stmtIssueSyncDelta.all(st.prevIssueSyncSeq) as unknown as Array<{
            seq: number;
            entity_id: string;
            op: string;
          }>;
          if (delta.length === 0 || delta.length > MAX_OWNER_RAIL_SYNC_DELTA_ROWS) {
            railMutated = true;
          } else {
            for (const d of delta) {
              if (d.op === 'delete' || !st.stmtIssueIsExposed) {
                railMutated = true;
                break;
              }
              const isExp = Boolean(st.stmtIssueIsExposed.get(d.entity_id));
              if (isExp) {
                if (st.knownExposedIssueIds.size < 10_000) st.knownExposedIssueIds.add(d.entity_id);
                railMutated = true;
                break;
              }
              if (st.knownExposedIssueIds.has(d.entity_id)) {
                st.knownExposedIssueIds.delete(d.entity_id);
                railMutated = true;
                break;
              }
            }
          }
        }
      } else if (issueTableMoved) {
        // Raw SQL update on issues without sync_actions: invalidate conservatively.
        railMutated = true;
      }
    }

    if (!railMutated) {
      let newRowsCheckedClean = false;
      if (maxInboxSeq < st.prevMaxInboxSeq || (st.prevMinInboxSeq > 0 && minInboxSeq !== st.prevMinInboxSeq)) {
        railMutated = true;
      } else if (maxInboxSeq > st.prevMaxInboxSeq) {
        if (!st.stmtInboxDeltaOwnerHit) {
          railMutated = true;
        } else if (st.stmtInboxDeltaOwnerHit.get(st.prevMaxInboxSeq)) {
          railMutated = true;
        } else {
          newRowsCheckedClean = true;
        }
      }

      if (!railMutated) {
        if (inboxSyncSeq < st.prevInboxSyncSeq) {
          railMutated = true;
        } else if (inboxSyncSeq > st.prevInboxSyncSeq) {
          if (!st.stmtInboxSyncDelta) {
            railMutated = true;
          } else {
            const delta = st.stmtInboxSyncDelta.all(st.prevInboxSyncSeq) as unknown as Array<{
              seq: number;
              entity_id: string;
              op: string;
            }>;
            railMutated = didOwnerInboxSyncDeltaMutate(
              delta,
              st.prevMaxInboxSeq,
              newRowsCheckedClean,
              st.stmtInboxBySeqOwnerCheck,
            );
          }
        }
      }
    }

    if (railMutated) {
      st.exposedIssueGen += 1;
    }
  }

  st.prevDirectOwnerEdges = directOwnerEdges;
  st.prevIssueSyncSeq = issueSyncSeq;
  st.prevInboxSyncSeq = inboxSyncSeq;
  st.prevMaxIssueTs = maxIssueTs;
  st.prevMaxIssueRowid = maxIssueRowid;
  st.prevMaxInboxSeq = maxInboxSeq;
  st.prevMinInboxSeq = minInboxSeq;
  st.dv = snap.dataVersion;
  st.sv = snap.schemaVersion;
  st.tc = snap.totalChanges;
  st.token = `${st.seed}|${st.exposedIssueGen}`;
  return st.token;
}

interface CachedExposedIssueRow {
  id: string;
  num: number;
  title: string;
  status: string;
  priority: number;
  assignee_id: string | null;
  defer_until: number | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  owner_exposed_at: number | null;
  had_request?: number;
  has_deliverable?: number;
  meta: string | null;
  parsedMeta?: Record<string, unknown> | null;
}

interface CachedOpenRequestEntry {
  summary: OwnerRailRequestSummary;
  ibSeq: number | null;
  ibDeliverAt: number;
  ibCreatedAt: number;
}

interface OwnerRailFastProbeRow extends OwnerRailFreshnessProbeRow {
  max_sync_seq: number;
}

interface CachedOwnerRailProjectionEntry {
  prevTransitionAt: number;
  nextTransitionAt: number;
  projection: OwnerRailProjection;
}

interface OwnerRailBaseSnapshot {
  valid: boolean;
  dv: number;
  sv: number;
  tc: number;
  probeEdges: string;
  maxSyncSeq: number;
  allExposedRows: CachedExposedIssueRow[];
  openRequestsRaw: CachedOpenRequestEntry[];
  latestCloseAtByIssue: Map<string, number>;
  latestCloseEventByIssue: Map<string, OwnerRailCloseSummary | null>;
  latestDeliverableAtByClosedUnreadIssue: Map<string, number>;
  deliverableAtByClosedUnreadIssue: Map<string, Map<string, number>>;
  ownerStateByIssue: Map<
    string,
    { lastReadSeq: number; lastReadAt: number; manualUnread: boolean; starred: boolean; tabSeen: Record<string, number> }
  >;
  inboxIdx: OwnerRailInboxIndex | null;
  projectedByOpts: Map<string, CachedOwnerRailProjectionEntry>;
}

interface OwnerRailQueryCache {
  sv: number;
  hasExposedCol: boolean;
  hasInbox: boolean;
  hasCloseEvents: boolean;
  hasCloseEventsIndex: boolean;
  hasDeliverables: boolean;
  hasDeliverableRemovedCol: boolean;
  hasDeliverableHumanExposedCol: boolean;
  stmtExposedAll: StatementSync | null;
  stmtIssueById: StatementSync | null;
  stmtOpenRequestsAll: StatementSync | null;
  stmtLatestCloseAtAll: StatementSync | null;
  stmtLatestCloseForIssue: StatementSync | null;
  stmtUnreadCutoverAt: StatementSync | null;
  stmtOwnerIssueStateAll: StatementSync | null;
  stmtFastProbe: StatementSync | null;
  stmtRailSyncDeltaHit: StatementSync | null;
  snapshot: OwnerRailBaseSnapshot;
}

const ownerRailQueryCacheByDb = new WeakMap<DatabaseSync, OwnerRailQueryCache>();

function createEmptyOwnerRailSnapshot(): OwnerRailBaseSnapshot {
  return {
    valid: false,
    dv: -1,
    sv: -1,
    tc: -1,
    probeEdges: '',
    maxSyncSeq: -1,
    allExposedRows: [],
    openRequestsRaw: [],
    latestCloseAtByIssue: new Map(),
    latestCloseEventByIssue: new Map(),
    latestDeliverableAtByClosedUnreadIssue: new Map(),
    deliverableAtByClosedUnreadIssue: new Map(),
    ownerStateByIssue: new Map(),
    inboxIdx: null,
    projectedByOpts: new Map(),
  };
}

function createOwnerRailQueryCache(db: DatabaseSync, sv: number): OwnerRailQueryCache {
  const hasExposedCol = hasTableColumn(db, 'issues', 'owner_exposed_at');
  if (!hasExposedCol) {
    return {
      sv,
      hasExposedCol: false,
      hasInbox: false,
      hasCloseEvents: false,
      hasCloseEventsIndex: false,
      hasDeliverables: false,
      hasDeliverableRemovedCol: false,
      hasDeliverableHumanExposedCol: false,
      stmtExposedAll: null,
      stmtIssueById: null,
      stmtOpenRequestsAll: null,
      stmtLatestCloseAtAll: null,
      stmtLatestCloseForIssue: null,
      stmtUnreadCutoverAt: null,
      stmtOwnerIssueStateAll: null,
      stmtFastProbe: null,
      stmtRailSyncDeltaHit: null,
      snapshot: createEmptyOwnerRailSnapshot(),
    };
  }

  const hasIssueMeta = hasTableColumn(db, 'issues', 'meta');
  const metaSelect = hasIssueMeta ? 'meta' : 'NULL AS meta';
  const issuesIndexes = getTableIndexes(db, 'issues');
  const hasIssuesUpdatedIndex = issuesIndexes.has('idx_issues_updated');
  const hasOwnerExposedIndex = issuesIndexes.has('idx_issues_owner_exposed');

  const hasInbox = hasTable(db, 'inbox');
  const hasConsoleSeenCol = hasInbox && hasTableColumn(db, 'inbox', 'console_seen_at');
  const inboxIndexes = hasInbox ? getTableIndexes(db, 'inbox') : new Set<string>();
  const hasConsoleUnseenIndex = hasConsoleSeenCol && inboxIndexes.has('idx_inbox_console_unseen');

  const hasOwnerRequests = hasTable(db, 'owner_requests');
  const reqIndexes = hasOwnerRequests ? getTableIndexes(db, 'owner_requests') : new Set<string>();
  const hasOpenReqIndex = reqIndexes.has('idx_owner_requests_issue_open');

  const hasCloseEvents = hasTable(db, 'issue_close_events');
  const closeIndexes = hasCloseEvents ? getTableIndexes(db, 'issue_close_events') : new Set<string>();
  const hasCloseEventsIndex = closeIndexes.has('idx_issue_close_events_issue');

  const hasOwnerIssueState = hasTable(db, 'owner_issue_state');
  const hasStarred = hasOwnerIssueState && hasTableColumn(db, 'owner_issue_state', 'starred');
  const starCol = hasStarred ? 'starred' : '0 AS starred';

  const hasSyncActions = hasTable(db, 'sync_actions');
  const syncIndexes = hasSyncActions ? getTableIndexes(db, 'sync_actions') : new Set<string>();
  const hasSyncEntitySeqIndex = syncIndexes.has('idx_sync_actions_entity_seq');

  const hasDeliverables = hasTable(db, 'deliverables');
  const hasDeliverableRemovedCol =
    hasDeliverables && hasTableColumn(db, 'deliverables', 'removed_from_source');
  const hasDeliverableHumanExposedCol =
    hasDeliverables && hasTableColumn(db, 'deliverables', 'human_exposed_at');

  const hadRequest = hasOwnerRequests
    ? 'EXISTS (SELECT 1 FROM owner_requests r WHERE r.issue_id = issues.id)'
    : '0';
  const hasDeliverable = hasDeliverables
    ? `EXISTS (SELECT 1 FROM deliverables d WHERE d.source_kind = 'issue' AND d.source_id = issues.id${hasDeliverableRemovedCol ? ' AND d.removed_from_source = 0' : ''}${hasDeliverableHumanExposedCol ? " AND (d.human_exposed_at IS NOT NULL OR d.message_id NOT LIKE 'inbox:%')" : ''})`
    : '0';
  const stmtExposedAll = db.prepare(
    `SELECT id, num, title, status, priority, assignee_id, defer_until, created_by, created_at, updated_at, owner_exposed_at, ${metaSelect}, ${hadRequest} AS had_request, ${hasDeliverable} AS has_deliverable
     FROM issues
     WHERE owner_exposed_at IS NOT NULL`,
  );

  const stmtIssueById = db.prepare(
    `SELECT id, num, title, status, priority, assignee_id, defer_until, created_by, created_at, updated_at, owner_exposed_at, ${metaSelect}
     FROM issues
     WHERE id = ?
     LIMIT 1`,
  );

  const stmtOpenRequestsAll = hasOwnerRequests
    ? db.prepare(
        hasInbox
          ? `SELECT ${OWNER_REQUEST_SELECT_COLS},
                    ib.seq AS ib_seq,
                    ib.deliver_at AS ib_deliver_at,
                    ib.created_at AS ib_created_at
             FROM owner_requests r
             LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
             WHERE r.resolved_at IS NULL
               AND (ib.seq IS NULL OR ${nonCancelledInboxSqlPredicate('ib')})
             ORDER BY r.created_at DESC, r.inbox_seq DESC`
          : `SELECT ${OWNER_REQUEST_SELECT_COLS},
                    NULL AS ib_seq,
                    0 AS ib_deliver_at,
                    0 AS ib_created_at
             FROM owner_requests r
             WHERE r.resolved_at IS NULL
             ORDER BY r.created_at DESC, r.inbox_seq DESC`,
      )
    : null;

  const stmtLatestCloseAtAll =
    hasCloseEvents && hasCloseEventsIndex
      ? db.prepare(
          `SELECT issue_id, MAX(created_at) AS max_at
           FROM issue_close_events
           GROUP BY issue_id`,
        )
      : null;

  const stmtLatestCloseForIssue = hasCloseEvents
    ? db.prepare(
        `SELECT id, issue_id, status, summary, closed_by, inbox_seq, created_at
         FROM issue_close_events
         WHERE issue_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
    : null;

  const hasKernelMeta = hasTable(db, 'kernel_meta');

  const stmtUnreadCutoverAt = hasKernelMeta
    ? db.prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
    : null;

  const stmtOwnerIssueStateAll = hasOwnerIssueState
    ? db.prepare(
        `SELECT issue_id, last_read_seq, last_read_at, manual_unread, ${starCol}, tab_seen_json
         FROM owner_issue_state`,
      )
    : null;

  let stmtFastProbe: StatementSync | null = null;
  let stmtRailSyncDeltaHit: StatementSync | null = null;
  if (hasSyncActions) {
    const issueSyncExpr = hasSyncEntitySeqIndex
      ? "(SELECT COALESCE(MAX(seq), 0) FROM sync_actions WHERE entity_type = 'issue')"
      : '(SELECT COALESCE(MAX(seq), 0) FROM sync_actions)';
    const inboxSyncExpr = hasSyncEntitySeqIndex
      ? "(SELECT COALESCE(MAX(seq), 0) FROM sync_actions WHERE entity_type = 'inbox')"
      : '(SELECT COALESCE(MAX(seq), 0) FROM sync_actions)';
    const maxIssueTsExpr = hasIssuesUpdatedIndex
      ? '(SELECT COALESCE(MAX(updated_at), 0) FROM issues)'
      : '0';
    const maxExposedTsExpr = hasOwnerExposedIndex
      ? '(SELECT COALESCE(MAX(owner_exposed_at), 0) FROM issues WHERE owner_exposed_at IS NOT NULL)'
      : '0';
    const maxInboxSeqExpr = hasInbox ? '(SELECT COALESCE(MAX(seq), 0) FROM inbox)' : '0';
    const minInboxSeqExpr = hasInbox ? '(SELECT COALESCE(MIN(seq), 0) FROM inbox)' : '0';
    const maxUnseenUserSeqExpr = hasConsoleUnseenIndex
      ? "(SELECT COALESCE(MAX(seq), 0) FROM inbox WHERE target_actor_id = 'user' AND console_seen_at IS NULL)"
      : '0';
    const maxReqRowidExpr = hasOwnerRequests ? '(SELECT COALESCE(MAX(rowid), 0) FROM owner_requests)' : '0';
    const minOpenReqExpr = hasOpenReqIndex
      ? "(SELECT COALESCE(MIN(issue_id), '') FROM owner_requests WHERE resolved_at IS NULL)"
      : "''";
    const maxOpenReqExpr = hasOpenReqIndex
      ? "(SELECT COALESCE(MAX(issue_id), '') FROM owner_requests WHERE resolved_at IS NULL)"
      : "''";
    const maxCloseIdExpr = hasCloseEvents ? '(SELECT COALESCE(MAX(id), 0) FROM issue_close_events)' : '0';
    const maxOisRowidExpr = hasOwnerIssueState ? '(SELECT COALESCE(MAX(rowid), 0) FROM owner_issue_state)' : '0';

    stmtFastProbe = db.prepare(
      `SELECT
         (SELECT COALESCE(MAX(seq), 0) FROM sync_actions) AS max_sync_seq,
         ${issueSyncExpr} AS issue_sync_seq,
         ${inboxSyncExpr} AS inbox_sync_seq,
         ${maxIssueTsExpr} AS max_issue_ts,
         (SELECT COALESCE(MAX(rowid), 0) FROM issues) AS max_issue_rowid,
         ${maxExposedTsExpr} AS max_exposed_ts,
         ${maxInboxSeqExpr} AS max_inbox_seq,
         ${minInboxSeqExpr} AS min_inbox_seq,
         ${maxUnseenUserSeqExpr} AS max_unseen_user_seq,
         ${maxReqRowidExpr} AS max_req_rowid,
         ${minOpenReqExpr} AS min_open_req_issue,
         ${maxOpenReqExpr} AS max_open_req_issue,
         ${maxCloseIdExpr} AS max_close_id,
         ${maxOisRowidExpr} AS max_ois_rowid`,
    );
    stmtRailSyncDeltaHit = db.prepare(
      `SELECT 1 AS hit
       FROM sync_actions
       WHERE seq > ?
         AND entity_type NOT IN ('message', 'actor', 'turn_attempt', 'deliverable', 'memory', 'view')
       LIMIT 1`,
    );
  }

  return {
    sv,
    hasExposedCol: true,
    hasInbox,
    hasCloseEvents,
    hasCloseEventsIndex,
    hasDeliverables,
    hasDeliverableRemovedCol,
    hasDeliverableHumanExposedCol,
    stmtExposedAll,
    stmtIssueById,
    stmtOpenRequestsAll,
    stmtLatestCloseAtAll,
    stmtLatestCloseForIssue,
    stmtUnreadCutoverAt,
    stmtOwnerIssueStateAll,
    stmtFastProbe,
    stmtRailSyncDeltaHit,
    snapshot: createEmptyOwnerRailSnapshot(),
  };
}

function formatFastProbeEdges(p: OwnerRailFastProbeRow): string {
  return `${Number(p.issue_sync_seq ?? 0)}:${Number(p.inbox_sync_seq ?? 0)}:${Number(p.max_issue_ts ?? 0)}:${Number(p.max_issue_rowid ?? 0)}:${Number(p.max_exposed_ts ?? 0)}:${Number(p.max_inbox_seq ?? 0)}:${Number(p.min_inbox_seq ?? 0)}:${Number(p.max_unseen_user_seq ?? 0)}:${Number(p.max_req_rowid ?? 0)}:${String(p.min_open_req_issue ?? '')}:${String(p.max_open_req_issue ?? '')}:${Number(p.max_close_id ?? 0)}:${Number(p.max_ois_rowid ?? 0)}`;
}

function loadOwnerRailBaseSnapshot(
  db: DatabaseSync,
  cache: OwnerRailQueryCache,
  nowMs: number,
  dv: number,
  sv: number,
  tc: number,
): OwnerRailBaseSnapshot {
  const allExposedRows = (cache.stmtExposedAll?.all() ?? []) as unknown as CachedExposedIssueRow[];
  const exposedIdSet = new Set<string>();
  const allIds: string[] = [];
  for (const r of allExposedRows) {
    exposedIdSet.add(r.id);
    allIds.push(r.id);
  }

  const ownerStateByIssue = new Map<
    string,
    { lastReadSeq: number; lastReadAt: number; manualUnread: boolean; starred: boolean; tabSeen: Record<string, number> }
  >();
  if (cache.stmtOwnerIssueStateAll) {
    const stateRows = cache.stmtOwnerIssueStateAll.all() as unknown as Array<{
      issue_id: string;
      last_read_seq: number;
      last_read_at: number;
      manual_unread: number;
      starred: number;
      tab_seen_json?: string;
    }>;
    for (const r of stateRows) {
      const starred = Number(r.starred ?? 0) === 1;
      ownerStateByIssue.set(r.issue_id, {
        lastReadSeq: normalizeInboxSeq(Number(r.last_read_seq ?? 0)),
        lastReadAt: Number(r.last_read_at ?? 0),
        manualUnread: Number(r.manual_unread ?? 0) === 1,
        starred,
        tabSeen: parseTabSeenJson(r.tab_seen_json),
      });
      if (starred && !exposedIdSet.has(r.issue_id) && cache.stmtIssueById) {
        const extra = cache.stmtIssueById.get(r.issue_id) as unknown as
          | CachedExposedIssueRow
          | undefined;
        if (extra) {
          allExposedRows.push(extra);
          exposedIdSet.add(extra.id);
          allIds.push(extra.id);
        }
      }
    }
  }

  if (allIds.length > 0) {
    noteKnownExposedIssueIds(db, allIds);
  }

  const openRequestsRaw: CachedOpenRequestEntry[] = [];
  if (allExposedRows.length > 0 && cache.stmtOpenRequestsAll) {
    const reqRows = cache.stmtOpenRequestsAll.all() as unknown as Array<
      RawOwnerRequestRow & {
        ib_seq: number | null;
        ib_deliver_at: number | null;
        ib_created_at: number | null;
      }
    >;
    for (const r of reqRows) {
      openRequestsRaw.push({
        summary: mapRequestRow(r),
        ibSeq: r.ib_seq !== null && r.ib_seq !== undefined ? Number(r.ib_seq) : null,
        ibDeliverAt: Number(r.ib_deliver_at ?? 0),
        ibCreatedAt: Number(r.ib_created_at ?? 0),
      });
    }
  }

  let latestCloseAtByIssue = new Map<string, number>();
  if (allExposedRows.length > 0 && cache.hasCloseEvents) {
    if (cache.stmtLatestCloseAtAll) {
      const closeRows = cache.stmtLatestCloseAtAll.all() as unknown as Array<{
        issue_id: string;
        max_at: number | null;
      }>;
      for (const r of closeRows) {
        if (r.max_at !== null && r.max_at !== undefined) {
          latestCloseAtByIssue.set(r.issue_id, Number(r.max_at));
        }
      }
    } else {
      latestCloseAtByIssue = batchLoadLatestCloseCreatedAt(db, allIds);
    }
  }

  const latestDeliverableAtByClosedUnreadIssue = new Map<string, number>();
  const deliverableAtByClosedUnreadIssue = new Map<string, Map<string, number>>();
  if (allExposedRows.length > 0 && cache.hasDeliverables) {
    const closedUnreadIds: string[] = [];
    for (const r of allExposedRows) {
      if (
        r.owner_exposed_at === null ||
        r.owner_exposed_at === undefined ||
        !isClosedIssueStatus(r.status)
      ) {
        continue;
      }
      if (parseClosedUnreadFlags(r).closedUnread) {
        closedUnreadIds.push(r.id);
      }
    }
    if (closedUnreadIds.length > 0) {
      let unreadCutoverAt = 0;
      if (cache.stmtUnreadCutoverAt) {
        const cutRow = cache.stmtUnreadCutoverAt.get(UNREAD_CUTOVER_KEY) as
          | { val?: string }
          | undefined;
        const parsedCut = Number(cutRow?.val ?? 0);
        if (Number.isFinite(parsedCut) && parsedCut > 0) unreadCutoverAt = Math.trunc(parsedCut);
      }
      const removedClause = cache.hasDeliverableRemovedCol ? 'AND removed_from_source = 0' : '';
      const exposedClause = cache.hasDeliverableHumanExposedCol
        ? "AND (human_exposed_at IS NOT NULL OR message_id NOT LIKE 'inbox:%')"
        : '';
      forEachChunk(closedUnreadIds, DELIVERABLE_CHUNK_SIZE, (chunk) => {
        const ph = sqlPlaceholders(chunk.length);
        const rows = db
          .prepare(
            `SELECT source_id, file_path, MAX(at) AS max_at
             FROM deliverables
             WHERE source_kind = 'issue'
               AND source_id IN (${ph})
               ${removedClause}
               ${exposedClause}
             GROUP BY source_id, file_path`,
          )
          .all(...chunk) as unknown as Array<{ source_id: string; file_path: string; max_at: number | null }>;
        for (const row of rows) {
          const maxAt = Math.trunc(Number(row.max_at ?? 0));
          if (Number.isFinite(maxAt) && maxAt > 0 && (unreadCutoverAt === 0 || maxAt >= unreadCutoverAt)) {
            latestDeliverableAtByClosedUnreadIssue.set(row.source_id, Math.max(latestDeliverableAtByClosedUnreadIssue.get(row.source_id) ?? 0, maxAt));
            let byPath = deliverableAtByClosedUnreadIssue.get(row.source_id);
            if (!byPath) { byPath = new Map(); deliverableAtByClosedUnreadIssue.set(row.source_id, byPath); }
            byPath.set(row.file_path, maxAt);
          }
        }
      });
    }
  }

  const inboxIdx =
    allExposedRows.length > 0 && cache.hasInbox ? getOrSyncOwnerRailInboxIndex(db, nowMs) : null;

  let probeEdges = '';
  let maxSyncSeq = -1;
  if (cache.stmtFastProbe) {
    const p = cache.stmtFastProbe.get() as unknown as OwnerRailFastProbeRow;
    probeEdges = formatFastProbeEdges(p);
    maxSyncSeq = Number(p.max_sync_seq ?? 0);
  }

  return {
    valid: true,
    dv,
    sv,
    tc,
    probeEdges,
    maxSyncSeq,
    allExposedRows,
    openRequestsRaw,
    latestCloseAtByIssue,
    latestCloseEventByIssue: new Map(),
    latestDeliverableAtByClosedUnreadIssue,
    deliverableAtByClosedUnreadIssue,
    ownerStateByIssue,
    inboxIdx,
    projectedByOpts: new Map(),
  };
}

function cloneOwnerRailItem(item: OwnerRailItem): OwnerRailItem {
  return {
    ...item,
    openRequests: item.openRequests.length > 0 ? item.openRequests.map((r) => ({ ...r })) : [],
    latestClose: item.latestClose ? { ...item.latestClose } : null,
  };
}

function cloneOwnerRailProjection(src: OwnerRailProjection): OwnerRailProjection {
  return {
    pending: src.pending.map(cloneOwnerRailItem),
    recent: src.recent.map(cloneOwnerRailItem),
    counts: { ...src.counts },
    ...(src.hasMoreRecent ? { hasMoreRecent: true } : {}),
  };
}

function computeOwnerRailTransitionBounds(
  snap: OwnerRailBaseSnapshot,
  nowMs: number,
): { prevTransitionAt: number; nextTransitionAt: number } {
  let prevTransitionAt = Number.NEGATIVE_INFINITY;
  let nextTransitionAt = Number.POSITIVE_INFINITY;
  for (const entry of snap.openRequestsRaw) {
    if (entry.ibSeq !== null && entry.ibDeliverAt > entry.ibCreatedAt) {
      if (entry.ibDeliverAt <= nowMs) {
        if (entry.ibDeliverAt > prevTransitionAt) prevTransitionAt = entry.ibDeliverAt;
      } else if (entry.ibDeliverAt < nextTransitionAt) {
        nextTransitionAt = entry.ibDeliverAt;
      }
    }
  }
  if (snap.inboxIdx && snap.inboxIdx.delayedBySeq.size > 0) {
    for (const d of snap.inboxIdx.delayedBySeq.values()) {
      if (d.deliverAt <= nowMs) {
        if (d.deliverAt > prevTransitionAt) prevTransitionAt = d.deliverAt;
      } else if (d.deliverAt < nextTransitionAt) {
        nextTransitionAt = d.deliverAt;
      }
    }
  }
  return { prevTransitionAt, nextTransitionAt };
}

interface ClosedUnreadMetaFlags {
  readonly closedUnread: boolean;
  readonly closedManualUnread: boolean;
}

const NO_CLOSED_UNREAD_FLAGS: ClosedUnreadMetaFlags = Object.freeze({
  closedUnread: false,
  closedManualUnread: false,
});

function parseClosedUnreadFlags(row: CachedExposedIssueRow): ClosedUnreadMetaFlags {
  if (
    !row.meta ||
    (!row.meta.includes('"closedUnread"') && !row.meta.includes('"closedManualUnread"'))
  ) {
    return NO_CLOSED_UNREAD_FLAGS;
  }
  const meta =
    row.parsedMeta !== undefined
      ? row.parsedMeta
      : (row.parsedMeta = parseJsonObject(row.meta));
  const closedUnread = meta?.closedUnread === true;
  const closedManualUnread = meta?.closedManualUnread === true;
  if (!closedUnread && !closedManualUnread) return NO_CLOSED_UNREAD_FLAGS;
  return { closedUnread, closedManualUnread };
}

export function queryOwnerLeftRail(
  db: DatabaseSync,
  opts: OwnerRailQueryOptions = {},
): OwnerRailProjection {
  return withPinnedDbSchema(db, () => queryOwnerLeftRailPinned(db, opts));
}

function queryOwnerLeftRailPinned(
  db: DatabaseSync,
  opts: OwnerRailQueryOptions = {},
): OwnerRailProjection {
  const ver = readDbVersionSnapshot(db) ?? { dataVersion: 0, schemaVersion: 0, totalChanges: 0 };
  let cache = ownerRailQueryCacheByDb.get(db);
  if (!cache || cache.sv !== ver.schemaVersion) {
    cache = createOwnerRailQueryCache(db, ver.schemaVersion);
    ownerRailQueryCacheByDb.set(db, cache);
  }
  if (!cache.hasExposedCol) {
    return {
      pending: [],
      recent: [],
      counts: { pending: 0, pendingNeedsReply: 0, pendingUnread: 0, recent: 0, unread: 0, totalExposed: 0 },
    };
  }

  const nowMs =
    typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? Math.trunc(opts.nowMs) : Date.now();
  const inTx = Boolean(db.isTransaction);

  let snap: OwnerRailBaseSnapshot;
  if (inTx) {
    snap = loadOwnerRailBaseSnapshot(db, cache, nowMs, ver.dataVersion, ver.schemaVersion, ver.totalChanges);
  } else {
    const cur = cache.snapshot;
    if (
      cur.valid &&
      cur.dv === ver.dataVersion &&
      cur.sv === ver.schemaVersion &&
      cur.tc === ver.totalChanges
    ) {
      if (cur.inboxIdx && cur.inboxIdx.delayedBySeq.size > 0) {
        const beforeSize = cur.inboxIdx.delayedBySeq.size;
        pruneSettledDelayedEntries(cur.inboxIdx, nowMs);
        if (cur.inboxIdx.delayedBySeq.size !== beforeSize) cur.projectedByOpts.clear();
      }
      snap = cur;
    } else if (
      cur.valid &&
      cur.sv === ver.schemaVersion &&
      cur.tc === ver.totalChanges &&
      ver.dataVersion > cur.dv &&
      cache.stmtFastProbe &&
      cache.stmtRailSyncDeltaHit
    ) {
      const p = cache.stmtFastProbe.get() as unknown as OwnerRailFastProbeRow;
      const probeEdges = formatFastProbeEdges(p);
      const maxSyncSeq = Number(p.max_sync_seq ?? 0);
      const syncDelta = maxSyncSeq - cur.maxSyncSeq;
      if (
        probeEdges === cur.probeEdges &&
        syncDelta > 0 &&
        syncDelta <= 128 &&
        !cache.stmtRailSyncDeltaHit.get(cur.maxSyncSeq)
      ) {
        cur.dv = ver.dataVersion;
        cur.maxSyncSeq = maxSyncSeq;
        if (cur.inboxIdx && cur.inboxIdx.delayedBySeq.size > 0) {
          const beforeSize = cur.inboxIdx.delayedBySeq.size;
          pruneSettledDelayedEntries(cur.inboxIdx, nowMs);
          if (cur.inboxIdx.delayedBySeq.size !== beforeSize) cur.projectedByOpts.clear();
        }
        snap = cur;
      } else {
        snap = loadOwnerRailBaseSnapshot(db, cache, nowMs, ver.dataVersion, ver.schemaVersion, ver.totalChanges);
        cache.snapshot = snap;
      }
    } else {
      snap = loadOwnerRailBaseSnapshot(db, cache, nowMs, ver.dataVersion, ver.schemaVersion, ver.totalChanges);
      cache.snapshot = snap;
    }
  }

  const optsKey = `${opts.limitPending ?? ''}|${opts.limitRecent ?? ''}|${opts.limitClosedRecent ?? ''}|${opts.offsetRecent ?? ''}|${opts.includeAllClosed === true ? '1' : '0'}`;
  if (!inTx) {
    const cachedProj = snap.projectedByOpts.get(optsKey);
    if (cachedProj && nowMs >= cachedProj.prevTransitionAt && nowMs < cachedProj.nextTransitionAt) {
      return cloneOwnerRailProjection(cachedProj.projection);
    }
  }
  const exposedRows = snap.allExposedRows;

  if (exposedRows.length === 0) {
    return {
      pending: [],
      recent: [],
      counts: { pending: 0, pendingNeedsReply: 0, pendingUnread: 0, recent: 0, unread: 0, totalExposed: 0 },
    };
  }

  const openRequestsByIssue = new Map<string, OwnerRailRequestSummary[]>();
  for (const entry of snap.openRequestsRaw) {
    if (entry.ibSeq !== null && entry.ibDeliverAt > entry.ibCreatedAt && entry.ibDeliverAt > nowMs) {
      continue;
    }
    const list = openRequestsByIssue.get(entry.summary.issueId);
    if (list) list.push(entry.summary);
    else openRequestsByIssue.set(entry.summary.issueId, [entry.summary]);
  }

  const { latestCloseAtByIssue, latestDeliverableAtByClosedUnreadIssue, deliverableAtByClosedUnreadIssue, ownerStateByIssue, inboxIdx } = snap;

  // Incremental indexed projection of Owner-visible inbox activity:
  // 1. Pending-eligible AI inbox seq (`max_seq`) & unseen delayed delivery timestamp (F04):
  //    strictly excludes `issue.closed`, Owner-authored, cc, quiet, and excluded synthetic kinds.
  // 2. Timeline-visible activity timestamp (`max_created_at`): preserves `issue.closed` and Owner
  //    `issue_say` / `issue.closed` so `recent` ordering reflects real timeline activity.
  const latestVisibleByIssue = new Map<
    string,
    { seq: number; createdAt: number; unseenDelayedDeliverAt: number; hasOwnerActivity: boolean }
  >();
  if (inboxIdx) {
    for (const r of exposedRows) {
      const issueId = r.id;
      const imm = inboxIdx.immediateByIssue.get(issueId);
      let hasOwnerActivity = imm?.hasOwnerActivity ?? false;
      let maxSeq = imm?.seq ?? 0;
      let maxCreatedAt = imm?.createdAt ?? 0;
      let maxUnseenDelayedDeliverAt = 0;
      const delayedSeqs = inboxIdx.delayedSeqsByIssue.get(issueId);
      if (delayedSeqs) {
        for (const dseq of delayedSeqs) {
          const d = inboxIdx.delayedBySeq.get(dseq);
          if (!d || d.deliverAt > nowMs) continue;
          hasOwnerActivity ||= d.hasOwnerActivity;
          if (d.isPendingEligibleAi) {
            if (d.seq > maxSeq) maxSeq = d.seq;
            if (
              inboxIdx.hasConsoleSeenCol &&
              (d.consoleSeenAt === null || d.consoleSeenAt < d.deliverAt) &&
              d.deliverAt > maxUnseenDelayedDeliverAt
            ) {
              maxUnseenDelayedDeliverAt = d.deliverAt;
            }
          }
          if (d.isTimelineVisible) {
            const ts = Math.max(d.createdAt, d.deliverAt);
            if (ts > maxCreatedAt) maxCreatedAt = ts;
          }
        }
      }
      if (maxSeq > 0 || maxCreatedAt > 0 || maxUnseenDelayedDeliverAt > 0 || hasOwnerActivity) {
        latestVisibleByIssue.set(issueId, {
          seq: normalizeInboxSeq(maxSeq),
          createdAt: maxCreatedAt,
          unseenDelayedDeliverAt: maxUnseenDelayedDeliverAt,
          hasOwnerActivity,
        });
      }
    }
  }

  interface DraftRailItem {
    row: (typeof exposedRows)[number];
    isClosed: boolean;
    ownerExposedAt: number;
    section: 'pending' | 'recent';
    attentionKind: 'needs_reply' | 'unread' | null;
    effectiveOpenReqs: OwnerRailRequestSummary[];
    latestOpenRequestAt: number;
    latestVisibleSeq: number;
    lastReadSeq: number;
    lastReadAt: number;
    effectiveManualUnread: boolean;
    starred: boolean;
    isUnread: boolean;
    hasUnreadDeliverable: boolean;
    lastActivityAt: number;
  }

  const pendingDrafts: DraftRailItem[] = [];
  const recentDrafts: DraftRailItem[] = [];
  let pendingNeedsReply = 0;
  let pendingUnread = 0;
  let unreadCount = 0;
  let directlyExposedCount = 0;
  let directlyExposedRecentCount = 0;

  for (const row of exposedRows) {
    const isDirectlyExposed = row.owner_exposed_at !== null && row.owner_exposed_at !== undefined;
    const ownerState = ownerStateByIssue.get(row.id);
    const starred = ownerState?.starred ?? false;
    if (!isDirectlyExposed && !starred) continue;
    if (isDirectlyExposed) directlyExposedCount += 1;

    const openReqs = isDirectlyExposed ? (openRequestsByIssue.get(row.id) ?? []) : [];
    const latestCloseAt = latestCloseAtByIssue.get(row.id) ?? 0;
    const visible = latestVisibleByIssue.get(row.id);

    const lastReadSeq = ownerState?.lastReadSeq ?? 0;
    const lastReadAt = ownerState?.lastReadAt ?? 0;
    const manualUnread = isDirectlyExposed ? (ownerState?.manualUnread ?? false) : false;
    const latestVisibleSeq = visible?.seq ?? 0;
    const unseenDelayedDeliverAt = visible?.unseenDelayedDeliverAt ?? 0;
    // F04: When `console_seen_at` exists, `unseenDelayedDeliverAt > 0` already guarantees
    // `console_seen_at IS NULL OR console_seen_at < deliver_at` on a delivered delayed row.
    // When `console_seen_at` is absent on pre-migration DBs, SQL emits `0`, so `> 0` is cleanly `false`.
    const hasUnseenDelayedDelivery = isDirectlyExposed && unseenDelayedDeliverAt > 0;
    const ownerCreated = isTrustedOwnerSenderId(row.created_by);
    const isClosed = isClosedIssueStatus(row.status);
    const closedFlags = isDirectlyExposed && isClosed ? parseClosedUnreadFlags(row) : NO_CLOSED_UNREAD_FLAGS;
    // Pending eligibility: closed issues (`done`/`cancelled`) NEVER carry open
    // `needs_reply` requests, NEVER trigger `hasUnseenAiExposure` (0-message issues), and NEVER
    // resurrect pre-upgrade historical closed rows into `pending`. Only closed issues explicitly
    // marked with `meta.closedUnread` (unread AI delivery preserved across AI close) or
    // `meta.closedManualUnread` (Owner explicitly clicked "Mark Unread" on a closed issue, or
    // preserved manual unread across AI close) surface in `pending` (`attentionKind: 'unread'`)
    // until Owner reads them.
    const effectiveOpenReqs = !isDirectlyExposed || isClosed ? [] : openReqs;
    const effectiveManualUnread = isDirectlyExposed && (!isClosed || closedFlags.closedManualUnread) && manualUnread;
    const hasUnseenAiExposure =
      isDirectlyExposed && !isClosed && !ownerCreated && latestVisibleSeq === 0 && lastReadSeq === 0 && lastReadAt === 0;
    const latestDeliverableAt =
      isDirectlyExposed && isClosed && closedFlags.closedUnread
        ? (latestDeliverableAtByClosedUnreadIssue.get(row.id) ?? 0)
        : 0;
    const hasUnreadDeliverableUpdate =
      isDirectlyExposed &&
      isClosed &&
      closedFlags.closedUnread &&
      latestDeliverableAt > 0 &&
      latestDeliverableAt > lastReadAt;
    const isUnread =
      isDirectlyExposed &&
      (effectiveManualUnread ||
        ((!isClosed || closedFlags.closedUnread) &&
          (latestVisibleSeq > lastReadSeq || hasUnseenDelayedDelivery)) ||
        hasUnreadDeliverableUpdate ||
        hasUnseenAiExposure);
    if (isUnread) unreadCount += 1;

    const isNeedsReply = isDirectlyExposed && !isClosed && effectiveOpenReqs.length > 0;
    const attentionKind: 'needs_reply' | 'unread' | null = isNeedsReply
      ? 'needs_reply'
      : isUnread
        ? 'unread'
        : null;
    const isPending = attentionKind !== null;

    const latestOpenRequestAt = effectiveOpenReqs.length > 0 ? effectiveOpenReqs[0]!.createdAt : 0;
    const ownerExposedAt = isDirectlyExposed ? Number(row.owner_exposed_at) : 0;
    // P2-2: Strictly Owner-visible activity ONLY for directly-exposed issues — NEVER raw issues.updated_at
    // (perturbed by internal AI chatter). Unexposed internal starred rows fall back to updated_at.
    const lastActivityAt = Math.max(
      latestOpenRequestAt,
      visible?.createdAt ?? 0,
      latestCloseAt,
      latestDeliverableAt,
      ownerExposedAt,
      isDirectlyExposed ? 0 : Number(row.updated_at ?? 0),
      Number(row.created_at ?? 0),
    );

    const draft: DraftRailItem = {
      row,
      isClosed,
      ownerExposedAt,
      section: isPending ? 'pending' : 'recent',
      attentionKind,
      effectiveOpenReqs,
      latestOpenRequestAt,
      latestVisibleSeq,
      lastReadSeq,
      lastReadAt,
      effectiveManualUnread,
      starred,
      isUnread,
      hasUnreadDeliverable: false,
      lastActivityAt,
    };

    if (isPending) {
      pendingDrafts.push(draft);
      if (attentionKind === 'needs_reply') pendingNeedsReply += 1;
      else pendingUnread += 1;
    } else if (
      ownerCreated ||
      row.had_request ||
      (isDirectlyExposed && row.has_deliverable) ||
      visible?.hasOwnerActivity
    ) {
      recentDrafts.push(draft);
      if (isDirectlyExposed) directlyExposedRecentCount += 1;
    } else if (starred) {
      // The flag tab also reads this projection. Use its existing flag-only sentinel.
      recentDrafts.push({ ...draft, ownerExposedAt: 0 });
    }
  }

  pendingDrafts.sort(
    (a, b) =>
      Number(a.row.priority) - Number(b.row.priority) ||
      (a.attentionKind === 'needs_reply' ? 0 : 1) - (b.attentionKind === 'needs_reply' ? 0 : 1) ||
      b.lastActivityAt - a.lastActivityAt ||
      Number(b.row.num) - Number(a.row.num),
  );

  recentDrafts.sort(
    (a, b) =>
      b.lastActivityAt - a.lastActivityAt ||
      Number(b.row.num) - Number(a.row.num),
  );

  const keptPendingDrafts =
    typeof opts.limitPending === 'number' && opts.limitPending >= 0
      ? pendingDrafts.slice(0, Math.trunc(opts.limitPending))
      : pendingDrafts;

  const effectiveOffsetRecent =
    typeof opts.offsetRecent === 'number' && Number.isFinite(opts.offsetRecent) && opts.offsetRecent > 0
      ? Math.trunc(opts.offsetRecent)
      : 0;
  let keptRecentDrafts: DraftRailItem[];
  let hasMoreRecent = false;
  if (typeof opts.limitRecent === 'number' && opts.limitRecent >= 0) {
    const cap = Math.trunc(opts.limitRecent);
    keptRecentDrafts = recentDrafts.slice(effectiveOffsetRecent, effectiveOffsetRecent + cap);
    hasMoreRecent = effectiveOffsetRecent + keptRecentDrafts.length < recentDrafts.length;
  } else if (opts.includeAllClosed === true) {
    keptRecentDrafts = effectiveOffsetRecent > 0 ? recentDrafts.slice(effectiveOffsetRecent) : recentDrafts;
  } else {
    const closedCap =
      typeof opts.limitClosedRecent === 'number' && Number.isFinite(opts.limitClosedRecent) && opts.limitClosedRecent >= 0
        ? Math.trunc(opts.limitClosedRecent)
        : DEFAULT_OWNER_RAIL_CLOSED_RECENT_LIMIT;
    if (effectiveOffsetRecent > 0) {
      keptRecentDrafts = recentDrafts.slice(effectiveOffsetRecent, effectiveOffsetRecent + closedCap);
      hasMoreRecent = effectiveOffsetRecent + keptRecentDrafts.length < recentDrafts.length;
    } else {
      keptRecentDrafts = [];
      let closedKept = 0;
      for (const d of recentDrafts) {
        if (!d.isClosed || d.starred) {
          keptRecentDrafts.push(d);
        } else if (closedKept < closedCap) {
          keptRecentDrafts.push(d);
          closedKept += 1;
        } else {
          hasMoreRecent = true;
        }
      }
    }
  }

  // Resolve artifact freshness only for unread rail rows that actually have
  // deliverables. This keeps the common text-reply path indexed and avoids
  // one query per issue while matching the per-path tab read watermark.
  for (const draft of keptPendingDrafts) {
    if (!draft.isUnread || !draft.isClosed || !draft.row.has_deliverable) continue;
    const latestAt = latestDeliverableAtByClosedUnreadIssue.get(draft.row.id) ?? 0;
    const tabSeen = ownerStateByIssue.get(draft.row.id)?.tabSeen ?? {};
    const paths = deliverableAtByClosedUnreadIssue.get(draft.row.id);
    if (paths) for (const [path, at] of paths) {
      if (at > Math.max(draft.lastReadAt, tabSeen[path] ?? 0, tabSeen[path.replaceAll('\\', '/')] ?? 0)) { draft.hasUnreadDeliverable = true; break; }
    }
    if (!draft.hasUnreadDeliverable && !paths && latestAt > draft.lastReadAt) draft.hasUnreadDeliverable = true;
  }
  const unreadDeliverableIds = keptPendingDrafts
    .filter((d) => d.isUnread && !d.isClosed && d.row.has_deliverable)
    .map((d) => d.row.id);
  if (cache.hasDeliverables && unreadDeliverableIds.length > 0) {
    let unreadCutoverAt = 0;
    if (cache.stmtUnreadCutoverAt) {
      const cutRow = cache.stmtUnreadCutoverAt.get(UNREAD_CUTOVER_KEY) as { val?: string } | undefined;
      const parsedCut = Number(cutRow?.val ?? 0);
      if (Number.isFinite(parsedCut) && parsedCut > 0) unreadCutoverAt = Math.trunc(parsedCut);
    }
    const byIssue = batchLoadIssueDeliverableUpdatedAt(db, unreadDeliverableIds);
    for (const draft of keptPendingDrafts) {
      if (!draft.isUnread || !draft.row.has_deliverable) continue;
      const paths = byIssue.get(draft.row.id);
      if (!paths) continue;
      const seen = ownerStateByIssue.get(draft.row.id)?.tabSeen ?? {};
      for (const [path, at] of paths) {
        if (unreadCutoverAt > 0 && at < unreadCutoverAt) continue;
        if (at > Math.max(seen[path] ?? 0, seen[path.replaceAll('\\', '/')] ?? 0)) {
          draft.hasUnreadDeliverable = true;
          break;
        }
      }
    }
  }

  // Batch-preload full close-event summaries ONLY for kept items not yet cached on the snapshot.
  if (cache.stmtLatestCloseForIssue && latestCloseAtByIssue.size > 0) {
    const missingCloseIds: string[] = [];
    const seenMissingCloseIds = new Set<string>();
    const collectMissing = (drafts: readonly DraftRailItem[]) => {
      for (const d of drafts) {
        const id = d.row.id;
        if (
          latestCloseAtByIssue.has(id) &&
          !snap.latestCloseEventByIssue.has(id) &&
          !seenMissingCloseIds.has(id)
        ) {
          seenMissingCloseIds.add(id);
          missingCloseIds.push(id);
        }
      }
    };
    collectMissing(keptPendingDrafts);
    collectMissing(keptRecentDrafts);
    if (missingCloseIds.length > 0) {
      const batchLoaded = batchLoadLatestCloseEvents(db, missingCloseIds);
      for (const id of missingCloseIds) {
        snap.latestCloseEventByIssue.set(id, batchLoaded.get(id) ?? null);
      }
    }
  }

  // Hydrate full close-event summaries and parsed meta JSON lazily ONLY for kept items.
  const getLatestClose = (issueId: string): OwnerRailCloseSummary | null => {
    if (!latestCloseAtByIssue.has(issueId) || !cache.stmtLatestCloseForIssue) return null;
    if (snap.latestCloseEventByIssue.has(issueId)) {
      return snap.latestCloseEventByIssue.get(issueId) ?? null;
    }
    const r = cache.stmtLatestCloseForIssue.get(issueId) as
      | {
          id: number;
          issue_id: string;
          status: string;
          summary: string;
          closed_by: string;
          inbox_seq: number | null;
          created_at: number;
        }
      | undefined;
    const summary: OwnerRailCloseSummary | null = r
      ? {
          id: Number(r.id),
          issueId: r.issue_id,
          status: r.status === 'cancelled' ? 'cancelled' : 'done',
          summary: r.summary ?? '',
          closedBy: r.closed_by,
          inboxSeq: r.inbox_seq !== null && r.inbox_seq !== undefined ? Number(r.inbox_seq) : null,
          createdAt: Number(r.created_at),
        }
      : null;
    snap.latestCloseEventByIssue.set(issueId, summary);
    return summary;
  };

  const materialize = (d: DraftRailItem): OwnerRailItem => {
    const { row } = d;
    const latestClose = getLatestClose(row.id);
    const meta =
      row.parsedMeta !== undefined
        ? row.parsedMeta
        : (row.parsedMeta = parseJsonObject(row.meta ?? undefined));
    const result = resolveCanonicalIssueResult(latestClose, meta);
    return {
      id: row.id,
      num: Number(row.num),
      title: row.title,
      status: row.status,
      priority: Number(row.priority),
      assigneeId: row.assignee_id,
      deferUntil:
        row.defer_until !== null && row.defer_until !== undefined ? Number(row.defer_until) : null,
      createdBy: row.created_by,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      ownerExposedAt: d.ownerExposedAt,
      section: d.section,
      attentionKind: d.attentionKind,
      openRequestCount: d.effectiveOpenReqs.length,
      openRequests: d.effectiveOpenReqs.length > 0 ? d.effectiveOpenReqs.map((r) => ({ ...r })) : [],
      latestOpenRequestAt: d.latestOpenRequestAt,
      latestVisibleSeq: d.latestVisibleSeq,
      lastReadSeq: d.lastReadSeq,
      lastReadAt: d.lastReadAt,
      manualUnread: d.effectiveManualUnread,
      starred: d.starred,
      isUnread: d.isUnread,
      ...(d.hasUnreadDeliverable ? { hasUnreadDeliverable: true } : {}),
      lastActivityAt: d.lastActivityAt,
      // The rail only needs the close timestamp for unread/reply reconciliation.
      // Keep the canonical result above, while avoiding a second copy of a
      // potentially multi-KB close summary and its internal actor metadata.
      latestClose: latestClose
        ? {
            id: latestClose.id,
            issueId: latestClose.issueId,
            status: latestClose.status,
            createdAt: latestClose.createdAt,
          } as OwnerRailCloseSummary
        : null,
      result,
    };
  };

  const projection: OwnerRailProjection = {
    pending: keptPendingDrafts.map(materialize),
    recent: keptRecentDrafts.map(materialize),
    counts: {
      pending: pendingDrafts.length,
      pendingNeedsReply,
      pendingUnread,
      recent: directlyExposedRecentCount,
      unread: unreadCount,
      totalExposed: directlyExposedCount,
    },
    ...(hasMoreRecent ? { hasMoreRecent: true } : {}),
  };
  if (!inTx) {
    if (snap.projectedByOpts.size >= 16) snap.projectedByOpts.clear();
    const bounds = computeOwnerRailTransitionBounds(snap, nowMs);
    snap.projectedByOpts.set(optsKey, {
      prevTransitionAt: bounds.prevTransitionAt,
      nextTransitionAt: bounds.nextTransitionAt,
      projection: cloneOwnerRailProjection(projection),
    });
  }
  return projection;
}

const DELIVERABLE_CHUNK_SIZE = 500;

function parseClosedUnreadMetaFlags(rawMeta: OwnerSignalIssueInput['meta']): ClosedUnreadMetaFlags {
  if (!rawMeta) return NO_CLOSED_UNREAD_FLAGS;
  if (typeof rawMeta === 'string') {
    if (!rawMeta.includes('"closedUnread"') && !rawMeta.includes('"closedManualUnread"')) {
      return NO_CLOSED_UNREAD_FLAGS;
    }
    const parsed = parseJsonObject(rawMeta);
    const closedUnread = parsed?.closedUnread === true;
    const closedManualUnread = parsed?.closedManualUnread === true;
    return closedUnread || closedManualUnread ? { closedUnread, closedManualUnread } : NO_CLOSED_UNREAD_FLAGS;
  }
  if (typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    const closedUnread = rawMeta.closedUnread === true;
    const closedManualUnread = rawMeta.closedManualUnread === true;
    return closedUnread || closedManualUnread ? { closedUnread, closedManualUnread } : NO_CLOSED_UNREAD_FLAGS;
  }
  return NO_CLOSED_UNREAD_FLAGS;
}

export interface OwnerIssueStateProjection {
  owner_signal: OwnerSignal;
  ownerSignal: OwnerSignal;
  notify_at: number;
  notifyAt: number;
  latestUnreadSeq: number;
  lastReadSeq: number;
  lastReadAt: number;
  manualUnread: boolean;
  starred: boolean;
  tabSeenAt: Record<string, number>;
  openRequestCount?: number;
  hasUnseenDelayed?: boolean;
}

export function buildOwnerIssueStateProjection(
  issue: OwnerSignalIssueInput & {
    notify_at?: number | null;
    notifyAt?: number | null;
  },
  ownerState?: OwnerIssueStateRecord | null,
  latestUnreadSeq?: number,
  openRequestCount?: number,
  hasUnseenDelayed?: boolean,
): OwnerIssueStateProjection {
  const isClosed = issue.state === 'closed' || isClosedIssueStatus(issue.status);
  const rawNotifyAt = issue.notify_at ?? issue.notifyAt ?? 0;
  const notifyAt =
    typeof rawNotifyAt === 'number' && Number.isFinite(rawNotifyAt) && rawNotifyAt > 0
      ? Math.trunc(rawNotifyAt)
      : 0;
  let ownerSignal = resolveEffectiveOwnerSignal(issue);
  if (!isClosed && typeof openRequestCount === 'number') {
    if (openRequestCount > 0) {
      ownerSignal = 'needs_decision';
    } else if (
      ownerSignal === 'needs_decision' &&
      (ownerState?.lastReadAt ?? 0) > 0 &&
      (ownerState?.lastReadAt ?? 0) >= notifyAt
    ) {
      ownerSignal = 'quiet';
    }
  }
  const closedFlags = isClosed ? parseClosedUnreadMetaFlags(issue.meta) : NO_CLOSED_UNREAD_FLAGS;
  const allowUnreadDelivery = !isClosed || closedFlags.closedUnread;
  const unreadSeq =
    allowUnreadDelivery && typeof latestUnreadSeq === 'number' && Number.isFinite(latestUnreadSeq) && latestUnreadSeq > 0
      ? normalizeInboxSeq(latestUnreadSeq)
      : 0;
  const effectiveOpenRequestCount =
    !isClosed && typeof openRequestCount === 'number' && openRequestCount > 0 ? openRequestCount : 0;
  const effectiveHasUnseenDelayed = allowUnreadDelivery && Boolean(hasUnseenDelayed);
  const effectiveManualUnread = (!isClosed || closedFlags.closedManualUnread) && (ownerState?.manualUnread ?? false);

  return {
    owner_signal: ownerSignal,
    ownerSignal,
    notify_at: notifyAt,
    notifyAt,
    latestUnreadSeq: unreadSeq,
    lastReadSeq: normalizeInboxSeq(ownerState?.lastReadSeq ?? 0),
    lastReadAt: ownerState?.lastReadAt ?? 0,
    manualUnread: effectiveManualUnread,
    starred: ownerState?.starred ?? false,
    tabSeenAt: ownerState ? { ...ownerState.tabSeen } : {},
    ...(effectiveOpenRequestCount > 0 ? { openRequestCount: effectiveOpenRequestCount } : {}),
    ...(effectiveHasUnseenDelayed ? { hasUnseenDelayed: true } : {}),
  };
}

/**
 * Batch-loads latest `deliverables.at` per canonical path for a set of issues using
 * `idx_deliverables_source(source_kind, source_id)` with zero full-table scans.
 */
export function batchLoadIssueDeliverableUpdatedAt(
  db: DatabaseSync,
  issueIds: readonly string[],
  canonicalizePath?: (rawPath: string) => string,
): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  if (issueIds.length === 0) return out;

  forEachChunk(issueIds, DELIVERABLE_CHUNK_SIZE, (chunk) => {
    const ph = sqlPlaceholders(chunk.length);
    let rows: Array<{ source_id: string; file_path: string; max_at: number }>;
    try {
      rows = db
        .prepare(
          `SELECT source_id, file_path, MAX(at) AS max_at
           FROM deliverables
           WHERE source_kind = 'issue'
             AND source_id IN (${ph})
             AND removed_from_source = 0
           GROUP BY source_id, file_path`,
        )
        .all(...chunk) as unknown as Array<{ source_id: string; file_path: string; max_at: number }>;
    } catch {
      try {
        rows = db
          .prepare(
            `SELECT source_id, file_path, MAX(at) AS max_at
             FROM deliverables
             WHERE source_kind = 'issue'
               AND source_id IN (${ph})
             GROUP BY source_id, file_path`,
          )
          .all(...chunk) as unknown as Array<{ source_id: string; file_path: string; max_at: number }>;
      } catch {
        return;
      }
    }

    for (const r of rows) {
      const at = Number(r.max_at ?? 0);
      if (!Number.isFinite(at) || at <= 0) continue;
      let perIssue = out.get(r.source_id);
      if (!perIssue) {
        perIssue = new Map<string, number>();
        out.set(r.source_id, perIssue);
      }
      const canonical = canonicalizePath ? canonicalizePath(r.file_path) : r.file_path;
      if (canonical) {
        const prev = perIssue.get(canonical) ?? 0;
        if (at > prev) perIssue.set(canonical, at);
      }
      if (r.file_path && r.file_path !== canonical) {
        const prevRaw = perIssue.get(r.file_path) ?? 0;
        if (at > prevRaw) perIssue.set(r.file_path, at);
      }
    }
  });
  return out;
}

export function resolveDeliverableTabUpdatedAt(
  deliverableAtByPath: ReadonlyMap<string, number> | undefined,
  canonicalPath: string,
  unreadCutoverAt: number,
): number | undefined {
  if (!deliverableAtByPath || !canonicalPath) return undefined;
  const at = deliverableAtByPath.get(canonicalPath);
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return undefined;
  if (unreadCutoverAt > 0 && at < unreadCutoverAt) return undefined;
  return Math.trunc(at);
}
