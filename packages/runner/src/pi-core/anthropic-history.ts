// Tool-history pairing sanitizer, Anthropic message formatter, and strict invariant validator.

import type { ModelImageAttachment, ModelMessage } from './provider.ts';
import { isRawF3AssistantJson, normalizeToolCalls, parseF3AssistantContent } from './f3-view-hydration.ts';
import { readLocalImageSafely, type LocalImageReadOptions } from './local-image-reader.ts';

export interface NormalizedImageBlock { mimeType: string; base64?: string; dataUrl: string; }
export type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string } }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string };
export interface AnthropicMessage { role: 'user' | 'assistant'; content: string | AnthropicContentBlock[]; }
export interface AnthropicToolHistoryValidation { ok: boolean; violations: string[]; }

type MessageWithImageUrls = ModelMessage & { imageUrls?: unknown[] };
const DATA_URL_B64_RE = /^data:([^;,]+);base64,(.+)$/s;

function formatOrphanToolAsUserText(m: ModelMessage): string {
  const label = m.toolName ? `${m.toolName}${m.toolCallId ? ` (${m.toolCallId})` : ''}` : m.toolCallId || 'unknown';
  return `[orphan_tool_result:${label}]\n${m.content?.trim() ? m.content : '(empty tool output)'}`;
}

function normalizeMessage(m: ModelMessage): ModelMessage | null {
  const content = typeof m.content === 'string' ? m.content : '';
  if (m.role === 'assistant') {
    let text = content;
    let toolCalls = normalizeToolCalls(m.toolCalls);
    if (toolCalls.length === 0 || isRawF3AssistantJson(text)) {
      const parsedF3 = parseF3AssistantContent(text);
      if (parsedF3) { text = parsedF3.text; if (toolCalls.length === 0) toolCalls = parsedF3.toolCalls; }
    }
    return !text.trim() && toolCalls.length === 0 ? null : { role: 'assistant', content: text, ...(m.replay && text === content ? { replay: m.replay } : {}), ...(toolCalls.length > 0 ? { toolCalls } : {}) };
  }
  if (m.role === 'tool') {
    const toolCallId = typeof m.toolCallId === 'string' ? m.toolCallId.trim() : '';
    const toolName = typeof m.toolName === 'string' ? m.toolName.trim() : '';
    return { role: 'tool', content, ...(toolCallId ? { toolCallId } : {}), ...(toolName ? { toolName } : {}) };
  }
  if (m.role === 'system') return content.trim() ? { role: 'system', content } : null;
  const imageUrls = (m as MessageWithImageUrls).imageUrls;
  const hasImages = (Array.isArray(m.images) && m.images.length > 0) || (Array.isArray(m.attachments) && m.attachments.length > 0) || (Array.isArray(imageUrls) && imageUrls.length > 0);
  return !content.trim() && !hasImages ? null : { ...m, role: 'user', content };
}

/** Provider-agnostic tool-history sanitizer guaranteeing strict assistant(toolCalls) <-> tool(toolCallId) pairing. */
export function sanitizeToolHistory(messages: readonly ModelMessage[]): ModelMessage[] {
  const normalized = messages.map(normalizeMessage).filter((m): m is ModelMessage => m !== null);
  const out: ModelMessage[] = [];
  for (let i = 0; i < normalized.length; ) {
    const curr = normalized[i]!;
    if (curr.role === 'tool') { out.push({ role: 'user', content: formatOrphanToolAsUserText(curr) }); i += 1; continue; }
    if (curr.role === 'assistant' && curr.toolCalls?.length) {
      const declaredIds = new Set(curr.toolCalls.map((tc) => tc.callId));
      const matchedById = new Map<string, ModelMessage>();
      const orphans: ModelMessage[] = [];
      let j = i + 1;
      for (; j < normalized.length && normalized[j]!.role === 'tool'; j += 1) {
        const tm = normalized[j]!;
        const cid = tm.toolCallId ?? '';
        if (cid && declaredIds.has(cid) && !matchedById.has(cid)) matchedById.set(cid, tm);
        else orphans.push(tm);
      }
      const matchedCalls = curr.toolCalls.filter((tc) => matchedById.has(tc.callId));
      if (matchedCalls.length > 0) {
        out.push({ ...curr, toolCalls: matchedCalls });
        for (const tc of matchedCalls) out.push(matchedById.get(tc.callId)!);
      } else if (curr.content.trim()) {
        out.push({ role: 'assistant', content: curr.content });
      }
      for (const orphan of orphans) out.push({ role: 'user', content: formatOrphanToolAsUserText(orphan) });
      i = j;
      continue;
    }
    out.push(curr);
    i += 1;
  }
  return out;
}

function normalizeImageAttachment(att: ModelImageAttachment | undefined, requireImageType: boolean, opts?: LocalImageReadOptions): NormalizedImageBlock | null {
  if (!att) return null;
  const isImage = requireImageType
    ? att.type === 'image' || (att.kind === 'image' && !att.type)
    : (!att.type || att.type === 'image') && (!att.kind || att.kind === 'image');
  if (!isImage) return null;

  if (att.dataUrl?.startsWith('data:')) {
    const m = DATA_URL_B64_RE.exec(att.dataUrl);
    if (m) return { mimeType: m[1] || att.mimeType || 'image/png', base64: m[2], dataUrl: att.dataUrl };
  }
  const mimeType = att.mimeType || att.mime || 'image/png';
  if (att.base64) return { mimeType, base64: att.base64, dataUrl: `data:${mimeType};base64,${att.base64}` };
  if (att.dataUrl) return { mimeType, dataUrl: att.dataUrl };
  if (att.localPath) {
    // SECURITY REDLINE: all localPath reads MUST pass through fail-closed readLocalImageSafely().
    const loaded = readLocalImageSafely(att.localPath, opts);
    if (loaded) return { mimeType: loaded.mimeType, base64: loaded.base64, dataUrl: `data:${loaded.mimeType};base64,${loaded.base64}` };
  }
  return null;
}

function defaultExtractMessageImages(msg: ModelMessage, opts?: LocalImageReadOptions): NormalizedImageBlock[] {
  const out: NormalizedImageBlock[] = [];
  for (const [list, reqType] of [[msg.images, false], [msg.attachments, true]] as const) {
    if (!Array.isArray(list)) continue;
    for (const att of list) { const img = normalizeImageAttachment(att, reqType, opts); if (img) out.push(img); }
  }
  for (const rawUrl of Array.isArray((msg as MessageWithImageUrls).imageUrls) ? (msg as MessageWithImageUrls).imageUrls! : []) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) continue;
    const trimmed = rawUrl.trim();
    const m = DATA_URL_B64_RE.exec(trimmed);
    out.push(m ? { mimeType: m[1] || 'image/png', base64: m[2], dataUrl: trimmed } : { mimeType: 'image/png', dataUrl: trimmed });
  }
  return out;
}

/** Produces a self-consistent alternating user/assistant Anthropic Messages API `messages` array. */
export function sanitizeMessagesForAnthropic(
  messages: readonly ModelMessage[],
  extractImages?: ((msg: ModelMessage) => NormalizedImageBlock[]) | LocalImageReadOptions,
): AnthropicMessage[] {
  const imageExtractor = typeof extractImages === 'function' ? extractImages : (m: ModelMessage) => defaultExtractMessageImages(m, extractImages);
  const merged: Array<{ role: 'user' | 'assistant'; content: AnthropicContentBlock[] }> = [];

  const pushTurn = (role: 'user' | 'assistant', blocks: AnthropicContentBlock[]) => {
    if (blocks.length === 0) return;
    const prev = merged.at(-1);
    if (prev && prev.role === role) {
      if (role === 'user') {
        const combined = [...prev.content, ...blocks];
        prev.content = [
          ...combined.filter((b) => b.type === 'tool_result'),
          ...combined.filter((b) => b.type !== 'tool_result'),
        ];
      } else {
        prev.content = [...prev.content.filter((b) => b.type !== 'tool_use'), ...blocks];
      }
    } else {
      merged.push({ role, content: blocks });
    }
  };

  for (const m of sanitizeToolHistory(messages)) {
    if (m.role === 'system') continue;
    if (m.role === 'tool' && m.toolCallId) { pushTurn('user', [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }]); continue; }
    if (m.role === 'assistant') {
      const blocks: AnthropicContentBlock[] = [];
      if (m.content?.trim()) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: tc.callId, name: tc.tool, input: tc.args ?? {} });
      pushTurn('assistant', blocks);
      continue;
    }
    const blocks: AnthropicContentBlock[] = [];
    if (m.content?.trim()) blocks.push({ type: 'text', text: m.content });
    if (m.role === 'user') {
      for (const img of imageExtractor(m)) {
        blocks.push({ type: 'image', source: img.base64 ? { type: 'base64', media_type: img.mimeType, data: img.base64 } : { type: 'url', url: img.dataUrl } });
      }
    }
    pushTurn('user', blocks);
  }

  if (merged.length > 0 && merged[0]!.role !== 'user') merged.unshift({ role: 'user', content: [{ type: 'text', text: '(conversation resumed)' }] });
  if (merged.length === 0) merged.push({ role: 'user', content: [{ type: 'text', text: '(continue)' }] });
  return merged;
}

function toBlocks(content: string | readonly AnthropicContentBlock[]): AnthropicContentBlock[] {
  return typeof content === 'string' ? (content.length > 0 ? [{ type: 'text', text: content }] : []) : Array.isArray(content) ? [...content] : [];
}

/** Validates an Anthropic Messages API `messages` array against all strict tool-history invariants. */
export function validateAnthropicToolHistory(anthropicMessages: readonly AnthropicMessage[]): AnthropicToolHistoryValidation {
  if (!Array.isArray(anthropicMessages) || anthropicMessages.length === 0) return { ok: false, violations: ['messages array is empty'] };
  const violations: string[] = [];
  if (anthropicMessages[0]!.role !== 'user') violations.push(`messages[0] must have role "user", got "${anthropicMessages[0]!.role}"`);

  for (let i = 0; i < anthropicMessages.length; i += 1) {
    const msg = anthropicMessages[i]!;
    if (msg.role !== 'user' && msg.role !== 'assistant') { violations.push(`messages[${i}] has invalid role "${String(msg.role)}"`); continue; }
    if (i > 0 && anthropicMessages[i - 1]!.role === msg.role) violations.push(`messages[${i}] repeats role "${msg.role}" consecutively after messages[${i - 1}]`);
    const blocks = toBlocks(msg.content);
    if (blocks.length === 0) { violations.push(`messages[${i}] (${msg.role}) has empty content`); continue; }

    const isUser = msg.role === 'user';
    const seenIds = new Set<string>();
    const ids: string[] = [];
    let seenNonResult = false;
    for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
      const b = blocks[bIdx]!;
      if (isUser && b.type === 'tool_use') violations.push(`messages[${i}] (user) contains forbidden tool_use block`);
      else if (!isUser && b.type === 'tool_result') violations.push(`messages[${i}] (assistant) contains forbidden tool_result block`);
      else if (isUser && b.type === 'tool_result') {
        if (seenNonResult) violations.push(`messages[${i}] (user) has tool_result at block[${bIdx}] after non-tool_result block`);
        if (!b.tool_use_id || typeof b.tool_use_id !== 'string') violations.push(`messages[${i}] (user) has tool_result with empty tool_use_id`);
        else if (seenIds.has(b.tool_use_id)) violations.push(`messages[${i}] (user) has duplicate tool_result for "${b.tool_use_id}"`);
        else { seenIds.add(b.tool_use_id); ids.push(b.tool_use_id); }
      } else if (!isUser && b.type === 'tool_use') {
        if (!b.id || typeof b.id !== 'string') violations.push(`messages[${i}] (assistant) has tool_use with empty id`);
        else if (seenIds.has(b.id)) violations.push(`messages[${i}] (assistant) has duplicate tool_use id "${b.id}"`);
        else { seenIds.add(b.id); ids.push(b.id); }
      } else {
        if (isUser) seenNonResult = true;
        if (b.type === 'text') {
          if (typeof b.text !== 'string' || b.text.length === 0) violations.push(`messages[${i}] (${msg.role}) has empty text block at block[${bIdx}]`);
          else if (!isUser && isRawF3AssistantJson(b.text)) violations.push(`messages[${i}] (assistant) contains unparsed F3 raw assistant JSON`);
        }
      }
    }
    if (ids.length === 0) continue;
    const peerIdx = isUser ? i - 1 : i + 1;
    const peer = anthropicMessages[peerIdx];
    const expectedPeerRole = isUser ? 'assistant' : 'user';
    if (!peer || peer.role !== expectedPeerRole) {
      violations.push(isUser
        ? `messages[${i}] (user) has ${ids.length} tool_result(s) with no immediately preceding assistant message`
        : `messages[${i}] (assistant) has ${ids.length} dangling tool_use(s) (${ids.join(', ')}) with no following user message`);
    } else {
      const peerIds = new Set(toBlocks(peer.content).flatMap((b) => (isUser && b.type === 'tool_use' ? [b.id] : !isUser && b.type === 'tool_result' ? [b.tool_use_id] : [])));
      for (const id of ids) {
        if (!peerIds.has(id)) {
          violations.push(isUser
            ? `messages[${i}] (user) has orphan tool_result "${id}" not matching any tool_use in messages[${peerIdx}]`
            : `messages[${i}] (assistant) has dangling tool_use "${id}" missing tool_result in messages[${peerIdx}]`);
        }
      }
    }
  }
  return { ok: violations.length === 0, violations };
}
