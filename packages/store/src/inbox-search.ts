import { redactSecrets } from '../../platform/src/index.ts';
import { parseJsonObject } from './db.ts';

export const INBOX_FTS_MAX_CHARS = 256 * 1024;
export const INBOX_FTS_EXCLUDED_KINDS = ['idle_sweep', 'discovery_hint', 'issue.read'] as const;
const excludedKinds = new Set<string>(INBOX_FTS_EXCLUDED_KINDS);

// Cheap upper bound for the partial index. SQLite length() counts code points,
// whereas the writer slices UTF-16 code units. Check the actual text below.
export const INBOX_FTS_TAIL_WHERE = `octet_length(payload) > ${INBOX_FTS_MAX_CHARS}`;

export const MESSAGES_META_FTS_SUMMARY_MAX_CHARS = 256 * 1024;
export const MESSAGES_META_FTS_CONTENT_MAX_CHARS = 256 * 1024;
export const MESSAGES_META_FTS_TAIL_WHERE = `(octet_length(summary) > ${MESSAGES_META_FTS_SUMMARY_MAX_CHARS} OR octet_length(meta) > ${MESSAGES_META_FTS_CONTENT_MAX_CHARS})`;

/** Shared source text extraction for `messages_meta` FTS writer and fixed CJK tail supplement. */
export function messageMetaFtsSourceTexts(
  summary: string | null | undefined,
  meta: string | Record<string, unknown> | null | undefined,
): { topicText: string; summaryText: string; contentText: string } {
  const summaryText = redactSecrets(summary ?? '').trim();
  const metaObj =
    typeof meta === 'string'
      ? parseJsonObject(meta)
      : meta && typeof meta === 'object' && !Array.isArray(meta)
        ? meta
        : {};
  const topicText =
    typeof metaObj.topic === 'string' && metaObj.topic.trim().length > 0
      ? redactSecrets(metaObj.topic).trim()
      : '';
  const rawMetaContent =
    typeof metaObj.content === 'string' && metaObj.content.trim().length > 0
      ? metaObj.content
      : typeof metaObj.text === 'string' && metaObj.text.trim().length > 0
        ? metaObj.text
        : '';
  const contentText = redactSecrets(rawMetaContent).trim();
  return { topicText, summaryText, contentText };
}

/** The writer and fixed search must agree on which text gets truncated. */
export function inboxFtsSourceText(
  kind: string,
  payload: string | Record<string, unknown> | null | undefined,
): string {
  if (excludedKinds.has(kind)) return '';
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (!trimmed.startsWith('{')) return redactSecrets(trimmed).trim();
  }
  const obj = typeof payload === 'string' ? parseJsonObject(payload) : (payload ?? {});
  if (obj.cc === 1 || obj.cc === true) return '';
  const sched =
    obj._schedule && typeof obj._schedule === 'object' && !Array.isArray(obj._schedule)
      ? (obj._schedule as Record<string, unknown>)
      : null;
  if (obj.cancelled === 1 || obj.cancelled === true || sched?.cancelled === 1 || sched?.cancelled === true) {
    return '';
  }
  for (const val of [obj.text, obj.body, obj.goal, obj.message, obj.note, obj.reason, obj.summary]) {
    if (typeof val === 'string' && val.trim()) {
      const sanitized = redactSecrets(val.trim()).trim();
      if (sanitized) return sanitized;
    }
  }
  if (kind === 'issue.revisit') {
    const parts = [obj.issueId, obj.title]
      .filter((val): val is string => typeof val === 'string' && val.trim().length > 0)
      .map((val) => val.trim());
    return redactSecrets(parts.join(': ') || 'issue.revisit').trim();
  }
  return '';
}
