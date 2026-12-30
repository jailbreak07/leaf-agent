import fsp from 'node:fs/promises';
import path from 'node:path';
import { makeSnippet } from '../../../platform/src/index.ts';
import { DEFAULT_SNIPPET_IO_CONCURRENCY, runWithBoundedConcurrency } from '../deliverable-snippet.ts';
import { buildHtmlSnippetForFile, extractCleanHtmlText } from '../html-text-scanner.ts';
import { inferRgFileFormat } from '../rg-search-fallback.ts';
import { buildMultiLineSnippet, buildSnippetFromRgFile } from '../rg-search-roots.ts';
import type {
  PendingFileEntry,
  RgContextLine,
  RgFileHit,
  RgLineMatch,
  RgSearchResult,
} from './types.ts';

const MAX_ASYNC_HTML_SNIPPET_READ_BYTES = 512 * 1024;

export async function safeMtimeMsAsync(filePath: string): Promise<number> {
  try {
    const st = await fsp.stat(filePath);
    return Number.isFinite(st.mtimeMs) ? Math.floor(st.mtimeMs) : 0;
  } catch {
    return 0;
  }
}

export function buildMultiTermTextSnippet(
  matches: readonly RgLineMatch[],
  contextLines: readonly RgContextLine[],
  hasContext: boolean,
  terms: readonly string[],
  caseInsensitive: boolean,
): string {
  if (hasContext && contextLines.length > 0) {
    return buildSnippetFromRgFile(matches, contextLines, true);
  }
  if (matches.length === 0) return '';
  const normTerms = terms.map((t) => (caseInsensitive ? t.toLowerCase() : t));
  const covered = new Set<number>();
  const picked: RgLineMatch[] = [];

  for (const m of matches) {
    const hay = caseInsensitive ? m.lineText.toLowerCase() : m.lineText;
    let addsNew = false;
    for (let i = 0; i < normTerms.length; i += 1) {
      if (!covered.has(i) && hay.includes(normTerms[i]!)) {
        covered.add(i);
        addsNew = true;
      }
    }
    if (addsNew) {
      picked.push(m);
      if (picked.length >= 2 || covered.size >= normTerms.length) break;
    }
  }
  return buildMultiLineSnippet(picked[0] ?? matches[0]!, picked[1]);
}

export async function buildHtmlSnippetForFileAsync(
  filePath: string,
  matches: readonly RgLineMatch[],
  contextLines: readonly RgContextLine[],
  hasContext: boolean,
  query: string,
  signal?: AbortSignal,
): Promise<{ snippet: string; mtimeMs: number }> {
  if (signal?.aborted) return { snippet: '', mtimeMs: 0 };
  const maxLen = hasContext ? 320 : 200;
  const linePrefix = matches.length > 0 ? `L${matches[0]!.lineNumber}: ` : '';
  const bodyBudget = Math.max(40, maxLen - linePrefix.length);
  let mtimeMs = 0;

  try {
    const st = await fsp.stat(filePath);
    mtimeMs = Number.isFinite(st.mtimeMs) ? Math.floor(st.mtimeMs) : 0;
    if (signal?.aborted) return { snippet: '', mtimeMs };
    if (st.isFile() && st.size > 0) {
      if (st.size <= MAX_ASYNC_HTML_SNIPPET_READ_BYTES) {
        const rawHtml = await fsp.readFile(filePath, { encoding: 'utf8', signal });
        if (signal?.aborted) return { snippet: '', mtimeMs };
        const cleaned = extractCleanHtmlText(rawHtml);
        if (cleaned) {
          const window = makeSnippet(cleaned, query, bodyBudget);
          const full = `${linePrefix}${window}`;
          return {
            snippet: full.length <= maxLen ? full : `${full.slice(0, maxLen - 1)}…`,
            mtimeMs,
          };
        }
        return { snippet: '', mtimeMs };
      }
      // Large (>512 KiB) HTML files delegate to the bounded stateful line scanner
      // after yielding via async stat and verifying the request has not been aborted.
      return {
        snippet: buildHtmlSnippetForFile(filePath, matches, contextLines, hasContext, query),
        mtimeMs,
      };
    }
  } catch {
    if (signal?.aborted) return { snippet: '', mtimeMs };
  }

  return {
    snippet: buildHtmlSnippetForFile(filePath, matches, contextLines, hasContext, query),
    mtimeMs,
  };
}

export async function finalizeFileHitsAsync(
  fileMap: Map<string, PendingFileEntry>,
  hasContext: boolean,
  queryForSnippet: string,
  multiTerms?: readonly string[],
  caseInsensitive = true,
  maxMatchesCap?: number,
  signal?: AbortSignal,
): Promise<RgFileHit[]> {
  if (signal?.aborted) return [];
  const entries: PendingFileEntry[] = [];
  for (const entry of fileMap.values()) {
    if (!entry.blocked && entry.matches.length > 0) entries.push(entry);
  }
  if (entries.length === 0) return [];

  const resolved = await runWithBoundedConcurrency(
    entries,
    DEFAULT_SNIPPET_IO_CONCURRENCY,
    async (entry): Promise<RgFileHit | null> => {
      if (signal?.aborted) return null;
      const fileName = path.basename(entry.filePath);
      const fileFormat = inferRgFileFormat(entry.filePath);
      let finalMatches = entry.matches;
      if (multiTerms && multiTerms.length >= 2 && maxMatchesCap && finalMatches.length > maxMatchesCap) {
        const normTerms = multiTerms.map((t) => (caseInsensitive ? t.toLowerCase() : t));
        const scored = finalMatches.map((m, idx) => {
          const hay = caseInsensitive ? m.lineText.toLowerCase() : m.lineText;
          let termHits = 0;
          for (const nt of normTerms) {
            if (hay.includes(nt)) termHits += 1;
          }
          return { m, idx, termHits };
        });
        scored.sort((a, b) => b.termHits - a.termHits || a.idx - b.idx);
        finalMatches = scored
          .slice(0, maxMatchesCap)
          .sort((a, b) => a.m.lineNumber - b.m.lineNumber)
          .map((x) => x.m);
      }

      let snippet: string;
      let mtimeMs: number;
      if (fileFormat === 'html') {
        const htmlRes = await buildHtmlSnippetForFileAsync(
          entry.filePath,
          finalMatches,
          entry.contextLines,
          hasContext,
          queryForSnippet,
          signal,
        );
        snippet = htmlRes.snippet;
        mtimeMs = htmlRes.mtimeMs;
      } else {
        snippet =
          multiTerms && multiTerms.length >= 2
            ? buildMultiTermTextSnippet(finalMatches, entry.contextLines, hasContext, multiTerms, caseInsensitive)
            : buildSnippetFromRgFile(finalMatches, entry.contextLines, hasContext);
        mtimeMs = await safeMtimeMsAsync(entry.filePath);
      }
      if (signal?.aborted) return null;
      return {
        filePath: entry.filePath,
        fileName,
        fileFormat,
        title: fileName,
        snippet,
        lineNumber: finalMatches[0]!.lineNumber,
        matches: finalMatches,
        contextLines: entry.contextLines,
        mtimeMs,
      };
    },
    signal,
  );

  if (signal?.aborted) return [];
  const hits: RgFileHit[] = [];
  for (const h of resolved) {
    if (h) hits.push(h);
  }
  hits.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.filePath.localeCompare(b.filePath));
  return hits;
}

export async function postProcessHtmlFallbackHitsAsync(
  result: RgSearchResult,
  query: string,
  hasContext: boolean,
  signal?: AbortSignal,
): Promise<RgSearchResult> {
  if (signal?.aborted) return { ...result, hits: [], truncated: true, earlyStopped: true };
  let changed = false;
  const processed = await runWithBoundedConcurrency(
    result.hits,
    DEFAULT_SNIPPET_IO_CONCURRENCY,
    async (h): Promise<RgFileHit> => {
      if (h.fileFormat !== 'html' || signal?.aborted) return h;
      changed = true;
      const htmlRes = await buildHtmlSnippetForFileAsync(
        h.filePath,
        h.matches,
        h.contextLines,
        hasContext,
        query,
        signal,
      );
      return { ...h, snippet: htmlRes.snippet };
    },
    signal,
  );
  if (signal?.aborted) return { ...result, hits: [], truncated: true, earlyStopped: true };
  const hits = processed.filter((h): h is RgFileHit => h !== undefined);
  return changed ? { ...result, hits } : result;
}
