/**
 * Zero-ripgrep-dependency linear-time HTML lexical state-machine scanner & snippet
 * extractor for @leaf/store.
 *
 * Tracks `<script>`, `<style>`, `<svg>` (including nested `<svg>`), `<!--` comments,
 * and unclosed tags in strictly O(N) monotonic passes, decodes HTML entities, extracts
 * CJK natural-language string literals inside `<script>` blocks, and provides a bounded
 * stateful streaming line scanner for large (`> 512 KiB`) HTML files.
 */

import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { makeSnippet } from '../../platform/src/index.ts';

const CJK_CHAR_TEST_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const MAX_HTML_SNIPPET_READ_BYTES = 512 * 1024;
const MAX_LARGE_HTML_SCAN_BYTES = 2 * 1024 * 1024;
const INLINE_HTML_TAGS = new Set([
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
const LEADING_ORPHAN_TAG_CLOSE_RE = /^[a-zA-Z0-9_\s="':;/.,-]*>/;
const DRAFT_ATTRIBUTE = /(?:^|\s)data-draft(?:-[\w-]+)?(?=[\s=/>]|$)/i;
const ITEM_ATTRIBUTE = /(?:^|\s)data-item(?=[\s=/>]|$)/i;
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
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

interface HtmlSnippetLine {
  readonly lineNumber: number;
  readonly lineText: string;
}

function decodeHtmlEntities(text: string): string {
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

type HtmlScanMode = 'normal' | 'comment' | 'script' | 'style' | 'svg' | 'opening-tag';
type HtmlPendingTag = 'script' | 'style' | 'svg' | 'svg-open' | 'svg-close' | 'inline' | 'other';

interface HtmlScanState {
  mode: HtmlScanMode;
  svgDepth: number;
  pendingTag: HtmlPendingTag;
  attributeQuote?: string;
  commentReturnMode: 'normal' | 'svg';
  controlTag: string;
  controlDepth: number;
  pendingElement?: { name: string; closing: boolean; control: boolean };
}

function createHtmlScanState(): HtmlScanState {
  return {
    mode: 'normal',
    svgDepth: 0,
    pendingTag: 'other',
    commentReturnMode: 'normal',
    controlTag: '',
    controlDepth: 0,
  };
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

// A large report may be scanned a line at a time. Remember only the tag
// name and whether a control attribute appeared, never the entire tag.
function trackControlTag(
  state: HtmlScanState, name: string, closing: boolean, attrs: string, complete: boolean,
): void {
  const control = state.pendingElement?.control ||
    (!closing && !state.controlDepth && ((name === 'button' && ITEM_ATTRIBUTE.test(attrs)) || DRAFT_ATTRIBUTE.test(attrs)));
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

function isTagNameChar(code: number): boolean {
  return (
    isAsciiAlpha(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // '-'
    code === 58 || // ':'
    code === 95 // '_'
  );
}

function isTagNameBoundary(code: number): boolean {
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

function findClosingTag(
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
function tagEnd(input: string, start: number, state: HtmlScanState): number {
  for (let i = start; i < input.length; i++) {
    const ch = input[i]!;
    if (state.attributeQuote) {
      if (ch === state.attributeQuote) state.attributeQuote = undefined;
    } else if (ch === '"' || ch === "'") state.attributeQuote = ch;
    else if (ch === '>') return i;
  }
  return -1;
}

/**
 * Single-pass strictly O(N) HTML block & tag scanner (monotonic cursor, zero backtracking).
 * Strips `<style>`, `<svg>` (including nested `<svg>`), `<!--` comments (closed or unclosed),
 * HTML tags (closed or unclosed), and routes `<script>` bodies (closed or unclosed) solely
 * through `extractCjkStringLiteralsFromScript` when `extractScriptCjk` is true.
 */
function scanHtmlSegment(
  input: string,
  state: HtmlScanState,
  output: string[] | null,
  extractScriptCjk: boolean,
): void {
  const n = input.length;
  let pos = 0;
  let titleStart = -1, headingStart = -1, title = '';

  while (pos < n) {
    // Keep parsing nested tags in draft controls, but omit their option labels.
    const out = state.controlDepth ? null : output;
    if (state.mode === 'opening-tag') {
      const gt = tagEnd(input, pos, state);
      const pending = state.pendingElement;
      if (pending) {
        trackControlTag(state, pending.name, pending.closing, input.slice(pos, gt < 0 ? n : gt), gt >= 0);
      }
      if (gt === -1) {
        pos = n;
        break;
      }
      const selfClosing = gt > pos && input.charCodeAt(gt - 1) === 47; // '/'
      switch (state.pendingTag) {
        case 'script':
          state.mode = selfClosing ? 'normal' : 'script';
          if (out) out.push(' ');
          break;
        case 'style':
          state.mode = selfClosing ? 'normal' : 'style';
          if (out) out.push(' ');
          break;
        case 'svg':
          if (selfClosing) {
            state.mode = 'normal';
          } else {
            state.mode = 'svg';
            state.svgDepth = 1;
          }
          if (out) out.push(' ');
          break;
        case 'svg-open':
          if (!selfClosing) state.svgDepth += 1;
          state.mode = 'svg';
          break;
        case 'svg-close':
          state.svgDepth = Math.max(0, state.svgDepth - 1);
          state.mode = state.svgDepth > 0 ? 'svg' : 'normal';
          if (out && state.mode === 'normal') out.push(' ');
          break;
        case 'inline':
          state.mode = 'normal';
          if (out && state.controlDepth) out.push(' ');
          break;
        case 'other':
          state.mode = 'normal';
          if (out) out.push(' ');
          break;
      }
      pos = gt + 1;
      continue;
    }

    if (state.mode === 'comment') {
      const endIdx = input.indexOf('-->', pos);
      if (endIdx === -1) {
        pos = n;
        break;
      }
      state.mode = state.commentReturnMode;
      if (out && state.mode === 'normal') out.push(' ');
      pos = endIdx + 3;
      continue;
    }

    if (state.mode === 'style') {
      const closing = findClosingTag(input, pos, 'style');
      if (!closing) {
        pos = n;
        break;
      }
      if (closing.incompleteGt) {
        state.mode = 'opening-tag';
        state.pendingTag = 'other';
        pos = n;
        break;
      }
      state.mode = 'normal';
      if (out) out.push(' ');
      pos = closing.closeEnd;
      continue;
    }

    if (state.mode === 'script') {
      const closing = findClosingTag(input, pos, 'script');
      const bodyEnd = closing ? closing.closeStart : n;
      if (out) {
        if (extractScriptCjk && bodyEnd > pos) {
          const literals = extractCjkStringLiteralsFromScript(input.slice(pos, bodyEnd));
          if (literals.length > 0) {
            out.push(' ', literals.join(' '), ' ');
          } else {
            out.push(' ');
          }
        } else {
          out.push(' ');
        }
      }
      if (!closing) {
        pos = n;
        break;
      }
      if (closing.incompleteGt) {
        state.mode = 'opening-tag';
        state.pendingTag = 'other';
        pos = n;
        break;
      }
      state.mode = 'normal';
      pos = closing.closeEnd;
      continue;
    }

    if (state.mode === 'svg') {
      const lt = input.indexOf('<', pos);
      if (lt === -1) {
        pos = n;
        break;
      }
      if (input.startsWith('<!--', lt)) {
        const endComment = input.indexOf('-->', lt + 4);
        if (endComment === -1) {
          state.mode = 'comment';
          state.commentReturnMode = 'svg';
          pos = n;
          break;
        }
        pos = endComment + 3;
        continue;
      }
      if (lt + 1 < n && input.charCodeAt(lt + 1) === 47) {
        const afterName = lt + 5;
        if (
          afterName <= n &&
          input.slice(lt + 2, afterName).toLowerCase() === 'svg' &&
          (afterName === n || isTagNameBoundary(input.charCodeAt(afterName)))
        ) {
          const gt = tagEnd(input, afterName, state);
          if (gt === -1) {
            state.mode = 'opening-tag';
            state.pendingTag = 'svg-close';
            pos = n;
            break;
          }
          state.svgDepth = Math.max(0, state.svgDepth - 1);
          if (state.svgDepth === 0) {
            state.mode = 'normal';
            if (out) out.push(' ');
          }
          pos = gt + 1;
          continue;
        }
      } else {
        const afterName = lt + 4;
        if (
          afterName <= n &&
          input.slice(lt + 1, afterName).toLowerCase() === 'svg' &&
          (afterName === n || isTagNameBoundary(input.charCodeAt(afterName)))
        ) {
          const gt = tagEnd(input, afterName, state);
          if (gt === -1) {
            state.mode = 'opening-tag';
            state.pendingTag = 'svg-open';
            pos = n;
            break;
          }
          if (input.charCodeAt(gt - 1) !== 47) {
            state.svgDepth += 1;
          }
          pos = gt + 1;
          continue;
        }
      }
      pos = lt + 1;
      continue;
    }

    // Normal DOM text mode
    const lt = input.indexOf('<', pos);
    if (lt === -1) {
      if (out && pos < n) out.push(input.slice(pos));
      pos = n;
      break;
    }
    if (out && lt > pos) {
      out.push(input.slice(pos, lt));
    }
    if (input.startsWith('<!--', lt)) {
      const endComment = input.indexOf('-->', lt + 4);
      if (endComment === -1) {
        state.mode = 'comment';
        state.commentReturnMode = 'normal';
        pos = n;
        break;
      }
      if (out) out.push(' ');
      pos = endComment + 3;
      continue;
    }
    if (lt + 1 >= n) {
      if (out) out.push('<');
      pos = n;
      break;
    }
    const nextCode = input.charCodeAt(lt + 1);
    const isClosing = nextCode === 47; // '/'
    const nameStart = lt + (isClosing ? 2 : 1);
    if (nameStart >= n) {
      if (out) out.push(input.slice(lt));
      pos = n;
      break;
    }
    const firstCode = input.charCodeAt(nameStart);
    if (!isAsciiAlpha(firstCode) && firstCode !== 33) {
      // Literal '<' (e.g. "a < b")
      if (out) out.push('<');
      pos = lt + 1;
      continue;
    }
    if (firstCode === 33) {
      // <!DOCTYPE ...> or other declaration
      const gt = tagEnd(input, nameStart + 1, state);
      if (gt === -1) {
        state.mode = 'opening-tag';
        state.pendingTag = 'other';
        pos = n;
        break;
      }
      if (out) out.push(' ');
      pos = gt + 1;
      continue;
    }
    let nameEnd = nameStart + 1;
    while (nameEnd < n && isTagNameChar(input.charCodeAt(nameEnd))) nameEnd += 1;
    const tagName = input.slice(nameStart, nameEnd).toLowerCase();
    const hasBoundary = nameEnd === n || isTagNameBoundary(input.charCodeAt(nameEnd));

    if (!isClosing && hasBoundary && (tagName === 'script' || tagName === 'style' || tagName === 'svg')) {
      const gt = tagEnd(input, nameEnd, state);
      if (gt === -1) {
        state.mode = 'opening-tag';
        state.pendingTag = tagName;
        pos = n;
        break;
      }
      const selfClosing = input.charCodeAt(gt - 1) === 47; // '/'
      if (selfClosing) {
        if (out) out.push(' ');
        pos = gt + 1;
        continue;
      }
      if (tagName === 'svg') {
        state.mode = 'svg';
        state.svgDepth = 1;
      } else {
        state.mode = tagName;
      }
      pos = gt + 1;
      continue;
    }

    const isInline = hasBoundary && INLINE_HTML_TAGS.has(tagName);
    const gt = tagEnd(input, nameEnd, state);
    if (hasBoundary && !VOID_TAGS.has(tagName)) {
      trackControlTag(state, tagName, isClosing, input.slice(nameEnd, gt < 0 ? n : gt), gt >= 0);
    }
    if (gt === -1) {
      state.mode = 'opening-tag';
      state.pendingTag = isInline ? 'inline' : 'other';
      pos = n;
      break;
    }
    if (out && (!isInline || state.controlDepth)) {
      out.push(' ');
      // Compare decoded, rendered text, including inline markup inside h1.
      // Keep a distinct page title and leave later headings untouched.
      if (tagName === 'title' && !title) {
        if (!isClosing) titleStart = out.length;
        else if (titleStart >= 0) {
          title = decodeHtmlEntities(out.slice(titleStart).join('')).replace(/\s+/g, ' ').trim();
          titleStart = -1;
        }
      } else if (tagName === 'h1' && title) {
        if (!isClosing) headingStart = out.length;
        else if (headingStart >= 0) {
          const heading = decodeHtmlEntities(out.slice(headingStart).join('')).replace(/\s+/g, ' ').trim();
          if (heading === title) out.length = headingStart;
          title = '';
          headingStart = -1;
        }
      }
    }
    pos = gt + 1;
  }
}

function scanCleanHtmlText(raw: string, extractScriptCjk: boolean): string {
  if (!raw) return '';
  let input = raw;
  const trimmedStart = raw.trimStart();
  if (trimmedStart.length > 0 && trimmedStart[0] !== '<') {
    input = raw.replace(LEADING_ORPHAN_TAG_CLOSE_RE, '');
  }
  const parts: string[] = [];
  const state = createHtmlScanState();
  scanHtmlSegment(input, state, parts, extractScriptCjk);
  return decodeHtmlEntities(parts.join('')).replace(/\s+/g, ' ').trim();
}

export function stripHtmlTagsAndDecode(raw: string): string {
  return scanCleanHtmlText(raw, false);
}

/**
 * Linear-time scanner extracting CJK and clean English technical string literals from JS/JSON
 * inside `<script>` data blocks while skipping JS comments, code boilerplate, CSS selectors,
 * data URIs/URLs, and base64/hex noise.
 */
const SCRIPT_ENTITY_ID_RE = /^(?:I\d+|note\d+|inbox:\d+)$/i;
const SCRIPT_COMMIT_SHA_RE = /^(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}$/;
const SCRIPT_CAMEL_IDENT_RE = /^[A-Za-z][A-Za-z0-9]*(?:[a-z0-9][A-Z]|[A-Z]{2,}[a-z])[A-Za-z0-9]*$/;
const SCRIPT_SNAKE_IDENT_RE = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/;
const SCRIPT_FILE_PATH_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|markdown|html?|css|scss|sql|rs|py|go|java|kt|swift|rb|php|sh|bash|zsh|yaml|yml|toml|ini|txt|csv|pdf|svg|xml|wasm)$/i;
const SCRIPT_REPO_PATH_RE = /^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@+-]+)+(?::\d+(?:-\d+)?)?$/;
const SCRIPT_FILE_NAME_RE = /^[A-Za-z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|markdown|html?|css|sql|rs|py|go|yaml|yml|toml|txt|csv|pdf|svg)$/i;
const SCRIPT_MIME_TYPE_RE = /^(?:application|text|image|audio|video|font|multipart)\/[a-z0-9.+-]+$/i;
const SCRIPT_URI_OR_URL_RE = /^(?:data:|javascript:|blob:|mailto:|about:|chrome:|file:|https?:\/\/|wss?:\/\/)/i;
const SCRIPT_CSS_SELECTOR_OR_COLOR_RE = /^[.#@:*[\]>+~]/;
const SCRIPT_CSS_DECL_RE = /^[a-z-]{2,32}\s*:\s*(?:none|block|inline|flex|grid|auto|inherit|initial|unset|solid|dashed|hidden|visible|relative|absolute|fixed|sticky|pointer|normal|bold|\d+(?:\.\d+)?(?:px|em|rem|vh|vw|%|ms|s|deg)|#[0-9a-f]{3,8}|rgba?\([^)]*\)|var\([^)]*\))$/i;
const SCRIPT_DOM_GLOBAL_RE =
  /^(?:window|document|globalThis|console|navigator|location|history|localStorage|sessionStorage|Math|Object|Array|JSON|Promise|Event|Element|Node|HTMLElement|RegExp|Date|Error)\.[A-Za-z_$][\w$.]*$/;
const SCRIPT_SVG_PATH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/;
const SCRIPT_JS_NOISE_RE = /[{}[\];]|=>|===|!==|&&|\|\||\/\*|\*\/|\b[a-zA-Z_$][\w$]*\.[a-zA-Z_$][\w$]*\s*\(|\b(?:function|return|typeof|instanceof|const|let|var)\s+[A-Za-z_$]/;
const SCRIPT_BASE64_OR_HEX_BLOB_RE = /(?:^|[\s,=:])[A-Za-z0-9+/_-]{44,}={0,2}(?:$|[\s,;])/;
const SCRIPT_ENGLISH_WORD_RE = /[A-Za-z]{2,}/g;
const SCRIPT_MAX_ASCII_LITERAL_LEN = 1024;

function isCleanTechnicalAsciiScriptLiteral(raw: string): boolean {
  const s = raw.trim();
  if (s.length < 3 || s.length > SCRIPT_MAX_ASCII_LITERAL_LEN) return false;
  if (SCRIPT_ENTITY_ID_RE.test(s)) return true;
  if (s.length < 4) return false;
  if (SCRIPT_URI_OR_URL_RE.test(s)) return false;
  if (SCRIPT_CSS_SELECTOR_OR_COLOR_RE.test(s)) return false;
  if (SCRIPT_CSS_DECL_RE.test(s)) return false;
  if (SCRIPT_DOM_GLOBAL_RE.test(s)) return false;
  if (SCRIPT_MIME_TYPE_RE.test(s)) return false;
  if (SCRIPT_JS_NOISE_RE.test(s)) return false;
  if (SCRIPT_SVG_PATH_RE.test(s)) return false;
  if (SCRIPT_BASE64_OR_HEX_BLOB_RE.test(s)) return false;

  // Single-token technical identifiers, commit SHAs, file names, and repo paths
  if (!/\s/.test(s)) {
    if (SCRIPT_COMMIT_SHA_RE.test(s)) return true;
    if (s.length <= 96 && (SCRIPT_CAMEL_IDENT_RE.test(s) || SCRIPT_SNAKE_IDENT_RE.test(s))) return true;
    if (s.length <= 240 && SCRIPT_FILE_NAME_RE.test(s)) return true;
    if (
      s.length <= 240 &&
      SCRIPT_REPO_PATH_RE.test(s) &&
      !s.startsWith('.') &&
      (s.split('/').length >= 3 || SCRIPT_FILE_PATH_EXT_RE.test(s))
    ) {
      return true;
    }
    return false;
  }

  // Multi-word readable English phrases, titles, and metrics (e.g. "2.08ms vs 7.07ms", "Gateway Diff Storm")
  if (s.includes('</') || s.includes('/>') || /<\/?[a-z][\w-]*[\s>]/i.test(s)) {
    return false;
  }
  const words = s.match(SCRIPT_ENGLISH_WORD_RE);
  if (!words || words.length < 2) return false;
  // Require mostly printable readable characters and avoid symbol-heavy code/expressions
  let alnumOrSpace = 0;
  for (let idx = 0; idx < s.length; idx += 1) {
    const code = s.charCodeAt(idx);
    if (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 32 ||
      code === 45 || // '-'
      code === 46 || // '.'
      code === 47 || // '/'
      code === 95 || // '_'
      code === 37 || // '%'
      code === 58 || // ':'
      code === 40 || // '('
      code === 41 || // ')'
      code === 44 // ','
    ) {
      alnumOrSpace += 1;
    }
  }
  return alnumOrSpace / s.length >= 0.85;
}

function extractCjkStringLiteralsFromScript(scriptBody: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const n = Math.min(scriptBody.length, MAX_HTML_SNIPPET_READ_BYTES);
  let i = 0;

  while (i < n) {
    const ch = scriptBody[i]!;
    if (ch === '/' && i + 1 < n) {
      const next = scriptBody[i + 1]!;
      if (next === '/') {
        i += 2;
        while (i < n && scriptBody[i] !== '\n') i += 1;
        continue;
      }
      if (next === '*') {
        i += 2;
        while (i + 1 < n && !(scriptBody[i] === '*' && scriptBody[i + 1] === '/')) i += 1;
        i += 2;
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      let buf = '';
      while (i < n) {
        const c = scriptBody[i]!;
        if (c === '\\' && i + 1 < n) {
          const esc = scriptBody[i + 1]!;
          if (esc === 'n' || esc === 'r' || esc === 't') {
            buf += ' ';
            i += 2;
          } else if (esc === 'u' && i + 5 < n && /^[0-9a-fA-F]{4}$/.test(scriptBody.slice(i + 2, i + 6))) {
            buf += String.fromCharCode(Number.parseInt(scriptBody.slice(i + 2, i + 6), 16));
            i += 6;
          } else {
            buf += esc;
            i += 2;
          }
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        if (c === '\n' && quote !== '`') {
          i += 1;
          break;
        }
        buf += c;
        i += 1;
      }
      const noTemplateExpr = quote === '`' ? buf.replace(/\$\{[^}]*\}/g, ' ') : buf;
      const hasCjk = CJK_CHAR_TEST_RE.test(noTemplateExpr);
      if (hasCjk || isCleanTechnicalAsciiScriptLiteral(noTemplateExpr)) {
        const cleaned = hasCjk
          ? stripHtmlTagsAndDecode(noTemplateExpr)
          : decodeHtmlEntities(noTemplateExpr).replace(/\s+/g, ' ').trim();
        if (cleaned && !seen.has(cleaned)) {
          seen.add(cleaned);
          out.push(cleaned);
        }
      }
      continue;
    }
    i += 1;
  }
  return out;
}

/**
 * Extracts clean human-readable text from HTML/HTM content in single-pass O(N) time:
 * strips `<style>...</style>`, `<svg>...</svg>`, HTML comments (closed or unclosed), and HTML tags,
 * decodes HTML entities (`&nbsp;`, `&lt;`, `&gt;`, `&amp;`, `&quot;`, `&rarr;`, `&times;`, `&#8984;`, etc.),
 * and preserves both visible DOM text and CJK natural-language string literals inside `<script>` blocks
 * (closed or unclosed) without ever leaking raw JavaScript/CSS/comments.
 */
export function extractCleanHtmlText(rawHtml: string): string {
  return scanCleanHtmlText(rawHtml, true);
}

/**
 * Stateful bounded streaming line scanner for large (`> MAX_HTML_SNIPPET_READ_BYTES`) HTML files.
 * Tracks exact HTML block state (`normal` / `script` / `style` / `svg` / `comment` / `opening-tag`)
 * from byte 0 up to `maxTargetLine` (capped at `MAX_LARGE_HTML_SCAN_BYTES`), ensuring interior lines
 * of multi-line `<script>`, `<style>`, `<svg>`, or `<!--` blocks NEVER leak raw JS/CSS/comments.
 */
function extractLargeHtmlTargetLinesStateful(
  filePath: string,
  targetLineNumbers: ReadonlySet<number>,
  maxTargetLine: number,
): { cleanedParts: string[]; reachedAllTargets: boolean } | null {
  if (targetLineNumbers.size === 0 || maxTargetLine <= 0) {
    return { cleanedParts: [], reachedAllTargets: true };
  }
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return null;
  }

  const state = createHtmlScanState();
  const cleanedParts: string[] = [];
  const decoder = new StringDecoder('utf8');
  const buf = Buffer.allocUnsafe(64 * 1024);
  let totalBytesRead = 0;
  let remainder = '';
  let currentLine = 1;
  let reachedAllTargets = false;

  const processLine = (line: string) => {
    if (targetLineNumbers.has(currentLine)) {
      const out: string[] = [];
      scanHtmlSegment(line, state, out, true);
      const cleaned = decodeHtmlEntities(out.join('')).replace(/\s+/g, ' ').trim();
      if (cleaned) cleanedParts.push(cleaned);
    } else {
      scanHtmlSegment(line, state, null, false);
    }
    currentLine += 1;
  };

  try {
    while (totalBytesRead < MAX_LARGE_HTML_SCAN_BYTES && currentLine <= maxTargetLine) {
      const toRead = Math.min(buf.length, MAX_LARGE_HTML_SCAN_BYTES - totalBytesRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, null);
      if (bytesRead <= 0) break;
      totalBytesRead += bytesRead;
      const chunk = remainder + decoder.write(buf.subarray(0, bytesRead));
      let lineStart = 0;
      while (currentLine <= maxTargetLine) {
        const nl = chunk.indexOf('\n', lineStart);
        if (nl === -1) break;
        const lineEnd = nl > lineStart && chunk.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
        processLine(chunk.slice(lineStart, lineEnd));
        lineStart = nl + 1;
      }
      remainder = chunk.slice(lineStart);
      if (currentLine > maxTargetLine) {
        reachedAllTargets = true;
        break;
      }
    }
    if (!reachedAllTargets && currentLine <= maxTargetLine) {
      const tail = remainder + decoder.end();
      if (tail.length > 0) {
        const cleanTail = tail.endsWith('\r') ? tail.slice(0, -1) : tail;
        processLine(cleanTail);
      }
      if (currentLine > maxTargetLine) {
        reachedAllTargets = true;
      }
    }
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }

  return { cleanedParts, reachedAllTargets };
}

export function buildHtmlSnippetForFile(
  filePath: string,
  matches: readonly HtmlSnippetLine[],
  contextLines: readonly HtmlSnippetLine[],
  hasContext: boolean,
  query: string,
): string {
  const maxLen = hasContext ? 320 : 200;
  const linePrefix = matches.length > 0 ? `L${matches[0]!.lineNumber}: ` : '';
  const bodyBudget = Math.max(40, maxLen - linePrefix.length);

  try {
    const st = fs.statSync(filePath);
    if (st.isFile() && st.size > 0) {
      if (st.size <= MAX_HTML_SNIPPET_READ_BYTES) {
        const rawHtml = fs.readFileSync(filePath, 'utf8');
        const cleaned = extractCleanHtmlText(rawHtml);
        if (cleaned) {
          const window = makeSnippet(cleaned, query, bodyBudget);
          const full = `${linePrefix}${window}`;
          return full.length <= maxLen ? full : `${full.slice(0, maxLen - 1)}…`;
        }
        return '';
      }

      // Large (>512 KiB) HTML file: track HTML block state from byte 0 up to matched lines
      const targetLineNumbers = new Set<number>();
      let maxTargetLine = 0;
      for (const m of matches) {
        targetLineNumbers.add(m.lineNumber);
        if (m.lineNumber > maxTargetLine) maxTargetLine = m.lineNumber;
      }
      if (hasContext) {
        for (const c of contextLines) {
          targetLineNumbers.add(c.lineNumber);
          if (c.lineNumber > maxTargetLine) maxTargetLine = c.lineNumber;
        }
      }
      const scanned = extractLargeHtmlTargetLinesStateful(filePath, targetLineNumbers, maxTargetLine);
      if (scanned && scanned.reachedAllTargets) {
        const merged = scanned.cleanedParts.join(' ').replace(/\s+/g, ' ').trim();
        if (!merged) return '';
        const window = makeSnippet(merged, query, bodyBudget);
        const full = `${linePrefix}${window}`;
        return full.length <= maxLen ? full : `${full.slice(0, maxLen - 1)}…`;
      }
    }
  } catch {
    // Fall back to conservative line-level HTML cleaning when file cannot be read
  }

  const rawLines = hasContext && contextLines.length > 0
    ? [...matches.map((m) => m.lineText), ...contextLines.map((c) => c.lineText)]
    : matches.map((m) => m.lineText);
  const cleanedParts: string[] = [];
  for (const line of rawLines) {
    const hasTag = /<[a-zA-Z!/]/.test(line);
    if (!hasTag) {
      // Without file-level parser state, treat tagless lines conservatively so raw JS/CSS cannot leak
      if (/["'`]/.test(line)) {
        const lits = extractCjkStringLiteralsFromScript(line);
        if (lits.length > 0) cleanedParts.push(lits.join(' '));
      }
      continue;
    }
    const cleanLine = extractCleanHtmlText(line);
    if (cleanLine) cleanedParts.push(cleanLine);
  }
  const merged = cleanedParts.join(' ').replace(/\s+/g, ' ').trim();
  if (!merged) return '';
  const window = makeSnippet(merged, query, bodyBudget);
  const full = `${linePrefix}${window}`;
  return full.length <= maxLen ? full : `${full.slice(0, maxLen - 1)}…`;
}
