import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { getTableIndexes, hasTableColumn, parseJsonObject, readDbVersionSnapshot } from '../db.ts';
import { OWNER_AUTHORED_SENDER_RANGES, parseInboxPayloadFlags } from '../owner-inbox.ts';
import {
  OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS,
  OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL,
} from './predicates.ts';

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

export interface OwnerRailInboxIndex {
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
      `SELECT (SELECT COALESCE(MIN(seq), 0) FROM inbox) AS min_seq, (SELECT COALESCE(MAX(seq), 0) FROM inbox) AS max_seq`,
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

export function pruneSettledDelayedEntries(idx: OwnerRailInboxIndex, evalNowMs: number): void {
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

export function getOrSyncOwnerRailInboxIndex(db: DatabaseSync, evalNowMs: number): OwnerRailInboxIndex {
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
