// Atomic, idempotent IssueClosed timeline event & owner_requests closure.
// Kept separate from issues.ts to keep files cohesive and below the 800-LOC watermark.

import type { DatabaseSync } from 'node:sqlite';
import { isTrustedOwnerSenderId, SQL_TRIM_CHARS } from '../../../../store/src/index.ts';
import { tryParseJsonObj } from '../../scheduler/time-parser.ts';
import { syncInboxDeliverablesDetailedInTx } from '../../store/deliverables-backfill.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import {
  deleteInboxFtsInTx,
  indexInboxInTx,
  indexIssueByIdInTx,
  type PreExtractedDeliverableBody,
} from '../../store/search-index-writer.ts';
import type { KernelHandlerContext } from './handler-context.ts';

export type ClosedIssueStatus = 'done' | 'cancelled';

export interface IssueCloseEventRecord {
  id: number;
  issueId: string;
  status: ClosedIssueStatus;
  summary: string;
  closedBy: string;
  inboxSeq: number | null;
  idempotencyKey: string | null;
  createdAt: number;
}

export interface AtomicIssueCloseResult {
  closeEventId: number;
  closeInboxSeq: number | null;
  resolvedRequestCount: number;
  deduplicated: boolean;
  newOrUpdatedDeliverableCount?: number;
}

function makeConflict(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'CONFLICT';
  return err;
}

function rowToRecord(row: {
  id: number;
  issue_id: string;
  status: string;
  summary: string;
  closed_by: string;
  inbox_seq: number | null;
  idempotency_key: string | null;
  created_at: number;
}): IssueCloseEventRecord {
  return {
    id: Number(row.id),
    issueId: row.issue_id,
    status: row.status === 'cancelled' ? 'cancelled' : 'done',
    summary: row.summary ?? '',
    closedBy: row.closed_by,
    inboxSeq: row.inbox_seq !== null && row.inbox_seq !== undefined ? Number(row.inbox_seq) : null,
    idempotencyKey: row.idempotency_key ?? null,
    createdAt: Number(row.created_at),
  };
}

/**
 * Checks whether an `idempotencyKey` was already recorded in `issue_close_events`.
 * - Matching `(issueId, status)` -> returns existing record for idempotent replay.
 * - Mismatched `issueId` or `status` -> throws CONFLICT.
 */
export function lookupIdempotentCloseEvent(
  db: DatabaseSync,
  issueId: string,
  status: ClosedIssueStatus,
  idempotencyKey: string | null | undefined,
): IssueCloseEventRecord | null {
  const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (!key) return null;
  const row = db
    .prepare(
      `SELECT id, issue_id, status, summary, closed_by, inbox_seq, idempotency_key, created_at
       FROM issue_close_events
       WHERE idempotency_key = ?
       LIMIT 1`,
    )
    .get(key) as
    | {
        id: number;
        issue_id: string;
        status: string;
        summary: string;
        closed_by: string;
        inbox_seq: number | null;
        idempotency_key: string | null;
        created_at: number;
      }
    | undefined;
  if (!row) return null;
  if (row.issue_id !== issueId || row.status !== status) {
    throw makeConflict(
      `Idempotency key "${key}" already used for close event on ${row.issue_id} (${row.status}), cannot reuse for ${issueId} (${status})`,
    );
  }
  return rowToRecord(row);
}

export function getLatestIssueCloseEvent(
  db: DatabaseSync,
  issueId: string,
): IssueCloseEventRecord | null {
  const row = db
    .prepare(
      `SELECT id, issue_id, status, summary, closed_by, inbox_seq, idempotency_key, created_at
       FROM issue_close_events
       WHERE issue_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
    )
    .get(issueId) as
    | {
        id: number;
        issue_id: string;
        status: string;
        summary: string;
        closed_by: string;
        inbox_seq: number | null;
        idempotency_key: string | null;
        created_at: number;
      }
    | undefined;
  return row ? rowToRecord(row) : null;
}

export function cancelScheduledInboxForClosedIssueInTx(
  ctx: KernelHandlerContext,
  issueId: string,
  now: number,
  status: ClosedIssueStatus = 'cancelled',
  tx?: GroupCommitTx,
): number[] {
  const raw = ctx.db.raw;
  const rows = raw
    .prepare(
      `SELECT seq, payload, deliver_at, delivered_at, created_at, console_seen_at, target_actor_id,
              (SELECT kind FROM actors WHERE id = target_actor_id) AS target_actor_kind,
              lower(trim(kind,${SQL_TRIM_CHARS})) = 'delegate' AS is_delegate
       FROM inbox
       WHERE drained_at IS NULL
         AND (ref_id = ? OR (
           is_delegate AND json_valid(trim(payload,${SQL_TRIM_CHARS}))
           AND EXISTS (SELECT 1 FROM json_each(trim(payload,${SQL_TRIM_CHARS}),'$.issueIds') j
                       WHERE upper(trim(j.value,${SQL_TRIM_CHARS})) = ?)
         ))
         AND (
           (delivered_at IS NULL AND (deliver_at > ? OR (is_delegate AND deliver_at > created_at)))
           OR (
             json_valid(payload) = 1
             AND json_extract(payload, '$._schedule.kind') IN ('periodic', 'conditional')
             AND COALESCE(json_extract(payload, '$._schedule.rearmed'), 0) != 1
             AND COALESCE(json_extract(payload, '$._schedule.cancelled'), 0) != 1
             AND COALESCE(json_extract(payload, '$.cancelled'), 0) != 1
           )
         )`,
    )
    .all(issueId, issueId, now) as Array<{
    seq: number;
    payload: string;
    deliver_at: number;
    created_at: number;
    console_seen_at: number | null;
    is_delegate: number;
    delivered_at: number | null;
    target_actor_id: string;
    target_actor_kind: string | null;
  }>;

  if (rows.length === 0) return [];

  const stmtCancelUndelivered = raw.prepare(
    `UPDATE inbox
     SET drained_at = ?,
         console_seen_at = COALESCE(console_seen_at, ?),
         payload = ?
     WHERE seq = ? AND drained_at IS NULL AND delivered_at IS NULL`,
  );
  const stmtStopRearmOnly = raw.prepare(`UPDATE inbox SET payload = ? WHERE seq = ?`);

  const cancelledSeqs: number[] = [];
  for (const row of rows) {
    const seq = Number(row.seq);
    const deliverAt = Number(row.deliver_at);
    const parsed = tryParseJsonObj(row.payload);
    const sched = parsed?._schedule as Record<string, unknown> | undefined;
    if (
      status === 'done' && sched?.kind === 'periodic' &&
      (String(row.target_actor_id).trim() === 'root' || row.target_actor_kind === 'root' || row.target_actor_kind === 'project')
    ) continue;
    if (parsed?.cancelled === true || sched?.cancelled === true) continue;
    const alreadyDelivered = ctx.timers.isInboxRowAlreadyDelivered(row, deliverAt, parsed);
    if (!alreadyDelivered && (deliverAt > now || row.is_delegate || sched?.kind === 'conditional')) {
      const nextPayload = JSON.stringify({
        ...(parsed ?? {}),
        cancelled: true,
        cancelledReason: 'issue_closed',
        ...(sched ? { _schedule: { ...sched, cancelled: true } } : {}),
      });
      const upd = stmtCancelUndelivered.run(now, now, nextPayload, seq);
      if (Number(upd.changes ?? 0) > 0) {
        deleteInboxFtsInTx(raw, seq);
        cancelledSeqs.push(seq);
      }
    } else if (sched?.kind === 'periodic' && sched.rearmed !== true) {
      // Current periodic occurrence already matured/delivered; stop future rearm without hiding delivered history.
      const nextPayload = JSON.stringify({
        ...(parsed ?? {}),
        _schedule: { ...sched, rearmed: true, stoppedReason: 'issue_closed' },
      });
      stmtStopRearmOnly.run(nextPayload, seq);
      cancelledSeqs.push(seq);
    }
  }

  if (cancelledSeqs.length > 0) {
    const cancelTimers = () => {
      for (const seq of cancelledSeqs) {
        ctx.timers.cancelInboxSeq(seq);
      }
    };
    if (tx) {
      tx.onCommit(cancelTimers);
    } else {
      cancelTimers();
    }
  }
  return cancelledSeqs;
}

/**
 * Atomically records an `IssueClosed` event inside the caller's active SQLite transaction:
 * 1. Resolves all open `owner_requests` on `issueId` with `reason = 'issue_closed'`.
 * 2. Inserts ONE `issue_close_events` row (preserving full close/reopen/re-close history).
 * 3. For Owner-exposed issues (`isExposed === true`) ONLY, inserts ONE unified timeline `inbox` row
 *    (`kind = 'issue.closed'`, `target_actor_id = 'user'`, `drained_at = now`):
 *    - Owner-authored closes (`isTrustedOwnerSenderId(effectiveClosedBy)`) set `console_seen_at = now`
 *      so Owner's own close never becomes unread (P2-1).
 *    - AI-authored closes set `console_seen_at = NULL` so exposed closures surface in Owner Pending.
 *    - Internal unexposed issues (`isExposed === false`) do NOT insert any inbox row (`issue_close_events`
 *      itself is the authoritative record; zero zombie `'internal'` inbox rows, P1-1).
 */
export function recordAtomicIssueCloseInTx(
  ctx: KernelHandlerContext,
  params: {
    issueId: string;
    status: ClosedIssueStatus;
    summary: string;
    closedBy: string;
    callerActorId?: string | null;
    isExposed: boolean;
    idempotencyKey?: string | null;
    rootId?: string;
    preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>;
    preHashedFiles?: ReadonlyMap<string, string | null>;
    preCheckedLocalPaths?: ReadonlyMap<string, boolean>;
  },
  now: number,
): AtomicIssueCloseResult {
  const raw = ctx.db.raw;
  const trimmedCaller = typeof params.callerActorId === 'string' ? params.callerActorId.trim() : '';
  const effectiveClosedBy = trimmedCaller || params.closedBy;
  const trimmedKey =
    typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim()
      ? params.idempotencyKey.trim()
      : null;

  // 1. Atomically close all open owner_requests on this issue (reason = 'issue_closed').
  const reqRes = raw
    .prepare(
      `UPDATE owner_requests
       SET resolved_at = ?,
           resolved_reason = 'issue_closed',
           resolved_by = ?
       WHERE issue_id = ?
         AND resolved_at IS NULL`,
    )
    .run(now, effectiveClosedBy, params.issueId);
  const resolvedRequestCount = Number(reqRes.changes ?? 0);

  // 2. Insert the canonical issue_close_events row first (enforces UNIQUE(idempotency_key)).
  const closeIns = raw
    .prepare(
      `INSERT INTO issue_close_events
         (issue_id, status, summary, closed_by, inbox_seq, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(
      params.issueId,
      params.status,
      params.summary,
      effectiveClosedBy,
      trimmedKey,
      now,
    );
  const closeEventId = Number(closeIns.lastInsertRowid);

  // 2b. Re-index the closed issue into `issues_fts_v2` and `search_edges` so non-empty
  //     close summaries (commit SHAs, changed file paths, conclusions) are immediately
  //     searchable and linked in the entity graph even when `isExposed === false`.
  if (params.summary.trim().length > 0) {
    indexIssueByIdInTx(raw, params.issueId);
  }

  // 3. Only Owner-exposed issues emit a unified timeline inbox row (`target_actor_id = 'user'`).
  //    Unexposed/internal issues never insert pseudo-actor `'internal'` zombie inbox rows.
  let closeInboxSeq: number | null = null;
  let newOrUpdatedDeliverableCount = 0;
  if (params.isExposed) {
    const isOwnerClose = isTrustedOwnerSenderId(effectiveClosedBy);
    const consoleSeenAt = isOwnerClose ? now : null;
    const payloadObj = {
      issueId: params.issueId,
      status: params.status,
      summary: params.summary,
      closedBy: effectiveClosedBy,
      closeEventId,
      ...(params.summary ? { text: params.summary } : {}),
    };
    const payloadStr = JSON.stringify(payloadObj);

    const inboxIns = raw
      .prepare(
        `INSERT INTO inbox
           (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, console_seen_at, delivered_at, created_at)
         VALUES ('user', ?, 'issue.closed', ?, ?, 'normal', ?, NULL, ?, ?, ?, ?)`,
      )
      .run(
        effectiveClosedBy,
        params.issueId,
        payloadStr,
        now,
        now,
        consoleSeenAt,
        now,
        now,
      );
    closeInboxSeq = Number(inboxIns.lastInsertRowid);

    raw
      .prepare(`UPDATE issue_close_events SET inbox_seq = ? WHERE id = ?`)
      .run(closeInboxSeq, closeEventId);

    indexInboxInTx(raw, {
      seq: closeInboxSeq,
      senderId: effectiveClosedBy,
      targetActorId: 'user',
      refId: params.issueId,
      kind: 'issue.closed',
      payload: payloadStr,
      isNew: true,
    });

    if (params.summary && params.summary.includes('[[')) {
      const delivRes = syncInboxDeliverablesDetailedInTx(
        raw,
        {
          seq: closeInboxSeq,
          senderId: effectiveClosedBy,
          targetActorId: 'user',
          kind: 'issue.closed',
          refId: params.issueId,
          text: params.summary,
          createdAt: now,
          rootId: params.rootId,
        },
        params.preExtractedBodies,
        params.preCheckedLocalPaths ? { preCheckedLocalPaths: params.preCheckedLocalPaths } : undefined,
        params.preHashedFiles,
      );
      newOrUpdatedDeliverableCount = delivRes.newOrUpdatedCount;
    }

    ctx.db.appendSyncAction(
      'inbox',
      String(closeInboxSeq),
      'upsert',
      {
        seq: closeInboxSeq,
        targetActorId: 'user',
        senderId: effectiveClosedBy,
        kind: 'issue.closed',
        refId: params.issueId,
        closeEventId,
        status: params.status,
        summary: params.summary,
        resolvedRequestCount,
      },
      now,
    );
  }

  return {
    closeEventId,
    closeInboxSeq,
    resolvedRequestCount,
    deduplicated: false,
    newOrUpdatedDeliverableCount,
  };
}
