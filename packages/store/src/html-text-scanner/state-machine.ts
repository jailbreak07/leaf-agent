// Single-pass strictly O(N) HTML block & tag state-machine scanner.

import {
  INLINE_HTML_TAGS,
  LEADING_ORPHAN_TAG_CLOSE_RE,
  VOID_TAGS,
  createHtmlScanState,
  decodeHtmlEntities,
  findClosingTag,
  isAsciiAlpha,
  isTagNameBoundary,
  isTagNameChar,
  tagEnd,
  trackControlTag,
  type HtmlScanState,
} from './lexer-helpers.ts';

/**
 * Single-pass strictly O(N) HTML block & tag scanner (monotonic cursor, zero backtracking).
 * Strips `<style>`, `<svg>` (including nested `<svg>`), `<!--` comments (closed or unclosed),
 * HTML tags (closed or unclosed), and routes `<script>` bodies (closed or unclosed) solely
 * through `extractScriptLiterals` when provided.
 */
export function scanHtmlSegment(
  input: string,
  state: HtmlScanState,
  output: string[] | null,
  extractScriptLiterals: ((scriptBody: string) => string[]) | null,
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
        if (extractScriptLiterals && bodyEnd > pos) {
          const literals = extractScriptLiterals(input.slice(pos, bodyEnd));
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

export function scanCleanHtmlText(
  raw: string,
  extractScriptLiterals: ((scriptBody: string) => string[]) | null,
): string {
  if (!raw) return '';
  let input = raw;
  const trimmedStart = raw.trimStart();
  if (trimmedStart.length > 0 && trimmedStart[0] !== '<') {
    input = raw.replace(LEADING_ORPHAN_TAG_CLOSE_RE, '');
  }
  const parts: string[] = [];
  const state = createHtmlScanState();
  scanHtmlSegment(input, state, parts, extractScriptLiterals);
  return decodeHtmlEntities(parts.join('')).replace(/\s+/g, ' ').trim();
}

export function stripHtmlTagsAndDecode(raw: string): string {
  return scanCleanHtmlText(raw, null);
}
