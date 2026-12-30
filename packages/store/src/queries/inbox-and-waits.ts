import type { DatabaseSync } from 'node:sqlite';
import { VISIBLE_TIMER_SQL } from '../autopilot.ts';
import { hasTableColumn, safeParseJson } from '../db.ts';
import { isClosedIssueStatus } from '../issue-status.ts';
import { inboxDueSql, ownerInboxSqlPredicate, soonFlushedSql } from '../owner-inbox.ts';

// Shared by inbox.post and the Runner's final boundary delivery check.
export const SELECT_INBOX_BY_DEDUP_KEY = `
  SELECT seq, target_actor_id FROM inbox WHERE target_actor_id = ? AND dedup_key = ? AND sender_id = ? ORDER BY seq DESC LIMIT 1
`;

const INBOX_COLS = 'seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, created_at';

// never replace a different sender's unread inbox rows or
// timers. An open Owner request must also belong to the same issue.
export function findSupersededInboxSeqs(
  db: DatabaseSync, target: string, key: string, sender: string, refId?: string | null,
): number[] {
  return db.prepare(
    `SELECT ib.seq
    FROM inbox ib
    LEFT JOIN owner_requests r ON r.inbox_seq = ib.seq AND r.resolved_at IS NULL
    WHERE ib.target_actor_id = ?
      AND ib.dedup_key = ?
      AND ib.drained_at IS NULL
      AND ib.sender_id = ?
      AND (
        r.inbox_seq IS NULL
        OR (r.sender_id = ? AND COALESCE(ib.ref_id, '') = COALESCE(?, ''))
      )`,
  ).all(target, key, sender, sender, refId ?? '').map(row => Number(row.seq));
}

/**
 * Extracts the primary human-readable text body from a raw JSON or plain-text `inbox.payload`.
 * Priority: `body` -> `text` -> `goal` -> `message` -> raw payload string.
 */
export function extractInboxPayloadBody(rawPayload: string): string {
  const parsed = safeParseJson(rawPayload);
  if (typeof parsed === 'string') return parsed;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const p = parsed as Record<string, unknown>;
    for (const field of ['body', 'text', 'goal', 'message']) {
      if (typeof p[field] === 'string') return p[field] as string;
    }
  }
  return rawPayload;
}

// Only the Kernel can mature an adaptive batch. A wall-clock jump must
// not let the legacy age cutoff race its monotonic deadline.
export function soonBatchPendingSql(alias = 'inbox'): string {
  return `(json_valid(${alias}.payload) AND json_type(${alias}.payload, '$._soonBatch') IS 'text')`;
}

export function soonInboxReadySql(alias = 'inbox'): string {
  return `(${alias}.read_urgency != 'soon' OR ${soonFlushedSql(alias)} OR
    (MAX(${alias}.created_at, ${alias}.deliver_at) <= ? AND NOT ${soonBatchPendingSql(alias)}))`;
}

export interface WaitTargetState {
  satisfied: boolean;
  kind: 'issue' | 'agent' | 'owner';
  targetId: string;
  status?: string | null;
  inboxSeq?: number | null;
}

export function queryWaitTargetState(
  db: DatabaseSync,
  kind: 'issue' | 'agent' | 'owner',
  targetId: string,
  now = Date.now(),
): WaitTargetState {
  if (kind === 'issue') {
    const row = db
      .prepare(`SELECT id, status, meta FROM issues WHERE id = ?`)
      .get(targetId) as { id: string; status: string; meta: string } | undefined;
    return {
      satisfied: Boolean(row && isClosedIssueStatus(row.status)),
      kind,
      targetId: row?.id ?? targetId,
      status: row?.status ?? null,
    };
  }
  if (kind === 'agent') {
    const row = db
      .prepare(`SELECT id, status FROM actors WHERE id = ?`)
      .get(targetId) as { id: string; status: string } | undefined;
    return {
      satisfied: Boolean(
        row && (row.status === 'exited' || row.status === 'closed' || row.status === 'killed'),
      ),
      kind,
      targetId: row?.id ?? targetId,
      status: row?.status ?? null,
    };
  }
  const row = db
    .prepare(
      `SELECT seq, sender_id, payload FROM inbox
       WHERE target_actor_id = ?
         AND drained_at IS NULL
         AND deliver_at <= ?
         AND ${ownerInboxSqlPredicate()}
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(targetId, now) as { seq: number; sender_id: string; payload: string } | undefined;
  return {
    satisfied: Boolean(row),
    kind,
    targetId,
    inboxSeq: row ? Number(row.seq) : null,
  };
}

export interface PendingInboxRow {
  seq: number;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  ref_id: string | null;
  payload: string;
  deliver_at: number;
  dedup_key: string | null;
  created_at: number;
}

// An acquired input stays undrained for retry until boundary settlement.
// Only filter the pending list: the runner still needs to load claimed inputs.
export function pendingInboxSql(hasDeliveredAt = true, hasTurnAttemptClaims = true): string {
  const readyClause = inboxDueSql('inbox', hasDeliveredAt);
  if (!hasTurnAttemptClaims) {
    return `drained_at IS NULL AND ${readyClause}`;
  }
  return `drained_at IS NULL AND ${readyClause} AND NOT EXISTS (
    SELECT 1 FROM turn_attempt_inbox claim
    JOIN turn_attempts attempt USING (actor_id, attempt_id)
    WHERE claim.actor_id = inbox.target_actor_id AND claim.inbox_seq = inbox.seq
      AND claim.status = 'running' AND attempt.status = 'running'
  )`;
}

export function queryPendingInboxRows(
  db: DatabaseSync,
  actorId: string,
  nowMs: number,
): PendingInboxRow[] {
  const hasDeliveredAt = hasTableColumn(db, 'inbox', 'delivered_at');
  const hasTurnAttemptClaims =
    hasTableColumn(db, 'turn_attempt_inbox', 'actor_id') &&
    hasTableColumn(db, 'turn_attempts', 'attempt_id');
  return db
    .prepare(
      `SELECT ${INBOX_COLS} FROM inbox WHERE target_actor_id = ? AND ${pendingInboxSql(hasDeliveredAt, hasTurnAttemptClaims)} ORDER BY deliver_at ASC, seq ASC`,
    )
    .all(actorId, nowMs) as unknown as PendingInboxRow[];
}

export function queryPendingTimedInboxRows(
  db: DatabaseSync,
  actorId: string,
  nowMs: number,
  all = false,
): PendingInboxRow[] {
  return all
    ? (db
        .prepare(
          `SELECT ${INBOX_COLS} FROM inbox WHERE drained_at IS NULL AND deliver_at > ? AND ${VISIBLE_TIMER_SQL} ORDER BY deliver_at ASC, seq ASC`,
        )
        .all(nowMs) as unknown as PendingInboxRow[])
    : (db
        .prepare(
          `SELECT ${INBOX_COLS} FROM inbox WHERE drained_at IS NULL AND deliver_at > ? AND ${VISIBLE_TIMER_SQL} AND (sender_id = ? OR target_actor_id = ?) ORDER BY deliver_at ASC, seq ASC`,
        )
        .all(nowMs, actorId, actorId) as unknown as PendingInboxRow[]);
}
