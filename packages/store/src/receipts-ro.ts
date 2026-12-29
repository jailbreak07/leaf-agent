import { forEachChunk, getTableIndexes, hasTableColumn, readDbVersionSnapshot, sqlPlaceholders, prepareInboxQuery } from './db.ts';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isOwnerInboxMessage, parseInboxPayloadFlags } from './owner-inbox.ts';
import { FEED_INBOX_AT_WHERE, FEED_INBOX_CONTENT_WHERE } from './watermarks.ts';

export interface WireReceipt {
  replyId?: string;
  repliedAt?: number | null;
  deliveredAt?: number | null;
  wokenAt?: number | null;
  failed?: boolean;
  readAt?: number | null;
  readerId?: string | null;
  readerName?: string | null;
}

export interface ActorReceiptInfo {
  id: string;
  name: string;
  status: string;
  updated_at: number;
}

interface IssueInboxRow {
  seq: number;
  ref_id: string;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  created_at: number;
  drained_at: number | null;
}

interface ScheduledSeqRow {
  seq: number;
  deliver_at: number;
}

const MAX_CACHED_ISSUE_RECEIPT_ENTRIES = 20_000;
const SCHEDULED_LOOKAHEAD_LIMIT = 256;

/**
 * Pairwise-disjoint, exhaustive ASCII `sender_id` ranges covering every string that can match
 * `ownerInboxSqlPredicate()` (`LOWER(TRIM(sender_id)) IN ('user', 'owner')` or `im:...`),
 * including mixed-case variants like `uSeR`/`oWnEr`.
 * Each branch hits `idx_inbox_sender_created_seq_desc` as a covering index `SEARCH`.
 */
const OWNER_AUTHORED_SENDER_RANGES: readonly string[] = [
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

interface IssueInboxIndex {
  lastSeq: number;
  dv: number;
  sv: number;
  tc: number;
  lastNowMs: number;
  nextScheduledDeliverAt: number | null;
  userRowCount: number | null;
  ownerAuthoredCount: number | null;
  fallbackRowCount: number | null;
  byIssue: Map<string, IssueInboxRow | null>;
  pendingSeqs: Map<number, string>;
  scheduledSeqs: Set<number>;
  stmtMaxInboxSeq: StatementSync;
  stmtUserCountAt: StatementSync | null;
  stmtOwnerAuthoredCountBranches: StatementSync[];
  stmtFallbackCountAt: StatementSync | null;
  stmtLatestForIssue: StatementSync;
  stmtDelta: StatementSync;
  stmtNextScheduledUndrained: StatementSync;
  stmtNextScheduledDrained: StatementSync;
  stmtDueScheduledUndrained: StatementSync;
  stmtDueScheduledDrained: StatementSync;
}

interface TrackingCountsAt {
  userPrevCnt: number | null;
  userTotalCnt: number | null;
  ownerPrevCnt: number | null;
  ownerTotalCnt: number | null;
  fallbackPrevCnt: number | null;
  fallbackTotalCnt: number | null;
}

const issueInboxIndexByDb = new WeakMap<DatabaseSync, IssueInboxIndex>();

function createIssueInboxIndex(db: DatabaseSync): IssueInboxIndex {
  const indexNames = getTableIndexes(db, 'inbox');
  const lockScheduledIndex = indexNames.has('idx_inbox_scheduled');
  const lockDrainedIndex = indexNames.has('idx_inbox_drained_at');
  const hasUserTargetIndex =
    indexNames.has('idx_inbox_console_unseen') || indexNames.has('idx_inbox_pending');
  const hasSenderCreatedIndex = indexNames.has('idx_inbox_sender_created_seq_desc');
  const hasRefIdIndex = indexNames.has('idx_inbox_ref_id');
  const useCoveringPartitionCounts = hasUserTargetIndex && hasSenderCreatedIndex;

  const stmtUserCountAt = useCoveringPartitionCounts
    ? db.prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN seq <= ?1 THEN 1 ELSE 0 END), 0) AS prev_cnt,
           COUNT(*) AS total_cnt
         FROM inbox
         WHERE target_actor_id = 'user' AND +seq <= ?2`,
      )
    : null;
  const stmtOwnerAuthoredCountBranches = useCoveringPartitionCounts
    ? OWNER_AUTHORED_SENDER_RANGES.map((rangeSql) =>
        db.prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN seq <= ?1 THEN 1 ELSE 0 END), 0) AS prev_cnt,
             COUNT(*) AS total_cnt
           FROM inbox
           WHERE ${rangeSql} AND +seq <= ?2`,
        ),
      )
    : [];
  const stmtFallbackCountAt = useCoveringPartitionCounts
    ? null
    : db.prepare(
        hasRefIdIndex
          ? `SELECT
               COALESCE(SUM(CASE WHEN seq <= ?1 THEN 1 ELSE 0 END), 0) AS prev_cnt,
               COUNT(*) AS total_cnt
             FROM inbox
             WHERE ref_id IS NOT NULL AND +seq <= ?2`
          : `SELECT
               COALESCE(SUM(CASE WHEN seq <= ?1 THEN 1 ELSE 0 END), 0) AS prev_cnt,
               COUNT(*) AS total_cnt
             FROM inbox
             WHERE seq <= ?2`,
      );

  return {
    lastSeq: -1,
    dv: -1,
    sv: -1,
    tc: -1,
    lastNowMs: -1,
    nextScheduledDeliverAt: null,
    userRowCount: null,
    ownerAuthoredCount: null,
    fallbackRowCount: null,
    byIssue: new Map(),
    pendingSeqs: new Map(),
    scheduledSeqs: new Set(),
    stmtMaxInboxSeq: db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM inbox`),
    stmtUserCountAt,
    stmtOwnerAuthoredCountBranches,
    stmtFallbackCountAt,
    stmtLatestForIssue: db.prepare(buildLatestIssueInboxForIssueSql()),
    stmtDelta: db.prepare(buildLatestIssueInboxDeltaSql()),
    stmtNextScheduledUndrained: db.prepare(buildNextScheduledIssueInboxUndrainedSql()),
    stmtNextScheduledDrained: db.prepare(buildNextScheduledIssueInboxDrainedSql()),
    stmtDueScheduledUndrained: db.prepare(buildDueScheduledIssueInboxUndrainedSql(lockScheduledIndex)),
    stmtDueScheduledDrained: db.prepare(buildDueScheduledIssueInboxDrainedSql(lockDrainedIndex)),
  };
}

function readTrackingCountsAt(
  idx: IssueInboxIndex,
  prevSeq: number,
  currSeq: number,
): TrackingCountsAt {
  if (idx.stmtUserCountAt && idx.stmtOwnerAuthoredCountBranches.length > 0) {
    const userRow = idx.stmtUserCountAt.get(prevSeq, currSeq) as
      | { prev_cnt?: number; total_cnt?: number }
      | undefined;
    let ownerPrevCnt = 0;
    let ownerTotalCnt = 0;
    for (const stmt of idx.stmtOwnerAuthoredCountBranches) {
      const row = stmt.get(prevSeq, currSeq) as
        | { prev_cnt?: number; total_cnt?: number }
        | undefined;
      ownerPrevCnt += Number(row?.prev_cnt ?? 0);
      ownerTotalCnt += Number(row?.total_cnt ?? 0);
    }
    return {
      userPrevCnt: Number(userRow?.prev_cnt ?? 0),
      userTotalCnt: Number(userRow?.total_cnt ?? 0),
      ownerPrevCnt,
      ownerTotalCnt,
      fallbackPrevCnt: null,
      fallbackTotalCnt: null,
    };
  }
  const fbRow = idx.stmtFallbackCountAt?.get(prevSeq, currSeq) as
    | { prev_cnt?: number; total_cnt?: number }
    | undefined;
  return {
    userPrevCnt: null,
    userTotalCnt: null,
    ownerPrevCnt: null,
    ownerTotalCnt: null,
    fallbackPrevCnt: Number(fbRow?.prev_cnt ?? 0),
    fallbackTotalCnt: Number(fbRow?.total_cnt ?? 0),
  };
}

function resetIssueInboxIndex(idx: IssueInboxIndex, nowMs: number): void {
  idx.byIssue.clear();
  idx.pendingSeqs.clear();
  idx.scheduledSeqs.clear();
  const maxSeq = Number((idx.stmtMaxInboxSeq.get() as { seq?: number } | undefined)?.seq ?? 0);
  idx.lastSeq = maxSeq;
  const counts = readTrackingCountsAt(idx, maxSeq, maxSeq);
  idx.userRowCount = counts.userTotalCnt;
  idx.ownerAuthoredCount = counts.ownerTotalCnt;
  idx.fallbackRowCount = counts.fallbackTotalCnt;
  refreshNextScheduled(idx, nowMs);
}

function setCachedIssueRow(idx: IssueInboxIndex, issueId: string, row: IssueInboxRow | null): void {
  const prev = idx.byIssue.get(issueId);
  if (prev) idx.pendingSeqs.delete(Number(prev.seq));
  if (idx.byIssue.has(issueId)) {
    idx.byIssue.delete(issueId);
  } else if (idx.byIssue.size >= MAX_CACHED_ISSUE_RECEIPT_ENTRIES) {
    const oldestKey = idx.byIssue.keys().next().value;
    if (oldestKey !== undefined) {
      const oldestRow = idx.byIssue.get(oldestKey);
      if (oldestRow) idx.pendingSeqs.delete(Number(oldestRow.seq));
      idx.byIssue.delete(oldestKey);
    }
  }
  idx.byIssue.set(issueId, row);
  if (row && isUserInboxSender(row.kind, row.sender_id) && (row.drained_at == null || Number(row.drained_at) <= 0)) {
    idx.pendingSeqs.set(Number(row.seq), issueId);
  }
}

function mergeIssueInboxRow(
  idx: IssueInboxIndex,
  row: IssueInboxRow,
  onlyIfCached: boolean,
): void {
  if (!row.ref_id) return;
  const cachedExists = idx.byIssue.has(row.ref_id);
  if (onlyIfCached && !cachedExists) return;
  const prev = idx.byIssue.get(row.ref_id);
  if (prev && Number(prev.seq) >= Number(row.seq)) return;
  setCachedIssueRow(idx, row.ref_id, row);
}

function refreshNextScheduled(idx: IssueInboxIndex, nowMs: number): void {
  idx.scheduledSeqs.clear();
  let minDeliverAt: number | null = null;
  const undrained = idx.stmtNextScheduledUndrained.all(nowMs) as unknown as ScheduledSeqRow[];
  for (const r of undrained) {
    const d = Number(r.deliver_at);
    idx.scheduledSeqs.add(Number(r.seq));
    if (minDeliverAt === null || d < minDeliverAt) minDeliverAt = d;
  }
  const drained = idx.stmtNextScheduledDrained.all(nowMs) as unknown as ScheduledSeqRow[];
  for (const r of drained) {
    const d = Number(r.deliver_at);
    idx.scheduledSeqs.add(Number(r.seq));
    if (minDeliverAt === null || d < minDeliverAt) minDeliverAt = d;
  }
  idx.nextScheduledDeliverAt = minDeliverAt;
}

export function isUserInboxSender(
  kind: string | null | undefined,
  senderId: string | null | undefined,
): boolean {
  return isOwnerInboxMessage({ senderId, kind });
}

// A terminal failure drains the scheduler queue even when no engine processed the message.
export function inboxFailureSelect(db: DatabaseSync): string {
  if (!hasTableColumn(db, 'turn_attempt_inbox', 'status')) return '0 AS processing_failed';
  return `CASE WHEN inbox.drained_at IS NOT NULL THEN (
    SELECT status IN ('failed', 'exhausted') FROM turn_attempt_inbox
    WHERE actor_id = inbox.target_actor_id AND inbox_seq = inbox.seq
    ORDER BY updated_at DESC, attempt_num DESC LIMIT 1
  ) END AS processing_failed`;
}

// Both lookups seek by (actor_id, inbox_seq). A running claim is visible before
// drain. For old commits, only repair a drain stamped at the very same boundary
// as the completed claim, never a separate mid-turn take or cancellation.
export function inboxReceiptSelect(db: DatabaseSync): string {
  const failure = inboxFailureSelect(db);
  if (!hasTableColumn(db, 'turn_attempts', 'started_at') || !hasTableColumn(db, 'turn_attempt_inbox', 'status')) {
    return `${failure}, NULL AS claimed_at`;
  }
  // The API runner persists injected input with the tool step, then drains it
  // after the next model step. An answer may already exist by that boundary.
  const injected = hasTableColumn(db, 'messages_meta', 'meta') ? `CASE WHEN inbox.drained_at IS NOT NULL
    AND inbox.kind = 'user_message' THEN (
      SELECT MIN(m.created_at, inbox.drained_at) FROM messages_meta m
      WHERE m.id = 'inbox:' || inbox.target_actor_id || ':' || inbox.seq
        AND json_valid(m.meta) AND json_extract(m.meta, '$.midTurnInjected') = 1
    ) END` : 'NULL';
  return `${failure}, CASE WHEN inbox.target_actor_id != 'user' THEN COALESCE((
    SELECT MAX(a.started_at) FROM turn_attempt_inbox t
    JOIN turn_attempts a USING (actor_id, attempt_id)
    WHERE t.actor_id = inbox.target_actor_id AND t.inbox_seq = inbox.seq
      AND ((inbox.drained_at IS NULL AND t.status = 'running' AND a.status = 'running')
        OR (t.status = 'completed' AND t.updated_at = inbox.drained_at))
  ), ${injected}) END AS claimed_at`;
}

export function buildInboxReceipt(
  row: {
    seq: number;
    target_actor_id: string;
    created_at: number;
    drained_at?: number | null;
    claimed_at?: number | null;
    processing_failed?: number | null;
    replied_at?: number | null;
  },
  actor?: Pick<ActorReceiptInfo, 'id' | 'name' | 'status' | 'updated_at'>,
  rootActorId?: string,
): WireReceipt {
  const deliveredAt = Number(row.created_at ?? 0);
  const consumedAt = Number(row.claimed_at ?? row.drained_at);
  const readAt = !row.processing_failed && consumedAt > 0 ? Math.max(deliveredAt, consumedAt) : null;
  const repliedAt = row.replied_at != null && Number(row.replied_at) > 0 ? Number(row.replied_at) : null;
  const targetId = row.target_actor_id === 'root' && rootActorId ? rootActorId : row.target_actor_id;
  const actorUpdatedAt = Number(actor?.updated_at ?? 0);
  const wokenAt = readAt !== null
    ? Math.min(deliveredAt, readAt)
    : actor?.status === 'running' && actorUpdatedAt >= deliveredAt
      ? actorUpdatedAt
      : null;
  const readerName = actor?.name || targetId || null;
  return {
    replyId: `inbox:${Number(row.seq)}`,
    ...(repliedAt !== null ? { repliedAt } : {}),
    deliveredAt,
    ...(wokenAt !== null ? { wokenAt } : {}),
    ...(row.processing_failed ? { failed: true } : {}),
    ...(readAt !== null ? { readAt } : {}),
    ...(targetId ? { readerId: targetId } : {}),
    ...(readerName ? { readerName } : {}),
  };
}

export function fetchActorReceiptMap(
  db: DatabaseSync,
  actorIds: Iterable<string>,
): Map<string, ActorReceiptInfo> {
  const unique = [...new Set([...actorIds].filter(Boolean))];
  const map = new Map<string, ActorReceiptInfo>();
  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200);
    const rows = db
      .prepare(`SELECT id, name, status, updated_at FROM actors WHERE id IN (${sqlPlaceholders(chunk.length)})`)
      .all(...chunk) as unknown as ActorReceiptInfo[];
    for (const r of rows) map.set(r.id, r);
  }
  return map;
}

function resetAndStampIssueInboxIndex(
  idx: IssueInboxIndex,
  nowMs: number,
  dv: number,
  sv: number,
  tc: number,
): IssueInboxIndex {
  resetIssueInboxIndex(idx, nowMs);
  idx.dv = dv;
  idx.sv = sv;
  idx.tc = tc;
  idx.lastNowMs = nowMs;
  return idx;
}

function getOrSyncIssueInboxIndex(db: DatabaseSync, nowMs: number): IssueInboxIndex {
  let idx = issueInboxIndexByDb.get(db);
  if (!idx) {
    idx = createIssueInboxIndex(db);
    issueInboxIndexByDb.set(db, idx);
  }
  const { dataVersion: dv, schemaVersion: sv, totalChanges: tc } =
    readDbVersionSnapshot(db) ?? { dataVersion: 0, schemaVersion: 0, totalChanges: 0 };

  if (idx.sv !== -1 && idx.sv !== sv) {
    idx = createIssueInboxIndex(db);
    issueInboxIndexByDb.set(db, idx);
  }

  const clockRegressed = idx.lastNowMs !== -1 && nowMs < idx.lastNowMs;
  if (clockRegressed) {
    return resetAndStampIssueInboxIndex(idx, nowMs, dv, sv, tc);
  }

  const dbChanged = idx.dv !== dv || idx.sv !== sv || idx.tc !== tc;
  const expiredBySchedule =
    idx.nextScheduledDeliverAt !== null && nowMs >= idx.nextScheduledDeliverAt;

  if (!dbChanged && !expiredBySchedule) {
    idx.lastNowMs = nowMs;
    return idx;
  }

  if (idx.lastSeq < 0) {
    // Cold start: initialize watermark and covering-index row counts at current head; individual
    // issues are fetched lazily via `idx_inbox_ref_id (ref_id=?) ORDER BY seq DESC LIMIT 1` with zero full-table scan.
    return resetAndStampIssueInboxIndex(idx, nowMs, dv, sv, tc);
  }

  const prevScheduledAt = idx.nextScheduledDeliverAt;
  let cacheCleared = false;

  if (dbChanged) {
    const maxSeq = Number((idx.stmtMaxInboxSeq.get() as { seq?: number } | undefined)?.seq ?? 0);
    if (maxSeq < idx.lastSeq) {
      idx.byIssue.clear();
      idx.pendingSeqs.clear();
      idx.scheduledSeqs.clear();
      idx.lastSeq = maxSeq;
      const counts = readTrackingCountsAt(idx, maxSeq, maxSeq);
      idx.userRowCount = counts.userTotalCnt;
      idx.ownerAuthoredCount = counts.ownerTotalCnt;
      idx.fallbackRowCount = counts.fallbackTotalCnt;
      cacheCleared = true;
    } else {
      const prevLastSeq = idx.lastSeq;
      const targetSeq = Math.max(prevLastSeq, maxSeq);

      // Detect ANY mid-stream DELETE (e.g. dedupKey replacing a cached AI or drained
      // Owner inbox row with a future-scheduled/cc row, or direct DELETE) via atomic
      // covering-index row counts at `seq <= prevLastSeq` and `seq <= targetSeq`.
      const counts = readTrackingCountsAt(idx, prevLastSeq, targetSeq);
      const midStreamDeleteDetected =
        (counts.userPrevCnt !== null &&
          idx.userRowCount !== null &&
          counts.userPrevCnt !== idx.userRowCount) ||
        (counts.ownerPrevCnt !== null &&
          idx.ownerAuthoredCount !== null &&
          counts.ownerPrevCnt !== idx.ownerAuthoredCount) ||
        (counts.fallbackPrevCnt !== null &&
          idx.fallbackRowCount !== null &&
          counts.fallbackPrevCnt !== idx.fallbackRowCount);

      if (midStreamDeleteDetected) {
        idx.byIssue.clear();
        idx.pendingSeqs.clear();
        idx.scheduledSeqs.clear();
        idx.lastSeq = targetSeq;
        idx.userRowCount = counts.userTotalCnt;
        idx.ownerAuthoredCount = counts.ownerTotalCnt;
        idx.fallbackRowCount = counts.fallbackTotalCnt;
        cacheCleared = true;
      } else {
        if (targetSeq > prevLastSeq) {
          const delta = idx.stmtDelta.all(prevLastSeq, nowMs) as unknown as IssueInboxRow[];
          for (const r of delta) {
            const seq = Number(r.seq);
            if (seq > targetSeq) break;
            mergeIssueInboxRow(idx, r, false);
          }
        }
        idx.lastSeq = targetSeq;
        idx.userRowCount = counts.userTotalCnt;
        idx.ownerAuthoredCount = counts.ownerTotalCnt;
        idx.fallbackRowCount = counts.fallbackTotalCnt;

        if (idx.pendingSeqs.size > 0) {
          forEachChunk([...idx.pendingSeqs.keys()], 200, (chunk) => {
            const found = new Set<number>();
            for (const u of db
              .prepare(
                `SELECT seq, ref_id, deliver_at, drained_at, payload
                 FROM inbox
                 WHERE seq IN (${sqlPlaceholders(chunk.length)})`,
              )
              .all(...chunk) as Array<{
              seq: number;
              ref_id: string | null;
              deliver_at: number;
              drained_at: number | null;
              payload: string;
            }>) {
              const seq = Number(u.seq);
              found.add(seq);
              const issueId = u.ref_id ?? idx.pendingSeqs.get(seq);
              const cancelled =
                (u.drained_at != null && Number(u.drained_at) < Number(u.deliver_at)) ||
                parseInboxPayloadFlags(u.payload).cancelled;
              if (cancelled) {
                idx.pendingSeqs.delete(seq);
                if (issueId) {
                  const cur = idx.byIssue.get(issueId);
                  if (cur && Number(cur.seq) === seq) idx.byIssue.delete(issueId);
                }
                continue;
              }
              if (u.drained_at != null && Number(u.drained_at) > 0) {
                idx.pendingSeqs.delete(seq);
                if (issueId) {
                  const cur = idx.byIssue.get(issueId);
                  if (cur && Number(cur.seq) === seq) cur.drained_at = Number(u.drained_at);
                }
              }
            }
            for (const seq of chunk) {
              if (found.has(seq)) continue;
              const issueId = idx.pendingSeqs.get(seq);
              idx.pendingSeqs.delete(seq);
              if (issueId) {
                const cur = idx.byIssue.get(issueId);
                if (cur && Number(cur.seq) === seq) idx.byIssue.delete(issueId);
              }
            }
          });
        }

        if (idx.scheduledSeqs.size > 0) {
          forEachChunk([...idx.scheduledSeqs], 200, (chunk) => {
            const dueUpdated = db
              .prepare(
                `SELECT seq, ref_id, target_actor_id, sender_id, kind, created_at, drained_at
                 FROM inbox
                 WHERE seq IN (${sqlPlaceholders(chunk.length)})
                   AND +ref_id IS NOT NULL
                   AND (deliver_at <= created_at OR deliver_at <= ?)
                   AND NOT (drained_at IS NOT NULL AND drained_at < deliver_at)
                   AND ${FEED_INBOX_CONTENT_WHERE}
                 ORDER BY seq ASC`,
              )
              .all(...chunk, nowMs) as unknown as IssueInboxRow[];
            for (const r of dueUpdated) {
              mergeIssueInboxRow(idx, r, true);
            }
          });
        }
      }
    }
  }

  if (!cacheCleared && expiredBySchedule && prevScheduledAt !== null && idx.lastSeq > 0) {
    const dueRows = [
      ...(idx.stmtDueScheduledUndrained.all(prevScheduledAt, nowMs, idx.lastSeq) as unknown as IssueInboxRow[]),
      ...(idx.stmtDueScheduledDrained.all(prevScheduledAt, nowMs, idx.lastSeq) as unknown as IssueInboxRow[]),
    ];
    if (dueRows.length > 1) dueRows.sort((a, b) => Number(a.seq) - Number(b.seq));
    for (const r of dueRows) {
      mergeIssueInboxRow(idx, r, true);
    }
  }

  refreshNextScheduled(idx, nowMs);
  idx.dv = dv;
  idx.sv = sv;
  idx.tc = tc;
  idx.lastNowMs = nowMs;
  return idx;
}

// A single snapshot answers both detail and page reads. Seek backwards in
// visible rows per requested issue, without counting history on data_version
// changes. Readers opened before migration retain the incremental fallback.
const latestReceiptStatements = new WeakMap<DatabaseSync, StatementSync>();

function latestReceiptRows(db: DatabaseSync, issueIds: readonly string[], now: number) {
  let stmt = latestReceiptStatements.get(db);
  if (!stmt && getTableIndexes(db, 'inbox').has('idx_inbox_ref_id_feed')) {
    stmt = prepareInboxQuery(db, `
      SELECT seq, ref_id, target_actor_id, sender_id, kind, created_at, drained_at
      FROM inbox WHERE seq IN (
        SELECT (
          SELECT seq FROM inbox INDEXED BY idx_inbox_ref_id_feed
          WHERE ref_id IS NOT NULL AND ref_id = requested.value
            AND ${FEED_INBOX_AT_WHERE}
          ORDER BY seq DESC LIMIT 1
        ) FROM json_each(?2) requested
      )`);
    latestReceiptStatements.set(db, stmt);
  }
  if (stmt) {
    const rows = stmt.all(now, JSON.stringify(issueIds)) as unknown as IssueInboxRow[];
    return new Map(rows.map(row => [row.ref_id, row]));
  }
  const idx = getOrSyncIssueInboxIndex(db, now);
  const byIssue = new Map<string, IssueInboxRow | null>();
  for (const issueId of issueIds) {
    let row = idx.byIssue.get(issueId);
    if (row === undefined) {
      row = (idx.stmtLatestForIssue.get(issueId, now) as unknown as IssueInboxRow | undefined) ?? null;
      setCachedIssueRow(idx, issueId, row);
    }
    byIssue.set(issueId, row);
  }
  return byIssue;
}

export function queryLatestIssueReceipts(
  db: DatabaseSync,
  issueIds: readonly string[],
  rootActorId?: string,
): { receipts: Map<string, WireReceipt>; hasLiveInbox: Set<string> } {
  const receipts = new Map<string, WireReceipt>();
  const hasLiveInbox = new Set<string>();
  if (issueIds.length === 0) return { receipts, hasLiveInbox };
  const byIssue = latestReceiptRows(db, issueIds, Date.now());
  const pending: Array<[string, IssueInboxRow]> = [];
  const actorIds = new Set<string>();
  for (const issueId of issueIds) {
    const row = byIssue.get(issueId);
    if (!row) continue;
    hasLiveInbox.add(issueId);
    if (!isUserInboxSender(row.kind, row.sender_id)) continue;
    pending.push([issueId, row]);
    actorIds.add(row.target_actor_id === 'root' && rootActorId ? rootActorId : row.target_actor_id);
  }
  if (pending.length === 0) return { receipts, hasLiveInbox };
  const actorMap = fetchActorReceiptMap(db, actorIds);
  const attempts = new Map<number, { processing_failed: number; claimed_at: number | null }>();
  if (hasTableColumn(db, 'turn_attempt_inbox', 'status')) {
    const rows = db.prepare(`SELECT seq, ${inboxReceiptSelect(db)} FROM inbox
      WHERE seq IN (SELECT value FROM json_each(?))`).all(JSON.stringify(pending.map(([, row]) => row.seq)));
    for (const row of rows) attempts.set(Number(row.seq), {
      processing_failed: Number(row.processing_failed), claimed_at: Number(row.claimed_at) || null,
    });
  }
  for (const [issueId, row] of pending) {
    const targetId = row.target_actor_id === 'root' && rootActorId ? rootActorId : row.target_actor_id;
    receipts.set(issueId, buildInboxReceipt({ ...row, ...attempts.get(row.seq) }, actorMap.get(targetId), rootActorId));
  }
  return { receipts, hasLiveInbox };
}
