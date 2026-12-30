import type { DatabaseSync } from 'node:sqlite';
import { hasTableColumn, sqlPlaceholders } from '../db.ts';
import { isOwnerInboxMessage } from '../owner-inbox.ts';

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
