import type { WireIssue } from '../../gateway/src/index.ts';
import {
  BACKTICK_FENCE_OPEN_RE,
  FENCE_CLOSE_RE,
  TILDE_FENCE_OPEN_RE,
  findBalancedBracketCloses,
  findDetailedProtectedSpans,
  findFencedCodeLines,
  findInlineCodeSpans,
  isBackslashEscaped,
  mapProtectedMarkdownProse as mapFeishuMarkdownProse,
  mapNonFencedLines,
  normalizeLineEndings,
} from '../../platform/src/markdown-spans.ts';
import type { FeishuInteractiveCard } from './types.ts';

const LARK_H1_TO_H3 = /^#{1,3} +/;
const LARK_HEADING = /^(#{1,6})( +)(\S[^\n]*)$/;
const LARK_SIBLING = /^#{4,5} +/;
const LARK_EMPTY_SIBLING = /^#{4,5} +\s*$/;
const ISSUE_REF_OPEN_Y = /(!)?\[\[(I\d+)(\||\]\])/y;
const DELIVERABLE_REF_OPEN_Y = /(!)?\[\[(deliverables\/[^|\]]+?)(\||\]\])/y;

export const FEISHU_POST_MAX_CHARS = 9000;
export const FEISHU_POST_MAX_BYTES = 27_000;
export const FEISHU_CARD_MAX_BYTES = 29_000;
export const FEISHU_CARD_V2_TABLE_MAX_BYTES = 28_000;
const FEISHU_CARD_TITLE_MAX_CHARS = 120;
const CARD_TRUNCATION_SUFFIX = '\n...(已截断)';
const INLINE_CARD_TRUNCATION_SUFFIX = '...(已截断)';

export function clipUtf8ByBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && lo < text.length) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return { text: text.slice(0, lo), truncated: true };
}

interface MutableCardTextSlot {
  get: () => string;
  set: (next: string) => void;
  multiline: boolean;
}

function collectMutableCardTextSlots(node: unknown, out: MutableCardTextSlot[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectMutableCardTextSlots(item, out);
    return;
  }
  const rec = node as Record<string, unknown>;
  const tag = typeof rec.tag === 'string' ? rec.tag : '';
  if ((tag === 'markdown' || tag === 'lark_md' || tag === 'plain_text') && typeof rec.content === 'string') {
    out.push({
      get: () => (typeof rec.content === 'string' ? rec.content : ''),
      set: (next) => {
        rec.content = next;
      },
      multiline: tag !== 'plain_text',
    });
  }
  if (rec.text && typeof rec.text === 'object' && !Array.isArray(rec.text)) {
    collectMutableCardTextSlots(rec.text, out);
  }
  if (Array.isArray(rec.elements)) {
    collectMutableCardTextSlots(rec.elements, out);
  }
  if (rec.body && typeof rec.body === 'object' && !Array.isArray(rec.body)) {
    const bodyRec = rec.body as Record<string, unknown>;
    if (Array.isArray(bodyRec.elements)) {
      collectMutableCardTextSlots(bodyRec.elements, out);
    }
  }
}

/**
 * Guarantees that a Feishu interactive card object serializes below Feishu's 30KB (`maxBytes`,
 * default 29,000 UTF-8 bytes) payload ceiling by clipping oversized title/markdown/div text slots
 * instead of failing permanently with HTTP 400.
 */
export function enforceFeishuCardByteLimit(
  card: Record<string, unknown> | FeishuInteractiveCard,
  maxBytes = FEISHU_CARD_MAX_BYTES,
): { card: Record<string, unknown>; json: string; truncated: boolean } {
  const initialJson = JSON.stringify(card);
  if (Buffer.byteLength(initialJson, 'utf8') <= maxBytes) {
    return { card: card as Record<string, unknown>, json: initialJson, truncated: false };
  }

  const cloned = JSON.parse(initialJson) as Record<string, unknown>;
  const header = cloned.header && typeof cloned.header === 'object' && !Array.isArray(cloned.header)
    ? (cloned.header as Record<string, unknown>)
    : null;
  const headerTitle = header?.title && typeof header.title === 'object' && !Array.isArray(header.title)
    ? (header.title as Record<string, unknown>)
    : null;
  if (headerTitle && typeof headerTitle.content === 'string' && headerTitle.content.length > 160) {
    headerTitle.content = `${headerTitle.content.slice(0, 157)}...`;
  }

  let json = JSON.stringify(cloned);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
    return { card: cloned, json, truncated: true };
  }

  const slots: MutableCardTextSlot[] = [];
  collectMutableCardTextSlots(cloned.elements, slots);
  collectMutableCardTextSlots(cloned.body, slots);

  for (let pass = 0; pass < 16 && Buffer.byteLength(json, 'utf8') > maxBytes; pass += 1) {
    let longest: MutableCardTextSlot | null = null;
    let longestBytes = 0;
    for (const slot of slots) {
      const b = Buffer.byteLength(slot.get(), 'utf8');
      if (b > longestBytes) {
        longestBytes = b;
        longest = slot;
      }
    }
    if (!longest || longestBytes <= 48) break;
    const excess = Buffer.byteLength(json, 'utf8') - maxBytes;
    const suffix = longest.multiline ? CARD_TRUNCATION_SUFFIX : INLINE_CARD_TRUNCATION_SUFFIX;
    const suffixBytes = Buffer.byteLength(suffix, 'utf8') + 16;
    // Account for worst-case JSON escaping inflation by cutting at least `excess` bytes or 25% of the field.
    const targetBytes = Math.max(
      24,
      Math.min(longestBytes - suffixBytes - Math.max(excess, 32), Math.floor(longestBytes * 0.75)),
    );
    const clipped = clipUtf8ByBytes(longest.get(), targetBytes).text.trimEnd();
    longest.set(`${clipped}${suffix}`);
    json = JSON.stringify(cloned);
  }

  const dropExcessElements = (arr: unknown[]): void => {
    while (arr.length > 1 && Buffer.byteLength(json, 'utf8') > maxBytes) {
      arr.pop();
      json = JSON.stringify(cloned);
    }
  };
  if (Buffer.byteLength(json, 'utf8') > maxBytes) {
    if (Array.isArray(cloned.elements)) dropExcessElements(cloned.elements);
    if (cloned.body && typeof cloned.body === 'object' && !Array.isArray(cloned.body)) {
      const bodyElements = (cloned.body as Record<string, unknown>).elements;
      if (Array.isArray(bodyElements)) dropExcessElements(bodyElements);
    }
  }

  if (Buffer.byteLength(json, 'utf8') > maxBytes) {
    const fallbackCard: Record<string, unknown> = {
      config: { wide_screen_mode: true },
      ...(header ? { header } : {}),
      elements: [{ tag: 'markdown', content: '内容过长，已截断。请在控制台查看完整详情。' }],
    };
    json = JSON.stringify(fallbackCard);
    return { card: fallbackCard, json, truncated: true };
  }

  return { card: cloned, json, truncated: true };
}

export interface FeishuOwnerRequestCardContext {
  readonly requestRef?: string | null;
  readonly requestNum?: number | null;
  readonly senderId?: string | null;
  readonly summary?: string | null;
  readonly inboxSeq?: number | null;
}

const OWNER_FACING_ISSUE_STATUS_LABELS: Readonly<Record<string, string>> = {
  todo: '待办',
  open: '待办',
  doing: '进行中',
  in_progress: '进行中',
  implement: '进行中',
  blocked: '等待前置',
  parked: '已搁置',
  done: '已完成',
  cancelled: '已取消',
  not_planned: '已取消',
  closed: '已关闭',
};

const ROOT_ACTOR_ID_RE = /^(?:master|agent[\s_-]?1|root)$/i;
const DELEGATE_OR_DREAM_ACTOR_ID_RE =
  /^(?:[a-z][a-z0-9._-]*:)?(?:(?:w-)?del-[a-z0-9._-]+|dream-[a-z0-9._-]+(?:-c\d+)?)$/i;
const INTERNAL_ACTOR_ID_RE =
  /^(?:[a-z][a-z0-9._-]*:)?(?:(?:w-)?del-[a-z0-9._-]+|dream-[a-z0-9._-]+(?:-c\d+)?|(?:fork|agent|worker|proj|cmd|bg|subagent)[-_]?\w*|[a-z][a-z0-9._-]*)$/i;
const PAREN_ACTOR_SUFFIX_RE = /^(.+?)\s*[（(]\s*([^）)]+?)\s*[）)]$/;

export const FEISHU_MEDIA_GENERIC_FALLBACK = '附件暂无法直接读取，请重新发送标准格式图片或文件后再试。';
export const FEISHU_MEDIA_OVERSIZE_FALLBACK = '附件体积超出上限，请压缩或拆分后重新发送。';

export function formatFeishuMediaFallbackReason(errorCode: string | null | undefined): string {
  const code = (errorCode ?? '').trim().toUpperCase();
  if (code === 'FEISHU_MEDIA_TOO_LARGE' || code === 'FILE_TOO_LARGE' || code === 'MEDIA_TOO_LARGE') {
    return FEISHU_MEDIA_OVERSIZE_FALLBACK;
  }
  return FEISHU_MEDIA_GENERIC_FALLBACK;
}

function formatOwnerFacingIssueStatus(rawStatus: string | null | undefined): string {
  const trimmed = (rawStatus ?? '').trim();
  if (!trimmed) return '待处理';
  const norm = trimmed.toLowerCase();
  return OWNER_FACING_ISSUE_STATUS_LABELS[norm] ?? (/^[\x20-\x7e]+$/.test(trimmed) ? '进行中' : trimmed);
}

export function formatOwnerFacingSenderLabel(senderId: string | null | undefined): string | null {
  const trimmed = (senderId ?? '').trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'user' || lower === 'owner') return null;
  if (ROOT_ACTOR_ID_RE.test(trimmed)) return '助手';
  if (DELEGATE_OR_DREAM_ACTOR_ID_RE.test(trimmed)) return '后台助手';
  const parenMatch = PAREN_ACTOR_SUFFIX_RE.exec(trimmed);
  if (parenMatch) {
    const outer = parenMatch[1]!.trim();
    const inner = parenMatch[2]!.trim();
    if (ROOT_ACTOR_ID_RE.test(inner)) {
      return !outer || ROOT_ACTOR_ID_RE.test(outer) ? '助手' : outer.replace(/\bmaster\b/gi, '助手');
    }
    if (INTERNAL_ACTOR_ID_RE.test(inner)) {
      return !outer || INTERNAL_ACTOR_ID_RE.test(outer) ? '后台助手' : outer.replace(/\bmaster\b/gi, '助手');
    }
  }
  if (INTERNAL_ACTOR_ID_RE.test(trimmed)) return '后台助手';
  return trimmed.replace(/\bmaster\b/gi, '助手');
}

export function buildIssueReminderCard(
  issue: WireIssue,
  consoleBaseUrl?: string | null,
  ownerRequest?: FeishuOwnerRequestCardContext | null,
): FeishuInteractiveCard {
  const template = issue.priority <= 0 ? 'red' : issue.priority === 1 ? 'orange' : 'blue';
  const reqRef =
    ownerRequest?.requestRef?.trim() ||
    (typeof ownerRequest?.requestNum === 'number' && Number.isFinite(ownerRequest.requestNum) && ownerRequest.requestNum > 0
      ? `Q${Math.trunc(ownerRequest.requestNum)}`
      : '');
  const reqSummary = ownerRequest?.summary?.trim() || '';
  const bodyPreview = reqSummary || (issue.body ?? '').trim();
  const clippedBody = bodyPreview.length > 400 ? `${bodyPreview.slice(0, 400)}...` : bodyPreview;

  const metaParts = [
    `**工单**：${issue.id}`,
    `**优先级**：P${issue.priority}`,
    `**状态**：${formatOwnerFacingIssueStatus(issue.status)}`,
  ];
  if (reqRef) metaParts.push(`**请求**：${reqRef}`);
  const senderLabel = formatOwnerFacingSenderLabel(ownerRequest?.senderId);
  if (senderLabel) metaParts.push(`**提问方**：${senderLabel}`);

  const elements: Array<Record<string, unknown>> = [
    { tag: 'div', text: { tag: 'lark_md', content: metaParts.join('  |  ') } },
  ];
  if (clippedBody) {
    elements.push({ tag: 'div', text: { tag: 'lark_md', content: clippedBody } });
  }

  const cleanBase = consoleBaseUrl?.trim().replace(/\/+$/, '');
  if (cleanBase) {
    const htmlEmbed = /!?(?:\[\[)(deliverables\/[^|\]\s]+)(?:\|[^\]]*)?\]\]/.exec(bodyPreview)?.[1];
    const deliverablePath = htmlEmbed ? normalizeSafeRelativeDeliverablePath(htmlEmbed) : null;
    const deliverableUrl = deliverablePath && /\.html?$/i.test(deliverablePath)
      ? buildConsoleDeliverableUrl(cleanBase, deliverablePath)
      : null;
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '在控制台查看工单' },
          type: 'primary',
          url: `${cleanBase}/issue/${encodeURIComponent(issue.id)}`,
        },
        ...(deliverableUrl ? [{
          tag: 'button',
          text: { tag: 'plain_text', content: '直接打开交互报告' },
          type: 'default',
          url: deliverableUrl,
        }] : []),
      ],
    });
  }
  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: `直接引用本卡片回复，或发送「${issue.id}: 回复内容」即可写入工单并清空待回复`,
      },
    ],
  });

  const titlePrefix = reqRef ? `[待你拍板 ${reqRef}]` : '[待你拍板]';

  const rawTitle = (issue.title ?? '').trim();
  const clippedTitle =
    rawTitle.length > FEISHU_CARD_TITLE_MAX_CHARS
      ? `${rawTitle.slice(0, FEISHU_CARD_TITLE_MAX_CHARS)}...`
      : rawTitle;

  const rawCard: FeishuInteractiveCard = {
    config: { wide_screen_mode: true, enable_forward: true },
    header: {
      template,
      title: { tag: 'plain_text', content: `${titlePrefix} ${issue.id} ${clippedTitle}` },
    },
    elements,
  };
  return enforceFeishuCardByteLimit(rawCard, FEISHU_CARD_MAX_BYTES).card as unknown as FeishuInteractiveCard;
}

function hasPositionInRange(sortedPositions: readonly number[], start: number, end: number): boolean {
  let lo = 0, hi = sortedPositions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedPositions[mid]! < start) lo = mid + 1;
    else hi = mid;
  }
  return lo < sortedPositions.length && sortedPositions[lo]! < end;
}

function replaceIssueRefsInLine(
  line: string,
  replacer: (match: string, bang: boolean, issueId: string, rawAlias: string | undefined) => string,
): string {
  const spans = findDetailedProtectedSpans(line, true);
  const skipForBrackets: Array<[number, number]> = [];
  const linkStarts: number[] = [];
  for (const s of spans) {
    if (s.kind === 'code' || s.kind === 'link') skipForBrackets.push([s.start, s.end]);
    if (s.kind === 'link') linkStarts.push(s.start);
  }
  const { doubleClose } = findBalancedBracketCloses(line, skipForBrackets);

  let out = '', pos = 0, spanIdx = 0;
  while (pos < line.length) {
    while (spanIdx < spans.length && spans[spanIdx]!.end <= pos) spanIdx += 1;
    const curSpan = spanIdx < spans.length ? spans[spanIdx]! : null;
    if (curSpan && pos >= curSpan.start) {
      out += line.slice(pos, curSpan.end);
      pos = curSpan.end;
      continue;
    }
    const ch = line[pos];
    if (ch !== '!' && ch !== '[') {
      const limit = curSpan ? curSpan.start : line.length;
      let next = pos + 1;
      while (next < limit && line[next] !== '!' && line[next] !== '[') next += 1;
      out += line.slice(pos, next);
      pos = next;
      continue;
    }
    ISSUE_REF_OPEN_Y.lastIndex = pos;
    const openMatch = ISSUE_REF_OPEN_Y.exec(line);
    if (!openMatch) { out += ch; pos += 1; continue; }
    const bang = Boolean(openMatch[1]);
    const issueId = openMatch[2]!;
    const delim = openMatch[3]!;
    const prefixEnd = pos + openMatch[0].length;
    if (curSpan && prefixEnd > curSpan.start) { out += ch; pos += 1; continue; }
    if (delim === ']]') {
      out += replacer(openMatch[0], bang, issueId, undefined);
      pos = prefixEnd;
      continue;
    }
    const openBracketPos = bang ? pos + 1 : pos;
    const closePos = doubleClose.get(openBracketPos);
    if (
      closePos !== undefined &&
      closePos >= prefixEnd &&
      (linkStarts.length === 0 || !hasPositionInRange(linkStarts, prefixEnd, closePos))
    ) {
      out += replacer(line.slice(pos, closePos + 2), bang, issueId, line.slice(prefixEnd, closePos));
      const newPos = closePos + 2;
      pos = newPos;
      while (
        spanIdx < spans.length &&
        (spans[spanIdx]!.end <= newPos ||
          (spans[spanIdx]!.kind !== 'code' && spans[spanIdx]!.start < newPos))
      ) {
        spanIdx += 1;
      }
    } else {
      out += openMatch[0];
      pos = prefixEnd;
    }
  }
  return out;
}

function formatIssueRefLabel(issueId: string, rawAlias?: string): string {
  const alias = rawAlias?.trim() ?? '';
  if (!alias) return issueId;
  if (alias === issueId || (alias.startsWith(issueId) && /^[\s:：·\-—/]/.test(alias.slice(issueId.length)))) {
    return alias;
  }
  return `${issueId} ${alias}`;
}

function escapeMarkdownLinkLabel(label: string): string {
  const codeSpans = findInlineCodeSpans(label);
  if (codeSpans.length === 0) return label.replace(/([[\]])/g, '\\$1');
  let out = '', last = 0;
  for (const [start, end] of codeSpans) {
    if (start > last) out += label.slice(last, start).replace(/([[\]])/g, '\\$1');
    out += label.slice(start, end);
    last = end;
  }
  return last < label.length ? out + label.slice(last).replace(/([[\]])/g, '\\$1') : out;
}

function stripBrokenIssueEmbedBangInLine(line: string, issueUrlPrefix: string): string {
  const needle = `](${issueUrlPrefix}I`;
  if (!line.includes('![') || !line.includes(needle)) return line;
  const codeSpans = findInlineCodeSpans(line);
  const removeIndices: number[] = [];
  let searchFrom = 0, floor = 0, fwdCodeIdx = 0;
  while (searchFrom < line.length) {
    const closeBracketPos = line.indexOf(needle, searchFrom);
    if (closeBracketPos === -1) break;
    let digitEnd = closeBracketPos + needle.length;
    while (digitEnd < line.length && line.charCodeAt(digitEnd) >= 48 && line.charCodeAt(digitEnd) <= 57) digitEnd += 1;
    if (digitEnd === closeBracketPos + needle.length || digitEnd >= line.length || line[digitEnd] !== ')') {
      searchFrom = closeBracketPos + 2;
      continue;
    }
    while (fwdCodeIdx < codeSpans.length && codeSpans[fwdCodeIdx]![1] <= closeBracketPos) fwdCodeIdx += 1;
    if (fwdCodeIdx < codeSpans.length && closeBracketPos >= codeSpans[fwdCodeIdx]![0]) {
      searchFrom = codeSpans[fwdCodeIdx]![1];
      continue;
    }
    let depth = 1, pos = closeBracketPos - 1, cIdx = fwdCodeIdx - 1;
    while (pos >= floor && depth > 0) {
      while (cIdx >= 0 && codeSpans[cIdx]![1] - 1 > pos) cIdx -= 1;
      if (cIdx >= 0 && pos >= codeSpans[cIdx]![0] && pos < codeSpans[cIdx]![1]) {
        pos = codeSpans[cIdx]![0] - 1; cIdx -= 1; continue;
      }
      const ch = line[pos];
      if (ch === ']' && !isBackslashEscaped(line, pos)) depth += 1;
      else if (ch === '[' && !isBackslashEscaped(line, pos) && --depth === 0) {
        const bangPos = pos - 1;
        if (bangPos >= floor && line[bangPos] === '!' && !isBackslashEscaped(line, bangPos)) {
          while (cIdx >= 0 && codeSpans[cIdx]![1] - 1 > bangPos) cIdx -= 1;
          if (!(cIdx >= 0 && bangPos >= codeSpans[cIdx]![0] && bangPos < codeSpans[cIdx]![1])) {
            removeIndices.push(bangPos);
          }
        }
        break;
      }
      pos -= 1;
    }
    floor = digitEnd + 1;
    searchFrom = digitEnd + 1;
  }
  if (removeIndices.length === 0) return line;
  let out = '', last = 0;
  for (const idx of removeIndices) { out += line.slice(last, idx); last = idx + 1; }
  return out + line.slice(last);
}

function normalizeSafeRelativeDeliverablePath(rawPath: string): string | null {
  const clean = rawPath.split(/[?#]/)[0]?.trim() ?? '';
  if (!clean.startsWith('deliverables/') || clean.length <= 'deliverables/'.length || clean.length > 512) {
    return null;
  }
  if (/[\x00-\x1f\x7f\\]/.test(clean)) return null;
  const segs = clean.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  return clean;
}

function buildConsoleDeliverableUrl(cleanBase: string, relDelivPath: string): string {
  const encoded = encodeURIComponent(relDelivPath);
  const seg1 = relDelivPath.split('/')[1] ?? '';
  if (/\.html?$/i.test(relDelivPath)) {
    const issueQuery = /^I\d+$/.test(seg1) ? `&issueId=${encodeURIComponent(seg1)}` : '';
    return `${cleanBase}/api/deliverables/${encoded}/1/page?standalone=1${issueQuery}`;
  }
  if (/\.(?:md|markdown)$/i.test(relDelivPath)) {
    const targetQuery = /^I\d+$/.test(seg1)
      ? `&issue=${encodeURIComponent(seg1)}`
      : `&ref=${encoded}`;
    return `${cleanBase}/artifacts?path=${encoded}${targetQuery}`;
  }
  return `${cleanBase}/api/deliverables/${encoded}/1/raw`;
}

function linkifyRelativeDeliverablesInLine(line: string, cleanBase: string): string {
  if (!line.includes('](/api/deliverables/') && !line.includes('](deliverables/')) {
    return line;
  }
  const spans = findDetailedProtectedSpans(line, true);
  let out = '';
  let last = 0;
  for (const s of spans) {
    if (s.kind !== 'link') continue;
    const spanText = line.slice(s.start, s.end);
    const closeBracket = spanText.lastIndexOf('](');
    if (closeBracket < 1 || !spanText.endsWith(')')) continue;
    const isBang = spanText.startsWith('![');
    const rawLabel = spanText.slice(isBang ? 2 : 1, closeBracket);
    const rawTarget = spanText.slice(closeBracket + 2, -1).trim();
    let fullUrl: string | null = null;
    if (rawTarget.startsWith('/api/deliverables/') && !/[\s\x00-\x1f\x7f]/.test(rawTarget)) {
      fullUrl = `${cleanBase}${rawTarget}`;
    } else if (rawTarget.startsWith('deliverables/')) {
      const safeRel = normalizeSafeRelativeDeliverablePath(rawTarget);
      if (safeRel) fullUrl = buildConsoleDeliverableUrl(cleanBase, safeRel);
    }
    if (!fullUrl) continue;
    out += line.slice(last, s.start);
    const fallbackLabel = rawTarget.split('/').filter(Boolean).pop() || '查看交付物';
    out += `[${rawLabel || escapeMarkdownLinkLabel(fallbackLabel)}](${fullUrl})`;
    last = s.end;
  }
  return last === 0 ? line : out + line.slice(last);
}

function replaceDeliverableWikiRefsInLine(line: string, cleanBase: string): string {
  if (!line.includes('[[deliverables/')) return line;
  const spans = findDetailedProtectedSpans(line, true);
  const skipForBrackets: Array<[number, number]> = [];
  const linkStarts: number[] = [];
  for (const s of spans) {
    if (s.kind === 'code' || s.kind === 'link') skipForBrackets.push([s.start, s.end]);
    if (s.kind === 'link') linkStarts.push(s.start);
  }
  const { doubleClose } = findBalancedBracketCloses(line, skipForBrackets);

  let out = '';
  let pos = 0;
  let spanIdx = 0;
  while (pos < line.length) {
    while (spanIdx < spans.length && spans[spanIdx]!.end <= pos) spanIdx += 1;
    const curSpan = spanIdx < spans.length ? spans[spanIdx]! : null;
    if (curSpan && pos >= curSpan.start) {
      out += line.slice(pos, curSpan.end);
      pos = curSpan.end;
      continue;
    }
    const ch = line[pos];
    if (ch !== '!' && ch !== '[') {
      const limit = curSpan ? curSpan.start : line.length;
      let next = pos + 1;
      while (next < limit && line[next] !== '!' && line[next] !== '[') next += 1;
      out += line.slice(pos, next);
      pos = next;
      continue;
    }
    DELIVERABLE_REF_OPEN_Y.lastIndex = pos;
    const openMatch = DELIVERABLE_REF_OPEN_Y.exec(line);
    if (!openMatch) {
      out += ch;
      pos += 1;
      continue;
    }
    const bang = Boolean(openMatch[1]);
    const rawRel = openMatch[2]!;
    const delim = openMatch[3]!;
    const prefixEnd = pos + openMatch[0].length;
    const safeRel = normalizeSafeRelativeDeliverablePath(rawRel);
    if (!safeRel || (curSpan && prefixEnd > curSpan.start)) {
      out += ch;
      pos += 1;
      continue;
    }
    const targetUrl = buildConsoleDeliverableUrl(cleanBase, safeRel);
    const defaultLabel = safeRel.split('/').pop() || safeRel;
    if (delim === ']]') {
      out += `[${escapeMarkdownLinkLabel(defaultLabel)}](${targetUrl})`;
      pos = prefixEnd;
      continue;
    }
    const openBracketPos = bang ? pos + 1 : pos;
    const closePos = doubleClose.get(openBracketPos);
    if (
      closePos !== undefined &&
      closePos >= prefixEnd &&
      (linkStarts.length === 0 || !hasPositionInRange(linkStarts, prefixEnd, closePos))
    ) {
      const alias = line.slice(prefixEnd, closePos).trim();
      const label = escapeMarkdownLinkLabel(alias || defaultLabel);
      out += `[${label}](${targetUrl})`;
      const newPos = closePos + 2;
      pos = newPos;
      while (
        spanIdx < spans.length &&
        (spans[spanIdx]!.end <= newPos ||
          (spans[spanIdx]!.kind !== 'code' && spans[spanIdx]!.start < newPos))
      ) {
        spanIdx += 1;
      }
    } else {
      out += openMatch[0];
      pos = prefixEnd;
    }
  }
  return out;
}

/**
 * Convert prose `[[Ixxxx]]`, `![[Ixxxx]]`, `![[Ixxxx|title]]`, `(!)?[[deliverables/...]]`,
 * and relative deliverable links into clickable Console links when `consoleBaseUrl` is non-empty,
 * or human-readable plain issue references for `![[Ixxxx]]` embeds when `consoleBaseUrl` is unset,
 * leaving fenced code blocks, inline code spans, URLs, and existing external Markdown links untouched.
 */
export function linkifyFeishuIssueRefs(
  text: string,
  consoleBaseUrl?: string | null,
): string {
  const normalized = normalizeLineEndings(text);
  const cleanBase = consoleBaseUrl?.trim().replace(/\/+$/, '');
  if (!cleanBase) {
    if (!/!\[\[I\d+/.test(normalized)) return normalized;
    return mapNonFencedLines(normalized, (line) =>
      replaceIssueRefsInLine(line, (match, bang, issueId, rawAlias) =>
        bang ? formatIssueRefLabel(issueId, rawAlias) : match,
      ),
    );
  }
  let out = normalized;
  const issueUrlPrefix = `${cleanBase}/issue/`;
  if (out.includes('![') && out.includes(`](${issueUrlPrefix}I`)) {
    out = mapNonFencedLines(out, (line) => stripBrokenIssueEmbedBangInLine(line, issueUrlPrefix));
  }
  if (
    out.includes('[[deliverables/') ||
    out.includes('](/api/deliverables/') ||
    out.includes('](deliverables/')
  ) {
    out = mapNonFencedLines(out, (line) =>
      replaceDeliverableWikiRefsInLine(linkifyRelativeDeliverablesInLine(line, cleanBase), cleanBase),
    );
  }
  if (!/\[\[I\d+/.test(out)) return out;
  return mapNonFencedLines(out, (line) =>
    replaceIssueRefsInLine(line, (_match, _bang, issueId, rawAlias) => {
      const label = escapeMarkdownLinkLabel(formatIssueRefLabel(issueId, rawAlias));
      return `[${label}](${issueUrlPrefix}${encodeURIComponent(issueId)})`;
    }),
  );
}

/**
 * Replace single ASCII tildes in numeric ranges (`10~20`) with full-width `～` in Markdown prose.
 * Matches legacy `literalTildes`: Feishu's `md` renderer treats paired single `~` across two
 * numeric ranges as strikethrough formatting.
 */
export function literalTildes(text: string): string {
  const normalized = normalizeLineEndings(text);
  return /\d[ \t]*~[ \t]*\d/.test(normalized)
    ? mapFeishuMarkdownProse(normalized, (prose) => prose.replace(/(\d[ \t]*)~(?=[ \t]*\d)/g, '$1～'))
    : normalized;
}

/**
 * Normalize Markdown for Feishu `post` (`tag: "md"`), matching legacy `lark-cli --markdown`:
 * demotes `#` -> `####` and `##`..`######` -> `#####` when any H1-H3 heading is present,
 * preserves fenced code blocks verbatim, and collapses runs of 3+ newlines outside fences.
 */
export function larkMarkdown(text: string): string {
  const lines = normalizeLineEndings(text).split('\n');
  const fenced = findFencedCodeLines(lines);
  const demote = lines.some((line, i) => !fenced[i] && LARK_H1_TO_H3.test(line));
  const out: Array<{ line: string; fenced: boolean }> = [];
  let run = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fenced[i]) { out.push({ line, fenced: true }); run = 0; continue; }
    const heading = LARK_HEADING.exec(line);
    const shown = heading === null || !demote
      ? line
      : `${'#'.repeat(heading[1]!.length === 1 ? 4 : 5)}${heading[2]}${heading[3]}`;
    if (LARK_SIBLING.test(shown)) {
      if (run % 2 === 1) out.push({ line: '', fenced: false });
      run = LARK_EMPTY_SIBLING.test(shown) ? 0 : run + 1;
    } else if (line !== '') {
      run = 0;
    }
    out.push({ line: shown, fenced: false });
  }
  const collapsed: string[] = [];
  let idx = 0;
  while (idx < out.length) {
    if (out[idx]!.fenced || out[idx]!.line !== '') { collapsed.push(out[idx]!.line); idx += 1; continue; }
    const runStart = idx;
    while (idx < out.length && !out[idx]!.fenced && out[idx]!.line === '') idx += 1;
    const runLen = idx - runStart;
    const maxKeep = runStart === 0 && idx === out.length ? Math.min(runLen, 3) : runStart === 0 || idx === out.length ? Math.min(runLen, 2) : 1;
    for (let k = 0; k < maxKeep; k += 1) collapsed.push('');
  }
  return collapsed.join('\n');
}

export function measureFeishuPostJsonBytes(markdownChunk: string): number {
  return Buffer.byteLength(
    JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: markdownChunk }]] } }),
    'utf8',
  );
}

export function buildFeishuMarkdownCardV2Content(markdown: string): string {
  return JSON.stringify({
    schema: '2.0',
    config: { wide_screen_mode: true },
    body: {
      elements: [{ tag: 'markdown', content: markdown }],
    },
  });
}

export function measureFeishuCardV2JsonBytes(markdownChunk: string): number {
  return Buffer.byteLength(buildFeishuMarkdownCardV2Content(markdownChunk), 'utf8');
}

export function parseGfmPipeRowCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('|')) return null;
  if (BACKTICK_FENCE_OPEN_RE.test(line) || TILDE_FENCE_OPEN_RE.test(line)) return null;
  const codeSpans = findInlineCodeSpans(line);
  const pipeIndices: number[] = [];
  let cIdx = 0;
  for (let i = 0; i < line.length; i += 1) {
    while (cIdx < codeSpans.length && codeSpans[cIdx]![1] <= i) cIdx += 1;
    if (cIdx < codeSpans.length && i >= codeSpans[cIdx]![0]) continue;
    if (line[i] === '|' && !isBackslashEscaped(line, i)) {
      pipeIndices.push(i);
    }
  }
  if (pipeIndices.length === 0) return null;
  const segments: string[] = [];
  let start = 0;
  for (const idx of pipeIndices) {
    segments.push(line.slice(start, idx));
    start = idx + 1;
  }
  segments.push(line.slice(start));
  if (segments.length >= 2 && segments[0]!.trim() === '') segments.shift();
  if (segments.length >= 2 && segments[segments.length - 1]!.trim() === '') segments.pop();
  if (segments.length === 0) return null;
  if (segments.length === 1 && pipeIndices.length < 2) return null;
  return segments.map((s) => s.trim().replace(/\\\|/g, '|'));
}

export function isGfmDelimiterRow(line: string, expectedCols?: number): boolean {
  const cells = parseGfmPipeRowCells(line);
  if (!cells || cells.length === 0) return false;
  if (expectedCols !== undefined && cells.length !== expectedCols) return false;
  return cells.every((c) => /^:?-+:?$/.test(c));
}

export function hasGfmPipeTable(markdown: string): boolean {
  const normalized = normalizeLineEndings(markdown);
  if (!normalized.includes('|') || !normalized.includes('-')) return false;
  const lines = normalized.split('\n');
  const fenced = findFencedCodeLines(lines);
  for (let i = 0; i + 1 < lines.length; i += 1) {
    if (fenced[i] || fenced[i + 1]) continue;
    const headerCells = parseGfmPipeRowCells(lines[i]!);
    if (!headerCells) continue;
    if (isGfmDelimiterRow(lines[i + 1]!, headerCells.length)) {
      return true;
    }
  }
  return false;
}

function visualCellWidth(cell: string): number {
  let width = 0;
  for (const ch of cell) {
    const cp = ch.codePointAt(0) ?? 0;
    width +=
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff01 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6)
        ? 2
        : 1;
  }
  return width;
}

/**
 * Converts GFM pipe tables outside code fences into aligned monospace fenced code blocks
 * when falling back to Feishu `post` (`tag: "md"`), which does not render pipe tables natively.
 */
export function renderGfmTablesForFeishuPost(markdown: string): string {
  const normalized = normalizeLineEndings(markdown);
  if (!hasGfmPipeTable(normalized)) return normalized;
  const lines = normalized.split('\n');
  const fenced = findFencedCodeLines(lines);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (fenced[i]) {
      out.push(lines[i]!);
      i += 1;
      continue;
    }
    const headerCells = i + 1 < lines.length && !fenced[i + 1] ? parseGfmPipeRowCells(lines[i]!) : null;
    if (headerCells && isGfmDelimiterRow(lines[i + 1]!, headerCells.length)) {
      const colCount = headerCells.length;
      const rows: string[][] = [headerCells];
      i += 2;
      while (i < lines.length && !fenced[i]) {
        const rowCells = parseGfmPipeRowCells(lines[i]!);
        if (!rowCells || isGfmDelimiterRow(lines[i]!)) break;
        const normalizedRow = Array.from({ length: colCount }, (_, colIdx) => rowCells[colIdx] ?? '');
        rows.push(normalizedRow);
        i += 1;
      }
      const widths = Array.from({ length: colCount }, (_, colIdx) =>
        Math.min(
          48,
          Math.max(3, ...rows.map((r) => visualCellWidth(r[colIdx] ?? ''))),
        ),
      );
      const formatRow = (row: string[]) =>
        `| ${row
          .map((cell, colIdx) => {
            const pad = Math.max(0, widths[colIdx]! - visualCellWidth(cell));
            return `${cell}${' '.repeat(pad)}`;
          })
          .join(' | ')} |`;
      const sepLine = `|-${widths.map((w) => '-'.repeat(w)).join('-|-')}-|`;
      out.push('```text');
      out.push(formatRow(rows[0]!));
      out.push(sepLine);
      for (let r = 1; r < rows.length; r += 1) {
        out.push(formatRow(rows[r]!));
      }
      out.push('```');
      continue;
    }
    out.push(lines[i]!);
    i += 1;
  }
  return out.join('\n');
}

function measureMarkdownBudgetBytes(text: string, maxBytes: number): number {
  return maxBytes >= 256 ? measureFeishuPostJsonBytes(text) : Buffer.byteLength(text, 'utf8');
}

function cutMarkdownAt(
  text: string,
  maxChars: number,
  maxBytes: number,
  measureBytes: (candidate: string) => number = (candidate) => measureMarkdownBudgetBytes(candidate, maxBytes),
): number {
  let limit = Math.min(text.length, maxChars);
  while (limit > 1 && measureBytes(text.slice(0, limit)) > maxBytes) {
    limit = Math.max(1, Math.floor(limit * 0.9));
  }
  if (limit > 1 && limit < text.length) {
    const code = text.charCodeAt(limit - 1);
    if (code >= 0xd800 && code <= 0xdbff) limit -= 1;
  }
  let minBreak = Math.floor(limit / 2);
  // A leading fence (original or reopened) needs body text in the same chunk.
  const firstBreak = text.slice(0, limit + 1).indexOf('\n');
  if (firstBreak >= minBreak) {
    const firstLine = text.slice(0, firstBreak);
    if (BACKTICK_FENCE_OPEN_RE.test(firstLine) || TILDE_FENCE_OPEN_RE.test(firstLine)) {
      minBreak = firstBreak + 1;
    }
  }
  const paraBreak = text.lastIndexOf('\n\n', limit);
  if (paraBreak >= minBreak) return paraBreak;
  const lineBreak = text.lastIndexOf('\n', limit);
  return lineBreak >= minBreak ? lineBreak : limit;
}

function detectTrailingOpenGfmTableHeader(piece: string): string | null {
  const lines = piece.split('\n');
  const fenced = findFencedCodeLines(lines);
  if (lines.length < 2 || fenced[lines.length - 1]) return null;
  let tableStart = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (fenced[i]) break;
    const cells = parseGfmPipeRowCells(lines[i]!);
    if (!cells) break;
    if (i >= 1 && !fenced[i - 1]) {
      const prevHeader = parseGfmPipeRowCells(lines[i - 1]!);
      if (prevHeader && isGfmDelimiterRow(lines[i]!, prevHeader.length)) {
        tableStart = i - 1;
        break;
      }
    }
  }
  if (tableStart < 0) return null;
  return `${lines[tableStart]!}\n${lines[tableStart + 1]!}`;
}

function splitFeishuMarkdownWithBudget(
  text: string,
  maxChars: number,
  maxBytes: number,
  measureBytes: (candidate: string) => number,
): string[] {
  const normalized = normalizeLineEndings(text);
  if (normalized.length <= maxChars && measureBytes(normalized) <= maxBytes) {
    return [normalized];
  }
  const chunks: string[] = [];
  let rest = normalized;
  let continuation: { header: string; marker: string; kind: 'fence' | 'table' } | null = null;
  const reserveBytes = maxBytes >= 256 ? Math.max(64, maxBytes - 64) : Math.max(64, maxBytes - 20);
  while (rest.length > 0) {
    const prefix: string = continuation ? `${continuation.header}\n` : '';
    const candidate = prefix + rest;
    if (candidate.length <= maxChars && measureBytes(candidate) <= maxBytes) {
      chunks.push(candidate);
      break;
    }
    let cut = cutMarkdownAt(candidate, Math.max(16, maxChars - 12), reserveBytes, measureBytes);
    if (continuation && cut <= prefix.length) {
      // The repeated header exhausted the budget. Retry without consuming source text.
      if (continuation.kind === 'table' || continuation.header === continuation.marker) continuation = null;
      else continuation.header = continuation.marker;
      continue;
    }
    // Avoid slicing right between a GFM table header line and its delimiter line.
    if (!continuation || continuation.kind !== 'fence') {
      const preLastNl = candidate.lastIndexOf('\n', cut - 1);
      const lastLineStart = preLastNl === -1 ? 0 : preLastNl + 1;
      if (lastLineStart >= Math.floor(cut / 2) && lastLineStart > prefix.length) {
        const trailingLine = candidate.slice(lastLineStart, cut);
        const afterCut = candidate.slice(cut).replace(/^\n/, '');
        const nextNl = afterCut.indexOf('\n');
        const nextLine = nextNl === -1 ? afterCut : afterCut.slice(0, nextNl);
        const headerCells = parseGfmPipeRowCells(trailingLine);
        if (headerCells && isGfmDelimiterRow(nextLine, headerCells.length)) {
          cut = lastLineStart - 1;
        }
      }
    }
    let piece = candidate.slice(0, cut);
    rest = rest.slice(cut - prefix.length);
    if (rest.startsWith('\n\n')) rest = rest.slice(2);
    else if (rest.startsWith('\n')) rest = rest.slice(1);
    let openFence: { header: string; char: '`' | '~'; len: number } | null = null;
    for (const line of piece.split('\n')) {
      if (openFence === null) {
        const m = BACKTICK_FENCE_OPEN_RE.exec(line) ?? TILDE_FENCE_OPEN_RE.exec(line);
        if (m) openFence = { header: line.trimEnd(), char: m[1]![0] as '`' | '~', len: m[1]!.length };
      } else {
        const closeM = FENCE_CLOSE_RE.exec(line);
        if (closeM && closeM[1]![0] === openFence.char && closeM[1]!.length >= openFence.len) openFence = null;
      }
    }
    if (openFence !== null && rest.length > 0) {
      const marker = openFence.char.repeat(openFence.len);
      piece = `${piece}\n${marker}`;
      continuation = { header: openFence.header, marker, kind: 'fence' };
    } else if (rest.length > 0) {
      const nextNl = rest.indexOf('\n');
      const firstRestLine = nextNl === -1 ? rest : rest.slice(0, nextNl);
      const tableHeader =
        parseGfmPipeRowCells(firstRestLine) && !isGfmDelimiterRow(firstRestLine)
          ? detectTrailingOpenGfmTableHeader(piece)
          : null;
      continuation = tableHeader ? { header: tableHeader, marker: '', kind: 'table' } : null;
    } else {
      continuation = null;
    }
    chunks.push(piece);
  }
  return chunks;
}

export function splitFeishuMarkdown(
  text: string,
  maxChars = FEISHU_POST_MAX_CHARS,
  maxBytes = FEISHU_POST_MAX_BYTES,
): string[] {
  return splitFeishuMarkdownWithBudget(text, maxChars, maxBytes, (candidate) =>
    measureMarkdownBudgetBytes(candidate, maxBytes),
  );
}

/**
 * Splits a Markdown document into sequential Feishu Card V2 (`schema: "2.0"`) chunks
 * strictly bounded by `maxBytes` UTF-8 JSON size (default `28,000 B`), preserving
 * GFM pipe tables, clickable links, and fenced code blocks across section/paragraph/table boundaries.
 */
export function splitFeishuCardV2Markdown(
  text: string,
  maxBytes = FEISHU_CARD_V2_TABLE_MAX_BYTES,
): string[] {
  return splitFeishuMarkdownWithBudget(text, maxBytes, maxBytes, measureFeishuCardV2JsonBytes);
}
