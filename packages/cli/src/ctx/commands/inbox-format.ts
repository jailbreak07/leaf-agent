import { estimateTokens as estimateSharedTokens, formatInboxAttachmentLines, inboxCondition, inboxConditionWarning } from '../../../../platform/src/index.ts';
import type { CtxEnv } from '../env.ts';
import {
  extractInboxPayloadBody,
  type PendingInboxRow,
  type PrunedInboxMessageRow,
} from '../../../../store/src/index.ts';
import { parseJsonSafe } from '../../cli-output.ts';
import { formatCompactTimestamp } from './context-log.ts';

export interface InboxFullRow extends PendingInboxRow {
  drained_at: number | null;
}

export interface ParsedSchedule {
  kind?: string;
  everyMs?: number;
  raw?: string;
}

function formatDuration(ms: number): string {
  if (ms > 0 && ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
  if (ms > 0 && ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms > 0 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms > 0 && ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

export function localAttachmentLines(ctx: CtxEnv, body: string, payload: Record<string, unknown> = {}) {
  return formatInboxAttachmentLines(payload, body, { dbPath: ctx.stateDbPath, env: ctx.rawEnv, screenImages: true });
}

export function parseInboxPayload(raw: string, ctx?: CtxEnv) {
  let schedule: ParsedSchedule | null = null;
  let cancelled = false;
  let cancelledReason: string | undefined;
  let unread = false;
  const parsed = parseJsonSafe(raw);
  let payload: Record<string, unknown> = {};
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    payload = parsed as Record<string, unknown>;
    const sched = payload._schedule;
    if (sched && typeof sched === 'object' && !Array.isArray(sched)) {
      schedule = sched as ParsedSchedule;
    }
    const schedCancelled =
      Boolean(sched && typeof sched === 'object' && !Array.isArray(sched)) &&
      ((sched as Record<string, unknown>).cancelled === true || (sched as Record<string, unknown>).cancelled === 1);
    cancelled = payload.cancelled === true || payload.cancelled === 1 || schedCancelled;
    if (typeof payload.cancelledReason === 'string' && payload.cancelledReason.trim()) {
      cancelledReason = payload.cancelledReason.trim();
    }
    unread = cancelled && cancelledReason === 'target_terminal';
  }
  const body = extractInboxPayloadBody(raw);
  const attachmentLines = ctx ? localAttachmentLines(ctx, body, payload) : [];
  return { body, schedule, unread, cancelled, cancelledReason, attachmentLines, condition: inboxCondition(payload) };
}

export function firstLine(text: string, warning = ''): string {
  const first = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  const line = [warning, first].filter(Boolean).join(' ');
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

export const estimateTokens = (text: string): number => Math.max(1, estimateSharedTokens(text));

function formatWhen(deliverAt: number, schedule: ParsedSchedule | null): string {
  if (schedule?.kind === 'conditional' && typeof schedule.raw === 'string' && schedule.raw.trim()) {
    return `${schedule.raw.trim()} (until ${formatCompactTimestamp(deliverAt)})`;
  }
  if (schedule?.kind === 'periodic' && typeof schedule.everyMs === 'number' && schedule.everyMs > 0) {
    return `${formatCompactTimestamp(deliverAt)} every ${formatDuration(schedule.everyMs)}`;
  }
  return formatCompactTimestamp(deliverAt);
}

export function parseInboxRefToken(token: string): { seq: number; actor: string | null } | null {
  const trimmed = token.trim();
  const threePart = /^inbox:(.+):(\d+)$/i.exec(trimmed);
  if (threePart) {
    const seq = Number.parseInt(threePart[2], 10);
    return Number.isSafeInteger(seq) && seq > 0 ? { seq, actor: threePart[1] } : null;
  }
  const m = /^(?:inbox:|timer:)?(\d+)$/i.exec(trimmed);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(n) && n > 0 ? { seq: n, actor: null } : null;
}

export function mapFullInboxItem(row: InboxFullRow, now: number, ctx: CtxEnv) {
  const seq = Number(row.seq);
  const { body, unread, cancelled, cancelledReason, attachmentLines, condition, schedule } = parseInboxPayload(row.payload, ctx);
  const createdAt = Number(row.created_at);
  const deliverAt = Number(row.deliver_at);
  const drainedAt = row.drained_at !== null && row.drained_at !== undefined ? Number(row.drained_at) : null;
  const pendingCondition = schedule?.kind === 'conditional' && !condition.timedOut && condition.conditionSatisfiedAt === undefined;
  const preDueCancelled = drainedAt !== null && deliverAt > createdAt && drainedAt < deliverAt;
  const isCancelled = cancelled || preDueCancelled;
  const status: 'unread' | 'cancelled' | 'drained' | 'scheduled' | 'queued' =
    unread
      ? 'unread'
      : isCancelled
        ? 'cancelled'
        : drainedAt !== null
          ? 'drained'
          : deliverAt > now || pendingCondition
            ? 'scheduled'
            : 'queued';
  return {
    id: `inbox:${seq}`,
    seq,
    status,
    ...(isCancelled ? { cancelled: true } : {}),
    ...(cancelledReason ? { cancelledReason } : {}),
    from: row.sender_id,
    to: row.target_actor_id,
    kind: row.kind,
    ...(row.ref_id ? { refId: row.ref_id } : {}),
    ...(row.dedup_key ? { key: row.dedup_key } : {}),
    at: formatCompactTimestamp(createdAt),
    createdAt,
    deliverAt,
    drainedAt,
    ...condition,
    preview: firstLine(body, inboxConditionWarning(condition)),
    ...(attachmentLines.length ? { attachmentLines } : {}),
    body,
  };
}

export function mapPrunedInboxItem(
  seq: number,
  body: string,
  ctx: CtxEnv,
  row?: Pick<PrunedInboxMessageRow, 'actor_id' | 'kind' | 'created_at' | 'meta'> | null,
  fallbackActor?: string | null,
): ReturnType<typeof mapFullInboxItem> {
  const parsedMeta = row ? parseJsonSafe(row.meta) : undefined;
  const meta: Record<string, unknown> =
    parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)
      ? (parsedMeta as Record<string, unknown>)
      : {};
  const payloadMeta =
    meta.inboxPayloadMeta && typeof meta.inboxPayloadMeta === 'object' && !Array.isArray(meta.inboxPayloadMeta)
      ? (meta.inboxPayloadMeta as Record<string, unknown>)
      : {};
  const mergedPayload: Record<string, unknown> = {
    ...payloadMeta,
    ...(Array.isArray(meta.attachments) ? { attachments: meta.attachments } : {}),
  };
  const attachmentLines = localAttachmentLines(ctx, body, mergedPayload);
  const condition = inboxCondition(mergedPayload);
  const createdAt =
    typeof meta.inboxCreatedAt === 'number' && Number.isFinite(meta.inboxCreatedAt)
      ? meta.inboxCreatedAt
      : Number(row?.created_at ?? 0);
  const deliverAt =
    typeof meta.inboxDeliverAt === 'number' && Number.isFinite(meta.inboxDeliverAt)
      ? meta.inboxDeliverAt
      : createdAt;
  const rawDrainedAt = Number(row?.created_at ?? createdAt);
  const drainedAt = rawDrainedAt > 0 ? rawDrainedAt : null;
  const from =
    typeof meta.senderId === 'string' && meta.senderId.trim() ? meta.senderId.trim() : 'unknown';
  const to = row?.actor_id || fallbackActor || 'unknown';
  const kind =
    typeof meta.inboxKind === 'string' && meta.inboxKind.trim()
      ? meta.inboxKind.trim()
      : (row?.kind || 'message');
  const refId =
    typeof meta.refId === 'string' && meta.refId.trim() ? meta.refId.trim() : undefined;
  const key =
    typeof meta.inboxDedupKey === 'string' && meta.inboxDedupKey.trim()
      ? meta.inboxDedupKey.trim()
      : undefined;
  return {
    id: `inbox:${seq}`,
    seq,
    status: 'drained',
    from,
    to,
    kind,
    ...(refId ? { refId } : {}),
    ...(key ? { key } : {}),
    at: createdAt > 0 ? formatCompactTimestamp(createdAt) : '',
    createdAt,
    deliverAt,
    drainedAt,
    ...condition,
    preview: firstLine(body, inboxConditionWarning(condition)),
    ...(attachmentLines.length ? { attachmentLines } : {}),
    body,
  };
}

export function toTimedEntry(row: PendingInboxRow, ctx?: CtxEnv) {
  const seq = Number(row.seq);
  const deliverAt = Number(row.deliver_at);
  const { body, schedule, attachmentLines } = parseInboxPayload(row.payload, ctx);
  const every =
    schedule?.kind === 'periodic' && typeof schedule.everyMs === 'number' && schedule.everyMs > 0
      ? schedule.everyMs
      : undefined;
  return {
    id: String(seq),
    seq,
    from: row.sender_id,
    to: [row.target_actor_id],
    when: formatWhen(deliverAt, schedule),
    deliverAt,
    ...(every !== undefined ? { every } : {}),
    ...(row.dedup_key ? { key: row.dedup_key } : {}),
    ...(row.ref_id ? { refId: row.ref_id } : {}),
    first: firstLine(body),
    ...(attachmentLines.length ? { attachmentLines } : {}),
  };
}

export function formatTimedLine(entry: {
  id: string;
  from: string;
  to: string[];
  when: string;
  key?: string;
  first: string;
  attachmentLines?: string[];
}): string {
  return [
    entry.id,
    `${entry.from} -> ${entry.to.join(', ')}`,
    `when ${entry.when}`,
    ...(entry.key ? [`key=${entry.key}`] : []),
    ...(entry.first ? [entry.first] : []),
    ...(entry.attachmentLines ?? []),
  ].join(' · ');
}
