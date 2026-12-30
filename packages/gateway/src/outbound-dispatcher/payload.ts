import path from 'node:path';
import { UploadSecurityError, validateSafeUploadPath } from '../../../platform/src/index.ts';
import { normalizeOwnerSignal } from '../../../store/src/index.ts';
import type { ImStateStore } from '../adapters/im-state-store.ts';
import type {
  ImAdapterRegistry,
  ImAttachment,
  ImChannelId,
  OutboundChannelAdapter,
  SystemAlertInput,
  SystemAlertResult,
  SystemAlertSeverity,
} from '../adapters/interface.ts';
import type { ChannelConnectorScope } from '../connector-layer.ts';
import type { KernelWriteBridge } from '../kernel-bridge.ts';
import type { GatewayRoStore, PendingUserInboxRow } from '../ro-store.ts';

export type {
  OutboundChannelAdapter,
  SystemAlertInput,
  SystemAlertResult,
  SystemAlertSeverity,
};

export const DEFAULT_OUTBOUND_STOP_DRAIN_TIMEOUT_MS = 4_000;

export interface OutboundDispatcherOptions {
  store: GatewayRoStore;
  bridge: KernelWriteBridge;
  adapters?: ImAdapterRegistry;
  outboundAdapters?: Iterable<OutboundChannelAdapter>;
  channel?: ImChannelId;
  transformOutbound?: (
    text: string,
    ctx: { channel: string; conversationId: string; refId?: string | null; idempotencyKey?: string },
  ) => string;
  defaultChatId?: string | null;
  defaultChatIds?: Readonly<Record<string, string | null>>;
  pollMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  stopDrainTimeoutMs?: number;
  batchSize?: number;
  maxConfirmedSeqs?: number;
  maxPermanentAttempts?: number;
  maxRetryStates?: number;
  stateDbPath?: string | null;
  stateStore?: ImStateStore | null;
  workFileRoots?: readonly string[] | (() => readonly string[]);
  log?: (entry: Record<string, unknown>) => void;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  connectorScope?: ChannelConnectorScope;
}

export interface OutboundHealthMetrics {
  running: boolean;
  channel: string;
  channels: string[];
  sentCount: number;
  failedCount: number;
  deadLetterCount?: number;
  retryStateCount?: number;
  lastSentAt: number | null;
  lastError: string | null;
  pendingUserInboxCount: number;
  oldestPendingUserMsgAgeMs: number;
}

export interface RetryState {
  attempts: number;
  nextAttemptAt: number;
  orderingKeys?: string[];
  waitingForConversation?: boolean;
}

export interface SendSystemAlertOptions {
  /** Target a specific registered channel (or '*' for fan-out across all alert-capable adapters). */
  channel?: ImChannelId;
  /** When true, fan out the alert to every alert-capable registered adapter. */
  fanOut?: boolean;
}

function isImageFilePath(filePath: string): boolean {
  return /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i.test(filePath);
}

export function defaultLog(entry: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

export function nonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

export function getOutboundSuppressionReason(row: PendingUserInboxRow): string | null {
  if (typeof row.kind === 'string' && row.kind.trim().toLowerCase() === 'issue.read') {
    return 'issue.read';
  }
  const p = row.payload;
  if (p && (p.quiet === true || normalizeOwnerSignal(p.signal) === 'quiet')) {
    return 'quiet';
  }
  if (typeof row.ownerRequestResolvedAt === 'number' && Number.isFinite(row.ownerRequestResolvedAt)) {
    const reason = nonEmptyString(row.ownerRequestResolvedReason) ?? 'resolved';
    return `owner_request_${reason}`;
  }
  return null;
}

export function computeOrderingKeys(
  channel: string,
  conversationId: string | null,
  refId: string | null,
): string[] {
  const keys: string[] = [];
  if (conversationId) {
    keys.push(`conv:${channel}:${conversationId}`);
  }
  const normRef = nonEmptyString(refId);
  if (normRef) {
    const canonicalRef = /^i\d+$/i.test(normRef) ? normRef.toUpperCase() : normRef;
    keys.push(`issue:${channel}:${canonicalRef}`);
  }
  return keys;
}

function normalizeOutboundAttachment(raw: unknown): ImAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const localPath = nonEmptyString(r.localPath) ?? nonEmptyString(r.filePath) ?? nonEmptyString(r.path);
  const fileKey = nonEmptyString(r.fileKey) ?? nonEmptyString(r.file_key) ?? nonEmptyString(r.image_key);
  if (!localPath && !fileKey) return null;
  const rawKind = nonEmptyString(r.kind) ?? nonEmptyString(r.type);
  const kind: ImAttachment['kind'] =
    rawKind === 'image' || rawKind === 'file' || rawKind === 'audio' || rawKind === 'link'
      ? rawKind
      : localPath && isImageFilePath(localPath) ? 'image' : 'file';
  const name = nonEmptyString(r.name) ?? nonEmptyString(r.fileName) ?? (localPath ? path.basename(localPath) : fileKey!);
  return { kind, type: kind, name, ...(localPath ? { localPath } : {}), ...(fileKey ? { fileKey } : {}) };
}

export function extractOutboundAttachments(row: PendingUserInboxRow): ImAttachment[] {
  const p = row.payload;
  const out: ImAttachment[] = [];
  for (const val of [p.attachments, p.media]) {
    const items = Array.isArray(val) ? val : val && typeof val === 'object' ? [val] : [];
    for (const item of items) {
      const norm = normalizeOutboundAttachment(item);
      if (norm) out.push(norm);
    }
  }
  const imgPath = nonEmptyString(p.imagePath);
  if (imgPath) out.push({ kind: 'image', type: 'image', name: path.basename(imgPath), localPath: imgPath });
  const fPath = nonEmptyString(p.filePath);
  if (fPath) out.push({ kind: 'file', type: 'file', name: path.basename(fPath), localPath: fPath });
  return out;
}

export function extractOutboundText(row: PendingUserInboxRow, hasAttachments: boolean): string {
  const p = row.payload;
  if (typeof p.text === 'string' && p.text.length > 0) return p.text;
  if (typeof p.body === 'string' && p.body.length > 0) return p.body;
  if (typeof p.message === 'string' && p.message.length > 0) return p.message;
  if (typeof p.content === 'string' && p.content.length > 0) return p.content;
  if (hasAttachments) return '';
  const serialized = JSON.stringify(p);
  return serialized === '{}' ? `[${row.kind}]` : serialized;
}

export function formatIssueRequestOutboundText(row: PendingUserInboxRow, body: string): string {
  const p = row.payload;
  const issueId = nonEmptyString(p.issueId) ?? nonEmptyString(row.refId);
  const requestRef = nonEmptyString(p.requestRef);
  const cleanBody = body.trim();
  if (!issueId) return cleanBody || '[待回复请求]';
  const refBadge = requestRef ? ` (${requestRef})` : '';
  const header = `**待回复 [[${issueId}]]${refBadge}**`;
  const replyHint = `> 回复时带上 \`[[${issueId}]]\` 可直接关联到该工单。`;
  return cleanBody ? `${header}\n\n${cleanBody}\n\n${replyHint}` : `${header}\n\n${replyHint}`;
}

export function checkOutboundAttachmentPath(
  localPath: string,
  workFileRoots?: readonly string[] | (() => readonly string[]),
): string | null {
  const trimmed = localPath.trim();
  if (!trimmed) return null;
  try {
    const roots = typeof workFileRoots === 'function' ? workFileRoots() : workFileRoots;
    validateSafeUploadPath(trimmed, { workFileRoots: roots });
    return null;
  } catch (err) {
    if (err instanceof UploadSecurityError) return err.code === 'NOT_FOUND' ? null : err.message;
    return err instanceof Error ? err.message : String(err);
  }
}
