import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { getTableIndexes } from '../db.ts';
import { isUserInboxSender } from './receipt-helpers.ts';
import {
  OWNER_AUTHORED_SENDER_RANGES,
  buildDueScheduledIssueInboxDrainedSql,
  buildDueScheduledIssueInboxUndrainedSql,
  buildLatestIssueInboxDeltaSql,
  buildLatestIssueInboxForIssueSql,
  buildNextScheduledIssueInboxDrainedSql,
  buildNextScheduledIssueInboxUndrainedSql,
  type IssueInboxRow,
  type ScheduledSeqRow,
} from './sql.ts';

const MAX_CACHED_ISSUE_RECEIPT_ENTRIES = 20_000;

export interface IssueInboxIndex {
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

export interface TrackingCountsAt {
  userPrevCnt: number | null;
  userTotalCnt: number | null;
  ownerPrevCnt: number | null;
  ownerTotalCnt: number | null;
  fallbackPrevCnt: number | null;
  fallbackTotalCnt: number | null;
}

export const issueInboxIndexByDb = new WeakMap<DatabaseSync, IssueInboxIndex>();

export function createIssueInboxIndex(db: DatabaseSync): IssueInboxIndex {
  const indexNames = getTableIndexes(db, 'inbox');
  const lockScheduledIndex = indexNames.has('idx_inbox_scheduled');
  const lockDrainedIndex = indexNames.has('idx_inbox_drained_at');
  const hasUserTargetIndex =
    indexNames.has('idx_inbox_target_seq_user') ||
    indexNames.has('idx_inbox_console_unseen') ||
    indexNames.has('idx_inbox_pending');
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

export function readTrackingCountsAt(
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

export function resetIssueInboxIndex(idx: IssueInboxIndex, nowMs: number): void {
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

export function setCachedIssueRow(idx: IssueInboxIndex, issueId: string, row: IssueInboxRow | null): void {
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

export function mergeIssueInboxRow(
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

export function refreshNextScheduled(idx: IssueInboxIndex, nowMs: number): void {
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
