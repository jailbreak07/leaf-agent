// Full-document clean HTML text extraction and bounded stateful streaming snippet builder
// for small and large (`> 512 KiB`) HTML files.

import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { makeSnippet } from '../../../platform/src/index.ts';
import {
  MAX_HTML_SNIPPET_READ_BYTES,
  MAX_LARGE_HTML_SCAN_BYTES,
  createHtmlScanState,
  decodeHtmlEntities,
} from './lexer-helpers.ts';
import { extractCjkStringLiteralsFromScript } from './script-literals.ts';
import { scanCleanHtmlText, scanHtmlSegment } from './state-machine.ts';

interface HtmlSnippetLine {
  readonly lineNumber: number;
  readonly lineText: string;
}

/**
 * Extracts clean human-readable text from HTML/HTM content in single-pass O(N) time:
 * strips `<style>...</style>`, `<svg>...</svg>`, HTML comments (closed or unclosed), and HTML tags,
 * decodes HTML entities (`&nbsp;`, `&lt;`, `&gt;`, `&amp;`, `&quot;`, `&rarr;`, `&times;`, `&#8984;`, etc.),
 * and preserves both visible DOM text and CJK natural-language string literals inside `<script>` blocks
 * (closed or unclosed) without ever leaking raw JavaScript/CSS/comments.
 */
export function extractCleanHtmlText(rawHtml: string): string {
  return scanCleanHtmlText(rawHtml, extractCjkStringLiteralsFromScript);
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
      scanHtmlSegment(line, state, out, extractCjkStringLiteralsFromScript);
      const cleaned = decodeHtmlEntities(out.join('')).replace(/\s+/g, ' ').trim();
      if (cleaned) cleanedParts.push(cleaned);
    } else {
      scanHtmlSegment(line, state, null, null);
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

  const rawLines =
    hasContext && contextLines.length > 0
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
