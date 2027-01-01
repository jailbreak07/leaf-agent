import { redactSecrets } from '../../platform/src/index.ts';
import { extractImChannel, isOwnerInboxMessage } from './owner-inbox.ts';
import { normalizeOwnerSignal, type OwnerSignal } from './issue-status.ts';
import { resolveMetaSteps } from './cas-ro.ts';
import { buildInboxReceipt, type ActorReceiptInfo } from './receipts-ro.ts';
import {
  classifySystemFeedItem,
  extractFeedText,
  extractReportCost,
  inferAuthorFromMeta,
  isHarnessNoiseInput,
  isSystemAlertEvent,
  isSystemAlertKind,
  safeParseJsonOrEmpty,
  type ReportCostBreakdown,
} from './record-helpers.ts';
import { INBOX_SEQ_BASE } from './watermarks.ts';

export interface RawHistFeedRow {
  rowid: number;
  id: string;
  actor_id: string;
  kind: string;
  summary: string;
  cost_cents?: number;
  created_at: number;
  meta: string;
  inbox_drained_at?: number | null;
}

function positiveSafeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export interface RawInboxFeedRow {
  seq: number;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  ref_id: string | null;
  feed_text: string | null;
  feed_about: string | null;
  feed_reply_to: string | null;
  feed_turn_id?: string | null;
  feed_signal?: string | null;
  feed_detail?: string | null;
  feed_event?: string | null;
  feed_status?: string | null;
  feed_cmid?: string | null;
  feed_channel?: string | null;
  drained_at?: number | null;
  created_at: number;
}

export interface RawInboxReplyRow {
  seq: number;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  ref_id: string | null;
  payload: string;
  read_urgency: string;
  drained_at: number | null;
  created_at: number;
  receipt?: Record<string, unknown>;
}

interface TurnTrace {
  turnId?: string;
  steps?: unknown[];
  stepSummary?: import('./report-steps.ts').ReportStepSummary;
  /** Set when externalized diagnostic steps were reclaimed by the CAS quota. */
  detailsReclaimed?: boolean;
  durationMs?: number;
}

export interface RoFeedItem<TFile = unknown> extends TurnTrace {
  kind: 'user' | 'report' | 'event';
  at: number;
  text: string;
  ref: string;
  from: string;
  to?: string;
  about?: string;
  replyTo?: string;
  author?: { kind: string; human: boolean };
  cost?: ReportCostBreakdown;
  files?: TFile[];
  uploads?: unknown[];
  images?: unknown[];
  receipt?: Record<string, unknown>;
  seenAt?: number | null;
  signal?: OwnerSignal;
  event?: string;
  detail?: string;
  alertKind?: string;
  inboxKind?: string;
  status?: string;
  clientMutationId?: string;
  seq: number;
}

export interface RoReplyItem extends TurnTrace {
  id: string;
  seq: number;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  ref_id: string | null;
  payload: unknown;
  read_urgency: string;
  drained_at: number | null;
  created_at: number;
  signal?: OwnerSignal;
  receipt?: Record<string, unknown>;
  [key: string]: unknown;
}

export function mapHistoricalFeedRow<TFile = unknown>(
  row: RawHistFeedRow,
  rootActorId: string,
  extractFiles?: (text: string) => TFile[],
  tracesDir?: string | null,
): RoFeedItem<TFile> | null {
  const meta = safeParseJsonOrEmpty(row.meta) as Record<string, unknown>;
  const rawText =
    typeof meta.content === 'string' && meta.content.length > 0 ? meta.content : row.summary;
  const text = rawText.trim();
  if (!text) return null;

  const seq = Number(row.rowid);
  const at = Number(row.created_at);
  const about =
    typeof meta.about === 'string' && meta.about.trim() ? meta.about.trim() : undefined;
  const replyTo =
    typeof meta.replyTo === 'string' && meta.replyTo.trim()
      ? meta.replyTo.trim()
      : typeof meta.reply_to === 'string' && meta.reply_to.trim()
        ? meta.reply_to.trim()
        : undefined;

  const uploads = Array.isArray(meta.uploads) && meta.uploads.length > 0 ? meta.uploads : undefined;
  const images = Array.isArray(meta.images) && meta.images.length > 0 ? meta.images : undefined;

  if (row.kind === 'input' || row.kind === 'say' || row.kind === 'user') {
    if (row.kind === 'input' && isHarnessNoiseInput(text)) return null;
    const rawTo =
      typeof meta.to === 'string' && meta.to.trim()
        ? meta.to.trim()
        : row.actor_id === 'user' || row.actor_id === 'root'
          ? rootActorId
          : row.actor_id;
    const to = rawTo === 'root' ? rootActorId : rawTo;
    const sysKind = row.kind === 'input' ? classifySystemFeedItem(text, meta) : null;
    if (sysKind) {
      return {
        kind: 'event',
        at,
        text,
        ref: row.id,
        from: sysKind,
        to,
        author: { kind: sysKind, human: false },
        ...(about ? { about } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(uploads ? { uploads } : {}),
        ...(images ? { images } : {}),
        seq,
      };
    }
    const sentAt = positiveSafeInt(meta.inboxCreatedAt) ?? at;
    const consumedAt = positiveSafeInt(meta.consumedAt) ?? positiveSafeInt(row.inbox_drained_at);
    const readAt = meta.midTurnInjected === true ? Math.min(at, consumedAt ?? at) : consumedAt ?? at;
    const wokenAt = Math.min(sentAt, readAt);
    return {
      kind: 'user',
      at: sentAt,
      text,
      ref: row.id,
      from: 'user',
      to,
      author: inferAuthorFromMeta(meta, 'web'),
      receipt: { replyId: row.id, repliedAt: readAt, deliveredAt: sentAt, wokenAt, readAt, readerId: to },
      ...(about ? { about } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(uploads ? { uploads } : {}),
      ...(images ? { images } : {}),
      seq,
    };
  }

  if (row.kind === 'message') {
    const to = typeof meta.to === 'string' ? meta.to.trim() : '';
    const isReportToUser = to === 'user' || meta.kind === 'report';
    if (!isReportToUser) return null;
    const sender = row.actor_id === 'root' ? rootActorId : row.actor_id;
    const files = extractFiles ? extractFiles(text) : [];
    const turnId = typeof meta.turnId === 'string' && meta.turnId.trim() ? meta.turnId.trim() : undefined;
    const steps = tracesDir !== undefined
      ? resolveMetaSteps(meta, tracesDir)
      : Array.isArray(meta.steps) && meta.steps.length > 0
        ? meta.steps
        : undefined;
    return {
      kind: 'report',
      at,
      text,
      ref: row.id,
      from: sender,
      to: 'user',
      author: inferAuthorFromMeta(meta, 'agent', false),
      ...(about ? { about } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(turnId ? { turnId } : {}),
      ...(steps ? { steps } : {}),
      cost: extractReportCost(meta, row.cost_cents, at),
      ...(files.length > 0 ? { files } : {}),
      ...(uploads ? { uploads } : {}),
      ...(images ? { images } : {}),
      seq,
    };
  }

  return null;
}

// Project only runtime diagnostics, never the rest of the inbox payload (e.g. inboxPreview).
export function runtimeAlertDetail(event: string | undefined, detail: unknown, reason?: unknown): { detail?: string } {
  if (!event || !/^(?:turn\.retry_exhausted$|runner\.(?:runtime|engine)\.)/.test(event)) return {};
  const raw = typeof detail === 'string' && detail.trim() ? detail : reason;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  return { detail: redactSecrets(raw).replace(/\s+/g, ' ').trim().slice(0, 400) };
}

export function mapInboxFeedRow<TFile = unknown>(
  row: RawInboxFeedRow,
  rootActorId: string,
  extractFiles?: (text: string) => TFile[],
): RoFeedItem<TFile> {
  const text = typeof row.feed_text === 'string' ? row.feed_text : '';
  const rawSeq = Number(row.seq);
  const seq = INBOX_SEQ_BASE + rawSeq;
  const at = Number(row.created_at);
  const ref = `inbox:${rawSeq}`;
  const about =
    row.ref_id ??
    (typeof row.feed_about === 'string' && row.feed_about.trim() ? row.feed_about.trim() : undefined);
  const replyTo =
    typeof row.feed_reply_to === 'string' && row.feed_reply_to.trim()
      ? row.feed_reply_to.trim()
      : undefined;

  const feedEvent =
    typeof row.feed_event === 'string' && row.feed_event.trim() ? row.feed_event.trim() : undefined;
  const isAlertRow = isSystemAlertKind(row.kind) || isSystemAlertEvent(feedEvent);
  const sysKind = classifySystemFeedItem(
    text,
    feedEvent ? { event: feedEvent } : undefined,
    row.sender_id,
    row.kind,
  );
  const isCloseEvent = row.kind === 'issue.closed';
  const isFromUser = !sysKind && !isCloseEvent && isOwnerInboxMessage({ senderId: row.sender_id, kind: row.kind });

  if (isCloseEvent) {
    const sender = row.sender_id === 'root' ? rootActorId : row.sender_id;
    const closeStatus =
      typeof row.feed_status === 'string' && row.feed_status.trim()
        ? row.feed_status.trim()
        : undefined;
    return {
      kind: 'event',
      inboxKind: 'issue.closed',
      ...(closeStatus ? { status: closeStatus } : {}),
      at,
      text,
      ref,
      from: sender,
      to: 'user',
      author: { kind: 'system', human: false },
      ...(about ? { about } : {}),
      ...(replyTo ? { replyTo } : {}),
      seq,
    };
  }

  if (sysKind) {
    const target = row.target_actor_id === 'root' ? rootActorId : row.target_actor_id;
    const authorKind = isAlertRow ? 'alert' : sysKind;
    const alertKind = isAlertRow ? (row.kind?.trim().toLowerCase() || 'alert') : undefined;
    return {
      kind: 'event',
      at,
      text,
      ref,
      from: authorKind,
      to: target,
      author: { kind: authorKind, human: false },
      ...(feedEvent ? { event: feedEvent } : {}),
      ...runtimeAlertDetail(feedEvent, row.feed_detail),
      ...(alertKind ? { alertKind } : {}),
      ...(about ? { about } : {}),
      ...(replyTo ? { replyTo } : {}),
      seq,
    };
  }

  if (isFromUser) {
    const target = row.target_actor_id === 'root' ? rootActorId : row.target_actor_id;
    const trimmedSender = row.sender_id.trim();
    const feedChannel =
      typeof row.feed_channel === 'string' && row.feed_channel.trim()
        ? row.feed_channel.trim().toLowerCase()
        : null;
    const authorKind = trimmedSender.toLowerCase().startsWith('im:')
      ? (feedChannel ?? extractImChannel(trimmedSender) ?? 'im')
      : 'web';
    const cmid = typeof row.feed_cmid === 'string' && row.feed_cmid.trim() ? row.feed_cmid.trim() : undefined;
    return {
      kind: 'user',
      at,
      text,
      ref,
      from: 'user',
      to: target,
      author: { kind: authorKind, human: true },
      receipt: buildInboxReceipt(row, undefined, rootActorId) as Record<string, unknown>,
      ...(cmid ? { clientMutationId: cmid } : {}),
      ...(about ? { about } : {}),
      ...(replyTo ? { replyTo } : {}),
      seq,
    };
  }

  const sender = row.sender_id === 'root' ? rootActorId : row.sender_id;
  const files = extractFiles ? extractFiles(text) : [];
  const turnId =
    typeof row.feed_turn_id === 'string' && row.feed_turn_id.trim()
      ? row.feed_turn_id.trim()
      : undefined;
  const signal = normalizeOwnerSignal(row.feed_signal) ?? undefined;
  return {
    kind: 'report',
    at,
    text,
    ref,
    from: sender,
    to: 'user',
    author: { kind: 'agent', human: false },
    ...(about ? { about } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(turnId ? { turnId } : {}),
    ...(signal ? { signal } : {}),
    cost: { total: 0, own: 0, ownUnknown: 0, workers: [], since: at },
    ...(files.length > 0 ? { files } : {}),
    seq,
  };
}

export function mapInboxReplyRow(
  row: RawInboxReplyRow,
  rootActorId = 'root',
  actorMap?: ReadonlyMap<string, ActorReceiptInfo>,
): RoReplyItem {
  const payload = safeParseJsonOrEmpty(row.payload);
  // Legacy delivery alerts could include unposted command text in failure diagnostics.
  if (row.kind === 'alert' && row.target_actor_id === 'user' && payload && typeof payload === 'object') {
    Reflect.deleteProperty(payload, 'failedWriteback');
  }
  const text = extractFeedText(payload);
  const sender = row.sender_id === 'root' ? rootActorId : row.sender_id;
  const target = row.target_actor_id === 'root' ? rootActorId : row.target_actor_id;
  const isCloseEvent = row.kind === 'issue.closed';
  const isFromUser = !isCloseEvent && isOwnerInboxMessage({ senderId: row.sender_id, kind: row.kind });
  const fields = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, unknown> : undefined;
  const payloadSignal = normalizeOwnerSignal(fields?.signal);
  const turnId = typeof fields?.turnId === 'string' && !isFromUser && !isCloseEvent &&
    row.target_actor_id === 'user' && !classifySystemFeedItem(text, fields, row.sender_id, row.kind)
    ? fields.turnId.trim() : undefined;
  const seq = Number(row.seq);
  const ref = `inbox:${seq}`;
  return {
    id: ref,
    seq,
    target_actor_id: row.target_actor_id,
    sender_id: row.sender_id,
    kind: isCloseEvent ? 'issue.closed' : isFromUser ? 'user' : row.target_actor_id === 'user' ? 'report' : row.kind,
    ref_id: row.ref_id,
    payload,
    read_urgency: row.read_urgency,
    drained_at: row.drained_at === null ? null : Number(row.drained_at),
    created_at: Number(row.created_at),
    at: Number(row.created_at),
    text,
    ref,
    from: isFromUser ? 'user' : sender,
    to: target,
    ...(turnId ? { turnId } : {}),
    ...(payloadSignal ? { signal: payloadSignal } : {}),
    ...(isFromUser ? { receipt: buildInboxReceipt(row, actorMap?.get(target), rootActorId) as Record<string, unknown> } : {}),
    ...(row.ref_id ? { about: row.ref_id } : {}),
  };
}
