import type { StatementSync } from 'node:sqlite';
import { getTableIndexes, hasTable, prepareInboxQuery } from '../db.ts';
import { extractImChannel } from '../owner-inbox.ts';
import { safeParseJsonOrEmpty } from '../record-helpers.ts';
import type { ReadOnlyStoreContext } from '../watermarks.ts';
import type { RoLatestInboundRoute, RoPendingUserInboxRow, RoUserInboxMetrics } from './types.ts';

function escapeLikeLiteral(raw: string): string {
  return raw.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export function buildLatestInboundByPrefixParams(
  channel: string,
  beforeSeq: number | null = null,
): [string, string, number | null, number | null] {
  const escaped = escapeLikeLiteral(channel.trim().toLowerCase());
  return [`im:${escaped}:%`, `im:%:${escaped}:%`, beforeSeq, beforeSeq];
}

/**
 * Single Source of Truth SQL for `AgentsReadOnlyQueries.getLatestInboundConversation`.
 * Seeks the `im:` ASCII prefix range (`'im:'` .. `'im;'`) via `idx_inbox_sender_created_seq_desc`
 * and matches both legacy 3-segment (`im:<channel>:%`) and connector-scoped 4-segment
 * (`im:<instance>:<channel>:%`) sender IDs safely with `ESCAPE '\'` (avoiding full-table `SCAN inbox`).
 */
export function buildLatestInboundByPrefixSql(hasSenderCreatedIndex = true): string {
  return `SELECT seq, sender_id, payload
FROM inbox${hasSenderCreatedIndex ? ' INDEXED BY idx_inbox_sender_created_seq_desc' : ''}
WHERE sender_id >= 'im:' AND sender_id < 'im;'
  AND (
    sender_id LIKE ? ESCAPE '\\'
    OR sender_id LIKE ? ESCAPE '\\'
  )
  AND (? IS NULL OR seq < ?)
ORDER BY seq DESC
LIMIT 16`;
}

export interface UserInboxStatements {
  stmtPendingUserInbox: StatementSync;
  stmtUserInboxMetrics: StatementSync;
  stmtLatestInboundByPrefix: StatementSync;
  stmtLatestInboundImGlobal: StatementSync;
  stmtLatestInboundImByRef: StatementSync;
}

export function createUserInboxStatements(ctx: ReadOnlyStoreContext): UserInboxStatements {
  const hasOwnerRequestsTable = hasTable(ctx.db, 'owner_requests');
  const deliveryReadyClause = ctx.hasInboxDeliveredAt
    ? '(ib.deliver_at <= ib.created_at OR ib.delivered_at IS NOT NULL)'
    : 'ib.deliver_at <= ib.created_at';
  const pendingOutbound = `ib.target_actor_id = 'user' AND ib.drained_at IS NULL AND ib.deliver_at <= ?
      AND ${deliveryReadyClause}`;
  const stmtPendingUserInbox = ctx.db.prepare(
    hasOwnerRequestsTable
      ? `SELECT ib.seq, ib.target_actor_id, ib.sender_id, ib.kind, ib.ref_id, ib.payload, ib.read_urgency, ib.deliver_at, ib.dedup_key, ib.created_at,
                r.resolved_at AS owner_request_resolved_at, r.resolved_reason AS owner_request_resolved_reason
         FROM inbox ib
         LEFT JOIN owner_requests r ON r.inbox_seq = ib.seq
         WHERE ${pendingOutbound} AND ib.seq > ?
         ORDER BY ib.seq ASC
         LIMIT ?`
      : `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, created_at,
                NULL AS owner_request_resolved_at, NULL AS owner_request_resolved_reason
         FROM inbox ib
         WHERE ${pendingOutbound} AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
  );
  const stmtUserInboxMetrics = ctx.db.prepare(
    `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest_created_at
     FROM inbox ib
     WHERE ${pendingOutbound}`,
  );
  const inboxIndexNames = getTableIndexes(ctx.db, 'inbox');
  const hasSenderCreatedIndex = inboxIndexNames.has('idx_inbox_sender_created_seq_desc');
  const stmtLatestInboundByPrefix = prepareInboxQuery(
    ctx.db,
    buildLatestInboundByPrefixSql(hasSenderCreatedIndex),
  );
  const stmtLatestInboundImGlobal = prepareInboxQuery(
    ctx.db,
    `SELECT seq, sender_id, payload
     FROM inbox${hasSenderCreatedIndex ? ' INDEXED BY idx_inbox_sender_created_seq_desc' : ''}
     WHERE sender_id >= 'im:' AND sender_id < 'im;' AND (? IS NULL OR seq <= ?)
     ORDER BY seq DESC
     LIMIT 16`,
  );
  const stmtLatestInboundImByRef = prepareInboxQuery(
    ctx.db,
    `SELECT seq, sender_id, payload
     FROM inbox
     WHERE ref_id = ? AND sender_id >= 'im:' AND sender_id < 'im;' AND (? IS NULL OR seq <= ?)
     ORDER BY seq DESC
     LIMIT 16`,
  );
  return {
    stmtPendingUserInbox,
    stmtUserInboxMetrics,
    stmtLatestInboundByPrefix,
    stmtLatestInboundImGlobal,
    stmtLatestInboundImByRef,
  };
}

export function listPendingUserInboxRows(
  stmtPendingUserInbox: StatementSync,
  nowMs = Date.now(),
  limit = 64,
  afterSeq = 0,
): RoPendingUserInboxRow[] {
  const safeLimit = Math.max(1, Math.min(limit, 500));
  const safeAfterSeq = Number.isFinite(afterSeq) && afterSeq > 0 ? Math.floor(afterSeq) : 0;
  const rows = stmtPendingUserInbox.all(nowMs, safeAfterSeq, safeLimit) as Array<{
    seq: number;
    target_actor_id: string;
    sender_id: string;
    kind: string;
    ref_id: string | null;
    payload: string;
    read_urgency: string;
    deliver_at: number;
    dedup_key: string | null;
    created_at: number;
    owner_request_resolved_at: number | null;
    owner_request_resolved_reason: string | null;
  }>;
  return rows.map((r) => {
    const parsed = safeParseJsonOrEmpty(r.payload);
    const payload =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    const resolvedAt =
      r.owner_request_resolved_at !== null && r.owner_request_resolved_at !== undefined
        ? Number(r.owner_request_resolved_at)
        : null;
    return {
      seq: Number(r.seq),
      targetActorId: r.target_actor_id,
      senderId: r.sender_id,
      kind: r.kind,
      refId: r.ref_id ?? null,
      payload,
      readUrgency: r.read_urgency,
      deliverAt: Number(r.deliver_at),
      dedupKey: r.dedup_key ?? null,
      createdAt: Number(r.created_at),
      ...(resolvedAt !== null ? { ownerRequestResolvedAt: resolvedAt } : {}),
      ...(r.owner_request_resolved_reason ? { ownerRequestResolvedReason: r.owner_request_resolved_reason } : {}),
    };
  });
}

export function readUserInboxMetrics(
  stmtUserInboxMetrics: StatementSync,
  nowMs = Date.now(),
): RoUserInboxMetrics {
  const row = stmtUserInboxMetrics.get(nowMs) as
    | { cnt: number; oldest_created_at: number | null }
    | undefined;
  const cnt = Number(row?.cnt ?? 0);
  const oldest = row?.oldest_created_at;
  const oldestPendingUserMsgAgeMs =
    cnt > 0 && oldest !== null && oldest !== undefined
      ? Math.max(0, nowMs - Number(oldest))
      : 0;
  return {
    pendingUserInboxCount: cnt,
    oldestPendingUserMsgAgeMs,
  };
}

export function findLatestInboundConversation(
  stmtLatestInboundByPrefix: StatementSync,
  channel: string,
): string | null {
  const cleanChannel = typeof channel === 'string' ? channel.trim().toLowerCase() : '';
  if (!cleanChannel) return null;
  let beforeSeq: number | null = null;
  for (let page = 0; page < 64; page += 1) {
    const rows = stmtLatestInboundByPrefix.all(
      ...buildLatestInboundByPrefixParams(cleanChannel, beforeSeq),
    ) as Array<{ seq: number; sender_id: string; payload: string }>;
    if (rows.length === 0) return null;
    for (const row of rows) {
      const parsed = safeParseJsonOrEmpty(row.payload);
      const payload =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      const payloadChannel =
        typeof payload.channel === 'string' && payload.channel.trim()
          ? payload.channel.trim().toLowerCase()
          : '';
      const rowChannel = payloadChannel || extractImChannel(row.sender_id) || '';
      if (rowChannel !== cleanChannel) continue;
      if (typeof payload.conversationId === 'string' && payload.conversationId.trim()) {
        return payload.conversationId.trim();
      }
      if (typeof payload.chatId === 'string' && payload.chatId.trim()) {
        return payload.chatId.trim();
      }
      if (typeof payload.chat_id === 'string' && payload.chat_id.trim()) {
        return payload.chat_id.trim();
      }
    }
    if (rows.length < 16) return null;
    const lastSeq = Number(rows[rows.length - 1]!.seq);
    if (!Number.isFinite(lastSeq) || (beforeSeq !== null && lastSeq >= beforeSeq)) return null;
    beforeSeq = lastSeq;
  }
  return null;
}

export function findLatestInboundRoute(
  stmtLatestInboundImByRef: StatementSync,
  stmtLatestInboundImGlobal: StatementSync,
  opts?: {
    refId?: string | null;
    maxSeq?: number | null;
    allowedChannels?: readonly string[] | ReadonlySet<string>;
  },
): RoLatestInboundRoute | null {
  const cleanRef = typeof opts?.refId === 'string' && opts.refId.trim() ? opts.refId.trim() : null;
  const maxSeq =
    typeof opts?.maxSeq === 'number' && Number.isFinite(opts.maxSeq) && opts.maxSeq > 0
      ? Math.floor(opts.maxSeq)
      : null;
  const allowed = opts?.allowedChannels
    ? opts.allowedChannels instanceof Set
      ? opts.allowedChannels
      : new Set(opts.allowedChannels)
    : null;

  const rows = (
    cleanRef
      ? stmtLatestInboundImByRef.all(cleanRef, maxSeq, maxSeq)
      : stmtLatestInboundImGlobal.all(maxSeq, maxSeq)
  ) as Array<{ seq: number; sender_id: string; payload: string }>;

  for (const row of rows) {
    const parsed = safeParseJsonOrEmpty(row.payload);
    const payload =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    let channel = typeof payload.channel === 'string' ? payload.channel.trim() : '';
    if (!channel) {
      channel = extractImChannel(row.sender_id) ?? '';
    }
    if (!channel) continue;
    if (allowed && !allowed.has(channel)) continue;
    const conversationId =
      (typeof payload.conversationId === 'string' && payload.conversationId.trim()) ||
      (typeof payload.chatId === 'string' && payload.chatId.trim()) ||
      (typeof payload.chat_id === 'string' && payload.chat_id.trim()) ||
      null;
    return { channel, conversationId, seq: Number(row.seq) };
  }
  return null;
}
