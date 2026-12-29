// Strict O(N) Markdown lexical scanners for fenced code blocks, inline code spans,
// balanced brackets, HTML tags, autolinks, bare URLs, and Markdown links.

export const BACKTICK_FENCE_OPEN_RE = /^ {0,3}(`{3,})[^`]*$/;
export const TILDE_FENCE_OPEN_RE = /^ {0,3}(~{3,})/;
export const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

const HTTP_SCHEME_Y = /https?:\/\//iy;
const AUTOLINK_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:/;
const URL_STOP_CHAR_RE = /[\s<>"\]）」、，。；！？]/;

export interface ProtectedSpan {
  start: number;
  end: number;
  kind: 'code' | 'link' | 'url' | 'tag';
}

export function normalizeLineEndings(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
}

export function isBackslashEscaped(str: string, index: number): boolean {
  let slashes = 0;
  for (let k = index - 1; k >= 0 && str[k] === '\\'; k -= 1) slashes += 1;
  return slashes % 2 === 1;
}

export function findFencedCodeLines(
  lines: readonly string[],
  opts: { closeUnclosedAtEof?: boolean } = {},
): boolean[] {
  const closeUnclosedAtEof = opts.closeUnclosedAtEof ?? true;
  const inside = lines.map(() => false);
  let openIdx = -1, fenceChar = '', fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (openIdx < 0) {
      const m = BACKTICK_FENCE_OPEN_RE.exec(line) ?? TILDE_FENCE_OPEN_RE.exec(line);
      if (m) { openIdx = i; fenceChar = m[1]![0]!; fenceLen = m[1]!.length; }
    } else {
      const closeM = FENCE_CLOSE_RE.exec(line);
      if (closeM && closeM[1]![0] === fenceChar && closeM[1]!.length >= fenceLen) {
        for (let j = openIdx; j <= i; j += 1) inside[j] = true;
        openIdx = -1; fenceChar = ''; fenceLen = 0;
      }
    }
  }
  if (openIdx >= 0 && closeUnclosedAtEof) {
    for (let j = openIdx; j < lines.length; j += 1) inside[j] = true;
  }
  return inside;
}

export function findInlineCodeSpans(line: string): Array<[number, number]> {
  if (!line.includes('`')) return [];
  const runs: Array<{ start: number; len: number }> = [];
  const byLen = new Map<number, number[]>();
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') { i += 1; continue; }
    const start = i;
    while (i < line.length && line[i] === '`') i += 1;
    const len = i - start;
    const idx = runs.length;
    runs.push({ start, len });
    let bucket = byLen.get(len);
    if (!bucket) { bucket = []; byLen.set(len, bucket); }
    bucket.push(idx);
  }
  const spans: Array<[number, number]> = [];
  const cursors = new Map<number, number>();
  let r = 0;
  while (r < runs.length) {
    const run = runs[r]!;
    const bucket = byLen.get(run.len)!;
    let cur = cursors.get(run.len) ?? 0;
    while (cur < bucket.length && bucket[cur]! <= r) cur += 1;
    if (cur < bucket.length) {
      const closeIdx = bucket[cur]!;
      const closeRun = runs[closeIdx]!;
      spans.push([run.start, closeRun.start + closeRun.len]);
      cursors.set(run.len, cur + 1);
      r = closeIdx + 1;
    } else {
      cursors.set(run.len, bucket.length);
      r += 1;
    }
  }
  return spans;
}

export function findBalancedBracketCloses(
  line: string,
  skipSpans: ReadonlyArray<[number, number]> = [],
): { doubleClose: Map<number, number>; singleClose: Map<number, number> } {
  const doubleClose = new Map<number, number>();
  const singleClose = new Map<number, number>();
  const stack: Array<{ pos: number; isDouble: boolean }> = [];
  let skipIdx = 0, i = 0;
  while (i < line.length) {
    while (skipIdx < skipSpans.length && skipSpans[skipIdx]![1] <= i) skipIdx += 1;
    if (skipIdx < skipSpans.length && i >= skipSpans[skipIdx]![0]) { i = skipSpans[skipIdx]![1]; continue; }
    const ch = line[i];
    if (ch === '[') {
      if (line[i + 1] === '[' && line[i + 2] !== '[') { stack.push({ pos: i, isDouble: true }); i += 2; }
      else { stack.push({ pos: i, isDouble: false }); i += 1; }
    } else if (ch === ']') {
      if (stack.length === 0) { i += 1; continue; }
      const top = stack[stack.length - 1]!;
      if (!top.isDouble) { stack.pop(); singleClose.set(top.pos, i); i += 1; }
      else if (line[i + 1] === ']') { stack.pop(); doubleClose.set(top.pos, i); i += 2; }
      else i += 1;
    } else {
      i += 1;
    }
  }
  return { doubleClose, singleClose };
}

function isAsciiAlpha(c: number): boolean { return (c >= 65 && c <= 90) || (c >= 97 && c <= 122); }
function isTagNameChar(c: number): boolean { return isAsciiAlpha(c) || (c >= 48 && c <= 57) || c === 45 || c === 95; }
function isAttrStart(c: number): boolean { return isAsciiAlpha(c) || c === 95 || c === 58; }
function isAttrNameChar(c: number): boolean { return isAttrStart(c) || (c >= 48 && c <= 57) || c === 45 || c === 46; }
function isWsAt(str: string, idx: number): boolean {
  const c = str.charCodeAt(idx);
  return c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(str[idx]!));
}

function isUrlStopAt(str: string, idx: number): boolean {
  const c = str.charCodeAt(idx);
  if (c < 128) return c === 32 || (c >= 9 && c <= 13) || c === 34 || c === 60 || c === 62 || c === 93;
  return URL_STOP_CHAR_RE.test(str[idx]!);
}

/** Validate HTML open tag `<tagName ...>` per CommonMark §6.6 in strict O(N) (no backtracking). */
function matchHtmlOpenTagEnd(line: string, nameEnd: number, gapEnd: number): number {
  let k = nameEnd;
  while (k < gapEnd) {
    const hadWs = isWsAt(line, k);
    while (k < gapEnd && isWsAt(line, k)) k += 1;
    if (k >= gapEnd) return -1;
    if (line[k] === '>') return k + 1;
    if (line[k] === '/' && k + 1 < gapEnd && line[k + 1] === '>') return k + 2;
    if (!hadWs || !isAttrStart(line.charCodeAt(k))) return -1;
    k += 1;
    while (k < gapEnd && isAttrNameChar(line.charCodeAt(k))) k += 1;
    let eq = k;
    while (eq < gapEnd && isWsAt(line, eq)) eq += 1;
    if (eq < gapEnd && line[eq] === '=') {
      k = eq + 1;
      while (k < gapEnd && isWsAt(line, k)) k += 1;
      if (k >= gapEnd) return -1;
      const q = line[k];
      if (q === '"' || q === "'") {
        const closeQ = line.indexOf(q, k + 1);
        if (closeQ === -1 || closeQ >= gapEnd) return -1;
        k = closeQ + 1;
      } else {
        const valStart = k;
        while (k < gapEnd && !isWsAt(line, k)) {
          const ch = line[k];
          if (ch === '>' || ch === '"' || ch === "'" || ch === '=' || ch === '<' || ch === '`' || ch === '[' || ch === ']' || ch === '!') break;
          k += 1;
        }
        if (k === valStart) return -1;
      }
    }
  }
  return -1;
}

function scanNonCodeProtectedSpans(
  line: string,
  gapStart: number,
  gapEnd: number,
  out: ProtectedSpan[],
): void {
  let i = gapStart, failedParenLimit = -1, failedAutolinkEnd = -1;
  let noCommentEnd = false, noPiEnd = false, noCloseAngle = false;
  while (i < gapEnd) {
    const ch = line[i];
    if (ch === ']' && i + 1 < gapEnd && line[i + 1] === '(') {
      const urlStart = i + 2;
      if (urlStart >= failedParenLimit) {
        let j = urlStart;
        while (j < gapEnd && line[j] !== ')' && !isWsAt(line, j)) j += 1;
        if (j < gapEnd && line[j] === ')' && j > urlStart) {
          out.push({ start: i, end: j + 1, kind: 'link' });
          i = j + 1;
          continue;
        }
        failedParenLimit = j;
      }
      i += 2;
      continue;
    }
    if (ch === '<' && i + 2 < gapEnd) {
      const n1 = line[i + 1];
      if (n1 === '!') {
        if (line.startsWith('<!--', i)) {
          if (!noCommentEnd) {
            const end = line.indexOf('-->', i + 4);
            if (end !== -1 && end + 3 <= gapEnd) { out.push({ start: i, end: end + 3, kind: 'tag' }); i = end + 3; continue; }
            noCommentEnd = true;
          }
        } else if (isAsciiAlpha(line.charCodeAt(i + 2)) && !noCloseAngle) {
          let k = i + 2;
          while (k < gapEnd && line[k] !== '>' && line[k] !== '<' && line[k] !== '[' && line[k] !== ']' && line[k] !== '!') k += 1;
          if (k < gapEnd && line[k] === '>') { out.push({ start: i, end: k + 1, kind: 'tag' }); i = k + 1; continue; }
          if (k >= gapEnd) noCloseAngle = true;
        }
      } else if (n1 === '?') {
        if (!noPiEnd) {
          const end = line.indexOf('?>', i + 2);
          if (end !== -1 && end + 2 <= gapEnd) { out.push({ start: i, end: end + 2, kind: 'tag' }); i = end + 2; continue; }
          noPiEnd = true;
        }
      } else if (n1 === '/' && isAsciiAlpha(line.charCodeAt(i + 2))) {
        let j = i + 3;
        while (j < gapEnd && isTagNameChar(line.charCodeAt(j))) j += 1;
        while (j < gapEnd && (line[j] === ' ' || line[j] === '\t')) j += 1;
        if (j < gapEnd && line[j] === '>') { out.push({ start: i, end: j + 1, kind: 'tag' }); i = j + 1; continue; }
      } else if (isAsciiAlpha(line.charCodeAt(i + 1))) {
        let j = i + 2;
        while (j < gapEnd && isTagNameChar(line.charCodeAt(j))) j += 1;
        if (j < gapEnd && line[j] === '>') { out.push({ start: i, end: j + 1, kind: 'tag' }); i = j + 1; continue; }
        if (j + 1 < gapEnd && line[j] === '/' && line[j + 1] === '>') { out.push({ start: i, end: j + 2, kind: 'tag' }); i = j + 2; continue; }
        if (j < gapEnd && isWsAt(line, j)) {
          if (!noCloseAngle) {
            const tagEnd = matchHtmlOpenTagEnd(line, j, gapEnd);
            if (tagEnd !== -1) { out.push({ start: i, end: tagEnd, kind: 'tag' }); i = tagEnd; continue; }
          }
        } else if (j < gapEnd && !noCloseAngle && j >= failedAutolinkEnd) {
          let k = j;
          while (k < gapEnd && line[k] !== '>' && line[k] !== '<' && !isWsAt(line, k)) k += 1;
          if (k < gapEnd && line[k] === '>') {
            const inner = line.slice(i + 1, k);
            if (AUTOLINK_SCHEME_RE.test(inner) || (inner.includes('@') && inner.indexOf('@') > 0 && inner.indexOf('@') < inner.length - 1)) {
              out.push({ start: i, end: k + 1, kind: 'tag' }); i = k + 1; continue;
            }
          } else {
            failedAutolinkEnd = k;
          }
        }
      }
      i += 1;
      continue;
    }
    if (ch === 'h' || ch === 'H') {
      HTTP_SCHEME_Y.lastIndex = i;
      const m = HTTP_SCHEME_Y.exec(line);
      if (m) {
        const bodyStart = i + m[0].length;
        let j = bodyStart;
        while (j < gapEnd && !isUrlStopAt(line, j)) j += 1;
        if (j > bodyStart) {
          out.push({ start: i, end: j, kind: 'url' });
          i = j;
          continue;
        }
      }
    }
    i += 1;
  }
}

export function findDetailedProtectedSpans(line: string, protectMarkdownLinks: boolean): ProtectedSpan[] {
  const codeSpans = findInlineCodeSpans(line);
  const spans: ProtectedSpan[] = [];
  let cursor = 0;
  for (const [cStart, cEnd] of codeSpans) {
    if (cStart > cursor) scanNonCodeProtectedSpans(line, cursor, cStart, spans);
    spans.push({ start: cStart, end: cEnd, kind: 'code' });
    cursor = cEnd;
  }
  if (line.length > cursor) scanNonCodeProtectedSpans(line, cursor, line.length, spans);
  if (!protectMarkdownLinks || spans.length === 0) return spans;

  // Expand `](url)` spans backward with a monotone floor for strict O(N) runtime.
  const expanded: ProtectedSpan[] = [];
  let floor = 0;
  for (let { start, end, kind } of spans) {
    if (kind === 'link') {
      let depth = 1, pos = start - 1, prevIdx = expanded.length - 1;
      while (pos >= floor && depth > 0) {
        while (prevIdx >= 0 && expanded[prevIdx]!.end - 1 > pos) prevIdx -= 1;
        if (prevIdx >= 0 && pos >= expanded[prevIdx]!.start && pos < expanded[prevIdx]!.end) {
          pos = expanded[prevIdx]!.start - 1; prevIdx -= 1; continue;
        }
        const ch = line[pos];
        if (ch === ']' && !isBackslashEscaped(line, pos)) depth += 1;
        else if (ch === '[' && !isBackslashEscaped(line, pos) && --depth === 0) {
          start = pos > 0 && line[pos - 1] === '!' && !isBackslashEscaped(line, pos - 1) ? pos - 1 : pos;
          break;
        }
        pos -= 1;
      }
      if (depth === 0) {
        while (expanded.length > 0 && expanded[expanded.length - 1]!.start >= start) expanded.pop();
      } else {
        floor = end;
      }
    }
    expanded.push({ start, end, kind });
  }
  return expanded;
}

export function mapNonFencedLines(text: string, transformLine: (line: string) => string): string {
  const lines = normalizeLineEndings(text).split('\n');
  const fenced = findFencedCodeLines(lines);
  return lines.map((line, i) => (fenced[i] ? line : transformLine(line))).join('\n');
}

export function mapProtectedMarkdownProse(text: string, transform: (prose: string) => string): string {
  return mapNonFencedLines(text, (line) => {
    const spans = findDetailedProtectedSpans(line, false);
    let out = '', last = 0;
    for (const { start, end } of spans) {
      if (start > last) out += transform(line.slice(last, start));
      out += line.slice(start, end);
      last = end;
    }
    return last < line.length ? out + transform(line.slice(last)) : out;
  });
}
