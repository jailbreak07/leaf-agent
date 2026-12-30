import { isSyntheticInboxKind, redactSecrets } from '../../../platform/src/index.ts';
import { collapseReportEmbeds, neutralizeChannelEnvelopeTags } from '../harness-inbox-format.ts';
import { asObj } from '../runner-primitives.ts';
import type { InboxRecord } from '../store-ro.ts';
import { isMeaningfulInboxDeliveryKind } from '../turn-retry-policy.ts';

export const MAX_AGY_CONTINUITY_HISTORY_BYTES = 120 * 1024;
export const DEFAULT_AGY_CONTINUITY_HISTORY_BYTES = 96 * 1024;
const CONTINUITY_MIN_DYNAMIC_BYTES = 4 * 1024;
export const CONTINUITY_HOT_TAIL_COUNT = 6;
export const CONTINUITY_HOT_TAIL_ITEM_MAX_BYTES = 8 * 1024;
export const CONTINUITY_WARM_MIDDLE_ITEM_MAX_BYTES = 2 * 1024;
const CONTINUITY_HEAD_TAIL_MIN_BODY_BYTES = 256;

/**
 * Dynamic continuity history byte budget scaled to the active model's context window
 * (`min(120 KB, floor(contextWindowTokens * 0.20 * 2.5))`), with a conservative 96 KB
 * fallback when the window is unknown.
 */
export function resolveContinuityHistoryMaxBytes(contextWindowTokens?: number | null): number {
  if (
    typeof contextWindowTokens === 'number' &&
    Number.isFinite(contextWindowTokens) &&
    contextWindowTokens > 0
  ) {
    return Math.min(
      MAX_AGY_CONTINUITY_HISTORY_BYTES,
      Math.max(CONTINUITY_MIN_DYNAMIC_BYTES, Math.floor(contextWindowTokens * 0.2 * 2.5)),
    );
  }
  return DEFAULT_AGY_CONTINUITY_HISTORY_BYTES;
}

function sliceUtf8HeadBuf(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0);
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  if ((buf[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end -= 1;
    if (end > 0) end -= 1;
  }
  return buf.subarray(0, end);
}

function sliceUtf8TailBuf(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0);
  if (buf.length <= maxBytes) return buf;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start);
}

export function trimHeadToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const ellipsis = maxBytes >= 4 ? '…' : '';
  const targetBytes = maxBytes - Buffer.byteLength(ellipsis, 'utf8');
  if (targetBytes <= 0) return '';
  return `${ellipsis}${sliceUtf8TailBuf(buf, targetBytes).toString('utf8')}`;
}

/**
 * Dual-end Head 60% / Tail 40% UTF-8 & UTF-16-surrogate-safe clipper so long reports preserve
 * both opening context and trailing verdicts/paths, inserting an explicit `ctx show <id>` marker
 *. Falls back to pure tail trimming for ultra-tight (<256 B) body budgets.
 */
export function clipBodyHeadTailUtf8Safe(text: string, maxBytes: number, entryId: string): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const preview = collapseReportEmbeds(text);
  if (preview !== text) return clipBodyHeadTailUtf8Safe(preview, maxBytes, entryId);
  if (maxBytes < CONTINUITY_HEAD_TAIL_MIN_BODY_BYTES) {
    return trimHeadToUtf8Bytes(text, maxBytes);
  }
  const estMarker = `\n…[omitted ${buf.length} bytes; use ctx show ${entryId}]…\n`;
  const estMarkerBytes = Buffer.byteLength(estMarker, 'utf8');
  if (maxBytes <= estMarkerBytes + 32) {
    return trimHeadToUtf8Bytes(text, maxBytes);
  }
  const contentBudget = maxBytes - estMarkerBytes;
  const headBudget = Math.floor(contentBudget * 0.6);
  const tailBudget = contentBudget - headBudget;
  const headBuf = sliceUtf8HeadBuf(buf, headBudget);
  const tailBuf = sliceUtf8TailBuf(buf, tailBudget);
  const omittedBytes = Math.max(1, buf.length - headBuf.length - tailBuf.length);
  const marker = `\n…[omitted ${omittedBytes} bytes; use ctx show ${entryId}]…\n`;
  return `${headBuf.toString('utf8')}${marker}${tailBuf.toString('utf8')}`;
}

export function formatContinuityGapAnchor(droppedEntries: number, oldestKeptId: string): string {
  return `Omitted ${droppedEntries} earlier post-compact ${droppedEntries === 1 ? 'entry' : 'entries'} ` +
    `(oldest kept: ${oldestKeptId}); inspect via ctx search/show if needed.`;
}

export const MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES = 4096;
export const MAX_OUTBOUND_SUMMARY_DETAILED_ITEMS = 16;
const OUTBOUND_INLINE_HEAD_TAIL_MIN_BYTES = 48;
export const OUTBOUND_DEDUP_SUBSTRING_MIN_CHARS = 16;
const OUTBOUND_ISSUE_ID_RE = /^I\d+$/i;
export const SYNTHETIC_COMPLETED_REPLY_RE =
  /^(?:(?:agy|codex|claude|devin|delegate:[a-z0-9_-]+)(?:-cli)?)\s+completed$/i;
const INTERNAL_CONTROL_PATH_RE = new RegExp(
  '(?:' + [
    /file:\/\/\/[^\s"'`<>)}\]]+/.source,
    /\/dev\/shm\/leaf-delegate-homes[^\s"'`<>)}\]]*/.source,
    /\/(?:var\/lib\/leaf|run\/leaf)[^\s"'`<>)}\]]*/.source,
    /(?:\/[^\s"'`<>)}\]]*)?\/\.gemini\/antigravity-cli[^\s"'`<>)}\]]*/.source,
    /(?:\/[^\s"'`<>)}\]]*)?\/\.leaf\/(?:state\.db|kernel\.sock|execd\.sock|secrets|vault)[^\s"'`<>)}\]]*/.source,
    /\/(?:home|Users|root|srv)\/[^\s"'`<>)}\]]*\/\.config\/[^\s"'`<>)}\]]*/.source,
  ].join('|') + ')',
  'g',
);

function redactSecretsAndInternalPaths(text: string): string {
  if (!text) return '';
  return redactSecrets(text).replace(INTERNAL_CONTROL_PATH_RE, '[REDACTED_INTERNAL_PATH]');
}

/**
 * Sanitizes outbound continuity summary text: redacts credentials/tokens, scrubs internal
 * Leaf runtime/control paths (while preserving repo-relative and `deliverables/` paths),
 * and neutralizes channel/recovery envelope tags so outbound text cannot spoof tags.
 */
export function sanitizeContinuitySummaryText(text: string): string {
  if (!text) return '';
  return neutralizeChannelEnvelopeTags(redactSecretsAndInternalPaths(text));
}

export function sanitizePersistedAssistantSummary(
  text: string,
  maxBytes = MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES,
): string {
  if (!text || maxBytes <= 0) return '';
  const sanitized = redactSecretsAndInternalPaths(text);
  const buf = Buffer.from(sanitized, 'utf8');
  if (buf.length <= maxBytes) return sanitized;
  return sliceUtf8HeadBuf(buf, maxBytes).toString('utf8');
}

export function normalizeForOutboundDedup(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function extractNormalizedIssueRef(record: InboxRecord): string | null {
  const candidates = [record.refId, record.payload?.issueId, record.payload?.issue];
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (OUTBOUND_ISSUE_ID_RE.test(trimmed)) return trimmed.toUpperCase();
    }
  }
  return null;
}

export function extractOutboundDeliveryText(record: InboxRecord): string {
  const payload = asObj(record.payload);
  if (!payload) return '';
  const kind = (record.kind ?? '').trim().toLowerCase();
  const fields =
    kind === 'delegate' || kind === 'goal'
      ? (['goal', 'text', 'body', 'message'] as const)
      : (['text', 'body', 'message', 'goal'] as const);
  for (const field of fields) {
    const val = payload[field];
    if (typeof val === 'string' && val.trim().length > 0) return val;
  }
  return '';
}

export function filterSubstantiveOutboundDeliveries(
  records: readonly InboxRecord[],
  actorId: string,
): InboxRecord[] {
  const out: InboxRecord[] = [];
  const seenSeqs = new Set<number>();
  for (const m of records) {
    if (!m || seenSeqs.has(m.seq)) continue;
    seenSeqs.add(m.seq);
    const kind = (m.kind ?? '').trim().toLowerCase();
    if (!kind || kind === 'compact_continue') continue;
    if (!isMeaningfulInboxDeliveryKind(kind) || isSyntheticInboxKind(kind)) continue;
    const payload = asObj(m.payload);
    if (payload?.cancelled === true || payload?.cc === true) continue;
    const target = (m.targetActorId ?? '').trim();
    if (!target) continue;
    const isScheduled =
      Boolean(payload?.when) ||
      Boolean(payload?._schedule) ||
      (typeof m.deliverAt === 'number' && typeof m.createdAt === 'number' && m.deliverAt > m.createdAt + 1_000);
    if (target === actorId && (isScheduled || kind !== 'issue_say')) continue;
    if (!extractOutboundDeliveryText(m).trim()) continue;
    out.push(m);
  }
  return out;
}

export function clipOutboundBodyUtf8Safe(text: string, maxBytes: number, refId?: string): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  if (refId && maxBytes >= CONTINUITY_HEAD_TAIL_MIN_BODY_BYTES) {
    return clipBodyHeadTailUtf8Safe(text, maxBytes, refId);
  }
  const compact = text.replace(/\s+/g, ' ').trim();
  const compactBuf = Buffer.from(compact, 'utf8');
  if (compactBuf.length <= maxBytes) return compact;
  if (maxBytes >= OUTBOUND_INLINE_HEAD_TAIL_MIN_BYTES) {
    const sep = ' … ';
    const sepBytes = Buffer.byteLength(sep, 'utf8');
    const contentBudget = maxBytes - sepBytes;
    const headBudget = Math.floor(contentBudget * 0.6);
    const tailBudget = contentBudget - headBudget;
    const head = sliceUtf8HeadBuf(compactBuf, headBudget).toString('utf8').trimEnd();
    const tail = sliceUtf8TailBuf(compactBuf, tailBudget).toString('utf8').trimStart();
    const joined = `${head}${sep}${tail}`;
    if (Buffer.byteLength(joined, 'utf8') <= maxBytes) return joined;
  }
  if (maxBytes >= 4) {
    const ellipsis = '…';
    const target = maxBytes - Buffer.byteLength(ellipsis, 'utf8');
    return `${sliceUtf8HeadBuf(compactBuf, target).toString('utf8').trimEnd()}${ellipsis}`;
  }
  return sliceUtf8HeadBuf(compactBuf, maxBytes).toString('utf8');
}

export interface ComposeAssistantOutboundSummaryOptions {
  readonly actorId: string;
  readonly primaryText?: string | null;
  readonly fallbackReplyText?: string | null;
  readonly syntheticFallbackText?: string | null;
  readonly outboundDeliveries: readonly InboxRecord[];
  readonly maxBytes?: number;
}

export interface ComposeAssistantOutboundSummaryResult {
  readonly summary: string;
  readonly includedOutbound: boolean;
  readonly includedCount: number;
  readonly omittedCount: number;
}

export interface PreparedOutboundItem {
  readonly index: number;
  readonly seq: number;
  readonly action: 'post' | 'issue_say' | 'delegate';
  readonly target: string;
  readonly issueId: string | null;
  readonly inboxId: string;
  readonly weight: number;
  readonly cleanText: string;
  readonly normText: string;
  readonly headerBase: string;
  dedupNote?: string;
}

export function formatOutboundOverflowDigest(omitted: readonly PreparedOutboundItem[], maxBytes: number): string {
  if (omitted.length === 0 || maxBytes <= 0) return '';
  const labels: string[] = [];
  for (const item of omitted.slice(0, 6)) {
    labels.push(item.issueId ? `to=${item.target}(${item.issueId})` : `to=${item.target}`);
  }
  const suffix = omitted.length > labels.length ? ', …' : '';
  const full = `…[omitted ${omitted.length} earlier outbound ` +
    `${omitted.length === 1 ? 'delivery' : 'deliveries'}: ${labels.join(', ')}${suffix}; ` +
    `inspect via ctx search/show]…`;
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full;
  const compact = `…[omitted ${omitted.length} outbound; ctx search/show]…`;
  return Buffer.byteLength(compact, 'utf8') <= maxBytes
    ? compact
    : clipOutboundBodyUtf8Safe(compact, maxBytes);
}
