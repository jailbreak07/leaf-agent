import type { ImAttachment } from '../../../gateway/src/index.ts';
import { normalizeLineEndings } from '../../../platform/src/markdown-spans.ts';
import type { FeishuApiMessageItem, FeishuBotIdentity } from '../types.ts';
import { extractPostText } from './post-and-mentions.ts';
import { parseFeishuTimestampMs, stripMentions } from './post-and-mentions.ts';
import { formatAttachment } from './attachments-and-mime.ts';

export const DEFAULT_QUOTED_CONTEXT_MAX_CHARS = 1200;
export const DEFAULT_MERGE_FORWARD_MAX_ITEMS = 30;
export const DEFAULT_MERGE_FORWARD_MAX_CHARS = 4000;
const MAX_MERGE_FORWARD_DEPTH = 4;
const GENERIC_MERGE_FORWARD_TEXT = 'merged and forwarded message';
const MERGE_FORWARD_UNEXPANDED_FALLBACK = '[合并转发消息（暂无法展开子消息内容）]';

function sliceUnicodeSafe(input: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (input.length <= maxChars) return input;
  let end = maxChars;
  const code = input.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return input.slice(0, Math.max(0, end));
}

function asPlainRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function getItemMessageType(item: FeishuApiMessageItem): string {
  if (typeof item.msg_type === 'string' && item.msg_type.trim()) return item.msg_type.trim();
  if (typeof item.message_type === 'string' && item.message_type.trim()) return item.message_type.trim();
  return 'text';
}

function getItemRawContent(item: FeishuApiMessageItem): string {
  if (typeof item.body?.content === 'string') return item.body.content;
  if (typeof item.content === 'string') return item.content;
  return '{}';
}

function formatSenderLabel(sender: FeishuApiMessageItem['sender']): string | undefined {
  if (!sender || typeof sender !== 'object') return undefined;
  if (typeof sender.name === 'string' && sender.name.trim()) return sender.name.trim();
  const senderType = typeof sender.sender_type === 'string' ? sender.sender_type.trim().toLowerCase() : '';
  const senderId = typeof sender.id === 'string' ? sender.id.trim() : '';
  if (senderType === 'app') return '应用';
  if (senderId) return senderId;
  return undefined;
}

function collectInteractiveCardLines(node: unknown, out: string[], depth = 0): void {
  if (depth > 10 || out.length >= 60 || node == null) return;
  if (Array.isArray(node)) {
    const inlineParts: string[] = [];
    let allInline = node.length > 0;
    for (const entry of node) {
      const rec = asPlainRecord(entry);
      const tag = typeof rec?.tag === 'string' ? rec.tag : '';
      if (tag === 'text' && typeof rec?.text === 'string') {
        inlineParts.push(rec.text);
      } else if (tag === 'a' && typeof rec?.href === 'string') {
        const label = typeof rec.text === 'string' ? rec.text.trim() : '';
        const href = rec.href.trim();
        inlineParts.push(label && label !== href ? `[${label}](${href})` : href);
      } else if (tag === 'at') {
        const name = typeof rec?.user_name === 'string' ? rec.user_name.trim() : '';
        if (name) inlineParts.push(`@${name}`);
      } else if (tag === 'img') {
        inlineParts.push('[图片]');
      } else {
        allInline = false;
        break;
      }
    }
    if (allInline) {
      const joined = inlineParts.join('').trim();
      if (joined) out.push(joined);
      return;
    }
    for (const entry of node) collectInteractiveCardLines(entry, out, depth + 1);
    return;
  }
  const rec = asPlainRecord(node);
  if (!rec) return;

  const tag = typeof rec.tag === 'string' ? rec.tag : '';
  if ((tag === 'plain_text' || tag === 'lark_md' || tag === 'markdown') && typeof rec.content === 'string') {
    const trimmed = rec.content.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (tag === 'text' && typeof rec.text === 'string') {
    const trimmed = rec.text.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (tag === 'img') {
    out.push('[图片]');
    return;
  }
  if (typeof rec.title === 'string' && rec.title.trim()) {
    out.push(rec.title.trim());
  } else if (asPlainRecord(rec.title)) {
    collectInteractiveCardLines(rec.title, out, depth + 1);
  }
  if (asPlainRecord(rec.header)) {
    const hdr = rec.header as Record<string, unknown>;
    collectInteractiveCardLines(hdr.title, out, depth + 1);
    collectInteractiveCardLines(hdr.subtitle, out, depth + 1);
  }
  if (asPlainRecord(rec.text)) {
    collectInteractiveCardLines(rec.text, out, depth + 1);
  }
  if (Array.isArray(rec.fields)) {
    for (const field of rec.fields) {
      const fRec = asPlainRecord(field);
      if (fRec?.text) collectInteractiveCardLines(fRec.text, out, depth + 1);
    }
  }
  if (Array.isArray(rec.elements)) {
    collectInteractiveCardLines(rec.elements, out, depth + 1);
  }
  if (asPlainRecord(rec.body) && Array.isArray((rec.body as Record<string, unknown>).elements)) {
    collectInteractiveCardLines((rec.body as Record<string, unknown>).elements, out, depth + 1);
  }
  if (Array.isArray(rec.columns)) {
    for (const col of rec.columns) {
      const cRec = asPlainRecord(col);
      if (Array.isArray(cRec?.elements)) {
        collectInteractiveCardLines(cRec.elements, out, depth + 1);
      }
    }
  }
}

export function extractInteractiveCardText(contentObj: Record<string, unknown>): string {
  const lines: string[] = [];
  collectInteractiveCardLines(contentObj, lines, 0);
  return lines.join('\n').trim();
}

export function findFeishuMessageItemById(
  items: readonly FeishuApiMessageItem[],
  messageId: string,
): FeishuApiMessageItem | null {
  const targetId = messageId.trim();
  if (!targetId || items.length === 0) return null;
  const exact = items.find((item) => typeof item.message_id === 'string' && item.message_id.trim() === targetId);
  if (exact) return exact;
  if (items.length === 1 && !items[0]?.message_id) return items[0]!;
  return null;
}

export function extractFeishuMessageSummary(
  item: FeishuApiMessageItem,
  opts?: {
    botIdentity?: FeishuBotIdentity;
    inlineImages?: Map<string, ImAttachment>;
    imagePlaceholder?: string;
  },
): string {
  if (item.deleted === true) return '[原消息已撤回]';
  const msgType = getItemMessageType(item);
  const rawContent = getItemRawContent(item);
  const imagePlaceholder = opts?.imagePlaceholder ?? '[图片]';

  let contentObj: Record<string, unknown> | null = null;
  try {
    contentObj = asPlainRecord(JSON.parse(rawContent));
  } catch {
    contentObj = null;
  }

  if (msgType === 'text') {
    const raw = typeof contentObj?.text === 'string' ? contentObj.text : contentObj ? '' : rawContent;
    return stripMentions(raw, item.mentions, opts?.botIdentity);
  }
  if (msgType === 'post') {
    if (!contentObj) return '';
    const postText = extractPostText(contentObj, opts?.botIdentity, opts?.inlineImages, imagePlaceholder);
    return stripMentions(postText, item.mentions, opts?.botIdentity);
  }
  if (msgType === 'interactive') {
    const cardText = contentObj ? extractInteractiveCardText(contentObj) : '';
    return cardText || '[卡片消息]';
  }
  if (msgType === 'image') {
    const imageKey = typeof contentObj?.image_key === 'string' ? contentObj.image_key.trim() : '';
    const downloaded = imageKey ? opts?.inlineImages?.get(imageKey) : undefined;
    if (downloaded) {
      opts?.inlineImages?.delete(imageKey);
      return formatAttachment(downloaded).line;
    }
    return '[图片]';
  }
  if (msgType === 'file') {
    const fileKey = typeof contentObj?.file_key === 'string' ? contentObj.file_key.trim() : '';
    const downloaded = fileKey ? opts?.inlineImages?.get(fileKey) : undefined;
    if (downloaded) {
      opts?.inlineImages?.delete(fileKey);
      return formatAttachment(downloaded).line;
    }
    const fileName = typeof contentObj?.file_name === 'string' ? contentObj.file_name.trim() : '';
    return fileName ? `[文件: ${fileName}]` : '[文件]';
  }
  if (msgType === 'audio') {
    const fileKey = typeof contentObj?.file_key === 'string' ? contentObj.file_key.trim() : '';
    const downloaded = fileKey ? opts?.inlineImages?.get(fileKey) : undefined;
    const durationMs = Number(contentObj?.duration);
    const hasDuration = Number.isFinite(durationMs) && durationMs > 0;
    const durationTag = hasDuration ? `[语音消息 ${Math.max(1, Math.round(durationMs / 1000))}s]` : '';
    if (downloaded) {
      opts?.inlineImages?.delete(fileKey);
      const line = formatAttachment(downloaded).line;
      return durationTag ? `${durationTag} ${line}` : line;
    }
    return durationTag || '[语音消息]';
  }
  if (msgType === 'media') {
    const fileKey = typeof contentObj?.file_key === 'string' ? contentObj.file_key.trim() : '';
    const downloaded = fileKey ? opts?.inlineImages?.get(fileKey) : undefined;
    if (downloaded) {
      opts?.inlineImages?.delete(fileKey);
      return formatAttachment(downloaded).line;
    }
    const fileName = typeof contentObj?.file_name === 'string' ? contentObj.file_name.trim() : '';
    return fileName ? `[视频消息: ${fileName}]` : '[视频消息]';
  }
  if (msgType === 'sticker') return '[表情包]';
  if (msgType === 'share_chat') return '[群名片]';
  if (msgType === 'share_user') return '[用户名片]';
  if (msgType === 'merge_forward') {
    const inline = extractFeishuMergeForwardFromRawContent(rawContent, opts?.botIdentity);
    return inline ?? '[合并转发消息]';
  }
  if (typeof contentObj?.text === 'string' && contentObj.text.trim()) {
    return stripMentions(contentObj.text, item.mentions, opts?.botIdentity);
  }
  return `[feishu:${msgType}]`;
}

export function formatFeishuMergeForwardSummary(
  items: readonly FeishuApiMessageItem[],
  rootMessageId?: string,
  opts?: {
    botIdentity?: FeishuBotIdentity;
    maxItems?: number;
    maxChars?: number;
  },
): string | null {
  const normalizedRootId = rootMessageId?.trim() || '';
  const maxItems = Math.max(1, opts?.maxItems ?? DEFAULT_MERGE_FORWARD_MAX_ITEMS);
  const maxChars = Math.max(120, opts?.maxChars ?? DEFAULT_MERGE_FORWARD_MAX_CHARS);

  const indexedPool: Array<{ item: FeishuApiMessageItem; order: number; ts: number }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const itemId = typeof item.message_id === 'string' ? item.message_id.trim() : '';
    const msgType = getItemMessageType(item);
    if (normalizedRootId && itemId === normalizedRootId && msgType === 'merge_forward') {
      continue;
    }
    const ts = parseFeishuTimestampMs(item.create_time, 0);
    indexedPool.push({ item, order: i, ts });
  }
  if (indexedPool.length === 0) return null;

  const knownParentIds = new Set<string>();
  if (normalizedRootId) knownParentIds.add(normalizedRootId);
  for (const entry of indexedPool) {
    const id = typeof entry.item.message_id === 'string' ? entry.item.message_id.trim() : '';
    if (id) knownParentIds.add(id);
  }

  const childrenByParent = new Map<string, typeof indexedPool>();
  const pushChild = (parentKey: string, entry: (typeof indexedPool)[number]) => {
    let bucket = childrenByParent.get(parentKey);
    if (!bucket) {
      bucket = [];
      childrenByParent.set(parentKey, bucket);
    }
    bucket.push(entry);
  };

  for (const entry of indexedPool) {
    const upper = typeof entry.item.upper_message_id === 'string' ? entry.item.upper_message_id.trim() : '';
    if (upper && knownParentIds.has(upper) && upper !== entry.item.message_id?.trim()) {
      pushChild(upper, entry);
    } else {
      pushChild('__root__', entry);
    }
  }

  const sortEntries = (list: typeof indexedPool) =>
    [...list].sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.order - b.order));

  let topLevel = [
    ...(normalizedRootId ? childrenByParent.get(normalizedRootId) ?? [] : []),
    ...(childrenByParent.get('__root__') ?? []),
  ];
  if (topLevel.length === 0) {
    topLevel = indexedPool;
  }

  const lines: string[] = [];
  let totalCount = 0;
  let renderedCount = 0;
  let truncatedByCount = false;
  let truncatedByChars = false;
  let usedChars = 0;
  const visited = new Set<string>();
  if (normalizedRootId) visited.add(normalizedRootId);

  const visit = (entries: typeof indexedPool, depth: number): void => {
    for (const entry of sortEntries(entries)) {
      const { item } = entry;
      const itemId = typeof item.message_id === 'string' ? item.message_id.trim() : '';
      if (itemId && visited.has(itemId)) continue;
      if (itemId) visited.add(itemId);

      totalCount += 1;
      const msgType = getItemMessageType(item);
      const nestedChildren =
        msgType === 'merge_forward' && itemId && depth < MAX_MERGE_FORWARD_DEPTH
          ? childrenByParent.get(itemId)
          : undefined;

      if (renderedCount >= maxItems) {
        truncatedByCount = true;
        if (nestedChildren) {
          visit(nestedChildren, depth + 1);
        }
        continue;
      }

      const sender = formatSenderLabel(item.sender) ?? '未知发送者';
      const indent = '  '.repeat(depth);
      const summary = nestedChildren
        ? '[嵌套合并转发]'
        : extractFeishuMessageSummary(item, { botIdentity: opts?.botIdentity, imagePlaceholder: '[图片]' }) ||
          `[feishu:${msgType}]`;
      const normalizedSummary = normalizeLineEndings(summary).trim();
      const formattedLines = normalizedSummary.split('\n');
      const firstLine = `${indent}- ${sender}: ${formattedLines[0] ?? ''}`;
      const restLines = formattedLines.slice(1).map((l) => `${indent}  ${l}`);
      const candidateBlock = [firstLine, ...restLines].join('\n');

      if (!truncatedByChars) {
        const remainingBudget = maxChars - usedChars;
        if (remainingBudget <= 0) {
          truncatedByChars = true;
        } else if (candidateBlock.length + 1 <= remainingBudget) {
          lines.push(candidateBlock);
          usedChars += candidateBlock.length + 1;
          renderedCount += 1;
        } else {
          if (lines.length === 0 || remainingBudget >= 32) {
            const clipped = sliceUnicodeSafe(candidateBlock, Math.max(16, remainingBudget - 1));
            lines.push(`${clipped}…`);
            usedChars = maxChars;
            renderedCount += 1;
          }
          truncatedByChars = true;
        }
      }

      if (nestedChildren) {
        visit(nestedChildren, depth + 1);
      }
    }
  };

  visit(topLevel, 0);
  if (lines.length === 0) return null;

  const header = `[合并转发消息（共 ${totalCount} 条）]`;
  const omitted = Math.max(0, totalCount - renderedCount);
  if (truncatedByCount || truncatedByChars) {
    const suffix =
      omitted > 0
        ? `…（已省略剩余 ${omitted} 条消息）`
        : '…（内容过长已截断）';
    return `${header}\n${lines.join('\n')}\n${suffix}`;
  }
  return `${header}\n${lines.join('\n')}`;
}

export function extractFeishuMergeForwardFromRawContent(
  rawContent: string,
  botIdentity?: FeishuBotIdentity,
): string | null {
  let contentObj: Record<string, unknown> | null = null;
  try {
    contentObj = asPlainRecord(JSON.parse(rawContent));
  } catch {
    return null;
  }
  if (!contentObj) return null;
  const rawItems = Array.isArray(contentObj.items)
    ? contentObj.items
    : Array.isArray(contentObj.messages)
      ? contentObj.messages
      : null;
  if (rawItems) {
    const items = rawItems
      .map((entry) => asPlainRecord(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== null) as FeishuApiMessageItem[];
    return formatFeishuMergeForwardSummary(items, undefined, { botIdentity });
  }
  return null;
}

export function formatFeishuQuotedContext(
  quoted: { messageId: string; senderLabel?: string; summary: string },
  opts?: { maxChars?: number },
): string {
  const maxChars = Math.max(40, opts?.maxChars ?? DEFAULT_QUOTED_CONTEXT_MAX_CHARS);
  const rawSummary = normalizeLineEndings(quoted.summary).trim();
  if (!rawSummary) return '';
  const clipped =
    rawSummary.length > maxChars
      ? `${sliceUnicodeSafe(rawSummary, maxChars).trimEnd()}…（引用内容过长已截断）`
      : rawSummary;
  const header = quoted.senderLabel
    ? `> [引用原消息]（${quoted.senderLabel}）:`
    : '> [引用原消息]:';
  const bodyLines = clipped.split('\n').map((line) => (line.length > 0 ? `> ${line}` : '>'));
  return `${header}\n${bodyLines.join('\n')}`;
}

export function prependQuotedContextToText(text: string, quotedBlock: string): string {
  const trimmedQuote = quotedBlock.trim();
  if (!trimmedQuote) return text;
  const trimmedText = text.trim();
  if (!trimmedText) return trimmedQuote;
  return `${trimmedQuote}\n\n${text}`;
}

export function extractFeishuMessageText(
  messageType: string,
  rawContent: string,
  mentions: unknown,
  botIdentity?: FeishuBotIdentity,
  inlineImages?: Map<string, ImAttachment>,
): string {
  if (messageType === 'merge_forward') {
    const expanded = extractFeishuMergeForwardFromRawContent(rawContent, botIdentity);
    if (expanded) return expanded;
    try {
      const contentObj = asPlainRecord(JSON.parse(rawContent));
      if (
        typeof contentObj?.text === 'string' &&
        contentObj.text.trim() &&
        contentObj.text.trim().toLowerCase() !== GENERIC_MERGE_FORWARD_TEXT
      ) {
        return `[合并转发消息] ${stripMentions(contentObj.text, mentions, botIdentity)}`;
      }
    } catch {
      const trimmed = rawContent.trim();
      if (trimmed && trimmed.toLowerCase() !== GENERIC_MERGE_FORWARD_TEXT) {
        return `[合并转发消息] ${stripMentions(trimmed, mentions, botIdentity)}`;
      }
    }
    return MERGE_FORWARD_UNEXPANDED_FALLBACK;
  }

  let text = '';
  try {
    const contentObj = JSON.parse(rawContent) as Record<string, unknown>;
    if (messageType === 'text' && typeof contentObj.text === 'string') {
      text = contentObj.text;
    } else if (messageType === 'post') {
      text = extractPostText(contentObj, botIdentity, inlineImages);
    } else if (messageType === 'interactive') {
      text = extractInteractiveCardText(contentObj) || '[feishu:interactive]';
    } else if (typeof contentObj.text === 'string') {
      text = contentObj.text;
    } else {
      text = `[feishu:${messageType}]`;
    }
  } catch {
    text = rawContent;
  }
  return stripMentions(text, mentions, botIdentity);
}

/**
 * Extracts only the user's own routing prose from a Feishu message, excluding attachment
 * filenames (`file_name`), inline media placeholders, synthetic `[feishu:<type>]` markers,
 * and forwarded chat bundles so attachment names like `compare-I43.png` never hijack routing.
 */
export function extractFeishuRoutingText(
  messageType: string,
  rawContent: string,
  mentions: unknown,
  botIdentity?: FeishuBotIdentity,
): string {
  if (
    messageType === 'merge_forward' ||
    messageType === 'image' ||
    messageType === 'file' ||
    messageType === 'audio' ||
    messageType === 'media' ||
    messageType === 'sticker'
  ) {
    return '';
  }
  let text = '';
  try {
    const contentObj = JSON.parse(rawContent) as Record<string, unknown>;
    if (messageType === 'text' && typeof contentObj.text === 'string') {
      text = contentObj.text;
    } else if (messageType === 'post') {
      text = extractPostText(contentObj, botIdentity, undefined, undefined, {
        omitMediaPlaceholders: true,
      });
    } else if (messageType === 'interactive') {
      text = extractInteractiveCardText(contentObj);
    } else if (typeof contentObj.text === 'string') {
      text = contentObj.text;
    }
  } catch {
    text = rawContent;
  }
  return stripMentions(text, mentions, botIdentity);
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

