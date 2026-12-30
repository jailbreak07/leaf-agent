import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  forEachChunk,
  getTableIndexes,
  hasTableColumn,
  prepareInboxQuery,
  readDbVersionSnapshot,
  sqlPlaceholders,
} from '../db.ts';
import { parseInboxPayloadFlags } from '../owner-inbox.ts';
import { FEED_INBOX_AT_WHERE, FEED_INBOX_CONTENT_WHERE } from '../watermarks.ts';
import {
  createIssueInboxIndex,
  issueInboxIndexByDb,
  mergeIssueInboxRow,
  readTrackingCountsAt,
  refreshNextScheduled,
  resetIssueInboxIndex,
  setCachedIssueRow,
  type IssueInboxIndex,
} from './index-state.ts';
import {
  buildInboxReceipt,
  fetchActorReceiptMap,
  inboxReceiptSelect,
  isUserInboxSender,
  type WireReceipt,
} from './receipt-helpers.ts';
import type { IssueInboxRow } from './sql.ts';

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
