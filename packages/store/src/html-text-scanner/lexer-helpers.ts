// Shared HTML scanner constants, entity decoder, lexical state, and tag-boundary helpers.

export const MAX_HTML_SNIPPET_READ_BYTES = 512 * 1024;
export const MAX_LARGE_HTML_SCAN_BYTES = 2 * 1024 * 1024;

export const INLINE_HTML_TAGS = new Set([
  'strong',
  'em',
  'b',
  'i',
  'code',
  'span',
  'a',
  'mark',
  'small',
  'sub',
  'sup',
  'u',
  's',
  'abbr',
  'kbd',
  'var',
  'label',
  'time',
]);

export const LEADING_ORPHAN_TAG_CLOSE_RE = /^[a-zA-Z0-9_\s="':;/.,-]*>/;
const DRAFT_ATTRIBUTE = /(?:^|\s)data-draft(?:-[\w-]+)?(?=[\s=/>]|$)/i;
const ITEM_ATTRIBUTE = /(?:^|\s)data-item(?=[\s=/>]|$)/i;
export const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const HTML_ENTITY_RE = /&([a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g;
const HTML_ENTITY_MAP: Record<string, string> = {
  nbsp: ' ',
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
  rarr: '→',
  larr: '←',
  uarr: '↑',
  darr: '↓',
  times: '×',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
  bull: '•',
  copy: '©',
  laquo: '«',
  raquo: '»',
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(HTML_ENTITY_RE, (full, ent: string) => {
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = Number.parseInt(ent.slice(2), 16);
      if (Number.isFinite(cp) && cp >= 1 && cp <= 0x10ffff) return String.fromCodePoint(cp);
      return full;
    }
    if (ent.startsWith('#')) {
      const cp = Number.parseInt(ent.slice(1), 10);
      if (Number.isFinite(cp) && cp >= 1 && cp <= 0x10ffff) return String.fromCodePoint(cp);
      return full;
    }
    return HTML_ENTITY_MAP[ent.toLowerCase()] ?? full;
  });
}

export type HtmlScanMode = 'normal' | 'comment' | 'script' | 'style' | 'svg' | 'opening-tag';
export type HtmlPendingTag = 'script' | 'style' | 'svg' | 'svg-open' | 'svg-close' | 'inline' | 'other';

export interface HtmlScanState {
  mode: HtmlScanMode;
  svgDepth: number;
  pendingTag: HtmlPendingTag;
  attributeQuote?: string;
  commentReturnMode: 'normal' | 'svg';
  controlTag: string;
  controlDepth: number;
  pendingElement?: { name: string; closing: boolean; control: boolean };
}

export function createHtmlScanState(): HtmlScanState {
  return {
    mode: 'normal',
    svgDepth: 0,
    pendingTag: 'other',
    commentReturnMode: 'normal',
    controlTag: '',
    controlDepth: 0,
  };
}

export function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

// A large report may be scanned a line at a time. Remember only the tag
// name and whether a control attribute appeared, never the entire tag.
export function trackControlTag(
  state: HtmlScanState,
  name: string,
  closing: boolean,
  attrs: string,
  complete: boolean,
): void {
  const control =
    state.pendingElement?.control ||
    (!closing &&
      !state.controlDepth &&
      ((name === 'button' && ITEM_ATTRIBUTE.test(attrs)) || DRAFT_ATTRIBUTE.test(attrs)));
  if (!complete) {
    state.pendingElement = { name, closing, control };
    return;
  }
  state.pendingElement = undefined;
  if (attrs.endsWith('/')) return;
  if (state.controlDepth) {
    if (name === state.controlTag) state.controlDepth += closing ? -1 : 1;
  } else if (control) {
    state.controlTag = name;
    state.controlDepth = 1;
  }
}

export function isTagNameChar(code: number): boolean {
  return (
    isAsciiAlpha(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // '-'
    code === 58 || // ':'
    code === 95 // '_'
  );
}

export function isTagNameBoundary(code: number): boolean {
  return (
    code === 62 || // '>'
    code === 47 || // '/'
    code === 32 || // ' '
    code === 9 || // '\t'
    code === 10 || // '\n'
    code === 13 || // '\r'
    code === 12 // '\f'
  );
}

export function findClosingTag(
  html: string,
  from: number,
  tagName: string,
): { closeStart: number; closeEnd: number; incompleteGt: boolean } | null {
  const n = html.length;
  const tagLen = tagName.length;
  let searchPos = from;
  while (searchPos < n) {
    const idx = html.indexOf('</', searchPos);
    if (idx === -1) return null;
    const afterSlash = idx + 2;
    const afterName = afterSlash + tagLen;
    if (
      afterName <= n &&
      html.slice(afterSlash, afterName).toLowerCase() === tagName &&
      (afterName === n || isTagNameBoundary(html.charCodeAt(afterName)))
    ) {
      const gt = html.indexOf('>', afterName);
      if (gt === -1) {
        return { closeStart: idx, closeEnd: n, incompleteGt: true };
      }
      return { closeStart: idx, closeEnd: gt + 1, incompleteGt: false };
    }
    searchPos = afterSlash;
  }
  return null;
}

// A quoted attribute can span lines and contain literal '>' characters
// (for example an arrow function inside an event handler).
export function tagEnd(input: string, start: number, state: HtmlScanState): number {
  for (let i = start; i < input.length; i++) {
    const ch = input[i]!;
    if (state.attributeQuote) {
      if (ch === state.attributeQuote) state.attributeQuote = undefined;
    } else if (ch === '"' || ch === "'") state.attributeQuote = ch;
    else if (ch === '>') return i;
  }
  return -1;
}
