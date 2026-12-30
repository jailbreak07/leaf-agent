import { normalizeSearchIndexText, redactSecrets } from '../../../../platform/src/index.ts';
import { inboxFtsSourceText, messageMetaFtsSourceTexts, parseJsonObject } from '../../../../store/src/index.ts';
import { MESSAGES_META_FTS_EXCLUDED_KINDS } from '../schema.ts';
const EXCLUDED_MESSAGE_KIND_SET = new Set<string>(MESSAGES_META_FTS_EXCLUDED_KINDS);
import { INBOX_FTS_MAX_CHARS, MESSAGES_META_FTS_CONTENT_MAX_CHARS, MESSAGES_META_FTS_SUMMARY_MAX_CHARS } from './constants.ts';
export function parseJsonObj(raw: string | Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object') return Array.isArray(raw) ? {} : raw;
  return parseJsonObject(raw);
}

/**
 * Extracts indexable text from an `inbox.payload` JSON string or object.
 * Skips carbon-copy (`cc: 1` / `cc: true`) duplicates and excluded system noise kinds.
 */
export function extractInboxIndexText(
  kind: string,
  payload: string | Record<string, unknown> | null | undefined,
): { indexable: boolean; text: string } {
  const text = inboxFtsSourceText(kind, payload);
  return { indexable: text.length > 0, text: text.slice(0, INBOX_FTS_MAX_CHARS) };
}

/**
 * Extracts combined indexable text for `messages_meta` (summary + `meta.content` / `meta.text`,
 * bounded at `MESSAGES_META_FTS_SUMMARY_MAX_CHARS` / `MESSAGES_META_FTS_CONTENT_MAX_CHARS`),
 * excluding tool/command/note-files rows.
 */
export function extractMessageMetaIndexText(
  role: string,
  kind: string,
  summary: string | null | undefined,
  meta: string | Record<string, unknown> | null | undefined,
): { indexable: boolean; text: string } {
  if (role === 'tool' || EXCLUDED_MESSAGE_KIND_SET.has(kind)) {
    return { indexable: false, text: '' };
  }
  const { topicText, summaryText, contentText } = messageMetaFtsSourceTexts(summary, meta);
  const topicPart = topicText.slice(0, 512).trim();
  const sumPart = summaryText.slice(0, MESSAGES_META_FTS_SUMMARY_MAX_CHARS).trim();
  const contentPart = contentText.slice(0, MESSAGES_META_FTS_CONTENT_MAX_CHARS).trim();

  let combined = '';
  if (sumPart && contentPart) {
    if (contentPart.startsWith(sumPart)) {
      combined = contentPart;
    } else if (sumPart.startsWith(contentPart)) {
      combined = sumPart;
    } else {
      combined = `${sumPart}\n${contentPart}`;
    }
  } else {
    combined = contentPart || sumPart;
  }
  if (topicPart && combined !== topicPart && !combined.startsWith(topicPart)) {
    combined = combined ? `${topicPart}\n${combined}` : topicPart;
  }

  return {
    indexable: combined.length > 0,
    text: combined,
  };
}

const ISSUE_ID_TOKEN_RE = /^I\d+$/i;
const NOTE_ID_TOKEN_RE = /^note\d+$/i;


