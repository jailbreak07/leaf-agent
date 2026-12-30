import fsp from 'node:fs/promises';
import { runBoundedNodeFallbackSearch } from '../rg-search-fallback.ts';
import { buildHtmlSnippetForFileAsync } from './hit-formatting.ts';
import { runRgFilesWithMatches } from './process.ts';
import { runStreamingRgOnce } from './streaming.ts';
import {
  DEFAULT_RG_MAX_FILES,
  DEFAULT_RG_MAX_MATCHES_PER_FILE,
  DEFAULT_RG_TIMEOUT_MS,
  makeEmptyRgResult,
  type RgFileHit,
  type RgSearchOptions,
  type RgSearchResult,
} from './types.ts';

const RG_REGEX_META_RE = /[\\^$.*+?()[\]{}|]/;
const CJK_CHAR_TEST_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// Bound both per-term rg passes and the combined argv for snippet extraction.
const MAX_MULTI_TERM_CLAUSES = 64;
const MAX_MULTI_TERM_BYTES = 16 * 1024;
const MAX_MULTI_TERM_CANDIDATE_FILES = 400;
const RG_FILE_CHUNK_SIZE = 100;
const MAX_NODE_FALLBACK_MULTIWORD_BYTES = 2 * 1024 * 1024;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

export function parseMultiWordRgTerms(
  trimmed: string,
  opts: RgSearchOptions,
): string[] | null | { warning: string } {
  if (opts.fixed) return null;
  if (RG_REGEX_META_RE.test(trimmed)) return null;
  const caseInsensitive = Boolean(opts.ignoreCase) || trimmed === trimmed.toLowerCase();
  const deduped: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  let i = 0;
  const n = trimmed.length;
  while (i < n) {
    while (i < n && /\s/.test(trimmed[i]!)) i += 1;
    if (i >= n) break;
    const quoted = trimmed[i] === '"';
    if (quoted) i += 1;
    const start = i;
    while (i < n && trimmed[i] !== '"' && (quoted || !/\s/.test(trimmed[i]!))) i += 1;
    const term = trimmed.slice(start, i).trim();
    if (quoted && i < n) i += 1;
    if (!term) continue;
    const key = caseInsensitive ? term.toLowerCase() : term;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(term);
    bytes += Buffer.byteLength(term);
    if (deduped.length > MAX_MULTI_TERM_CLAUSES || (deduped.length >= 2 && bytes > MAX_MULTI_TERM_BYTES)) {
      return {
        warning: `File search skipped. Use at most ${MAX_MULTI_TERM_CLAUSES} distinct terms totaling at most ${MAX_MULTI_TERM_BYTES} UTF-8 bytes.`,
      };
    }
  }
  return deduped.length >= 2 ? deduped : null;
}

function termSelectivityScore(term: string): number {
  let score = 0;
  for (const ch of term) {
    score += CJK_CHAR_TEST_RE.test(ch) ? 2 : 1;
  }
  return score;
}

function hasLinearTermMatch(haystack: string, needle: string, wholeWord: boolean): boolean {
  if (!needle) return false;
  if (!wholeWord) return haystack.includes(needle);
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) return false;
    const end = idx + needle.length;
    const prevCh = idx > 0 ? haystack[idx - 1]! : '';
    const nextCh = end < haystack.length ? haystack[end]! : '';
    if ((!prevCh || !WORD_CHAR_RE.test(prevCh)) && (!nextCh || !WORD_CHAR_RE.test(nextCh))) {
      return true;
    }
    pos = idx + 1;
  }
  return false;
}

async function runMultiWordNodeFallback(
  trimmed: string,
  anchorTerm: string,
  otherTerms: readonly string[],
  roots: readonly string[],
  opts: RgSearchOptions,
): Promise<RgSearchResult> {
  if (opts.signal?.aborted) {
    return makeEmptyRgResult({ truncated: true, earlyStopped: true, rgMissing: true });
  }
  const maxFiles = Math.max(1, opts.maxFiles ?? DEFAULT_RG_MAX_FILES);
  const hasContext = (opts.context ?? 0) > 0;
  const caseInsensitive = Boolean(opts.ignoreCase) || trimmed === trimmed.toLowerCase();
  const wholeWord = Boolean(opts.word);
  const base = runBoundedNodeFallbackSearch(
    anchorTerm,
    roots,
    { ...opts, maxFiles: MAX_MULTI_TERM_CANDIDATE_FILES, fixed: true },
    DEFAULT_RG_MAX_FILES,
    DEFAULT_RG_MAX_MATCHES_PER_FILE,
    caseInsensitive,
  );
  const normOthers = otherTerms.map((t) => (caseInsensitive ? t.toLowerCase() : t));
  const filtered: RgFileHit[] = [];
  let truncated = base.truncated;

  for (const hit of base.hits) {
    if (opts.signal?.aborted) {
      return { ...base, hits: [], truncated: true, earlyStopped: true };
    }
    try {
      const st = await fsp.stat(hit.filePath);
      if (!st.isFile() || st.size > MAX_NODE_FALLBACK_MULTIWORD_BYTES) continue;
      const content = await fsp.readFile(hit.filePath, { encoding: 'utf8', signal: opts.signal });
      const hay = caseInsensitive ? content.toLowerCase() : content;
      if (!normOthers.every((t) => hasLinearTermMatch(hay, t, wholeWord))) continue;
      if (filtered.length >= maxFiles) {
        truncated = true;
        break;
      }
      filtered.push(
        hit.fileFormat === 'html'
          ? {
              ...hit,
              snippet: (
                await buildHtmlSnippetForFileAsync(
                  hit.filePath,
                  hit.matches,
                  hit.contextLines,
                  hasContext,
                  trimmed,
                  opts.signal,
                )
              ).snippet,
            }
          : hit,
      );
    } catch {
      // skip unreadable file
    }
  }
  return {
    ...base,
    hits: filtered,
    truncated,
  };
}

export async function runMultiWordRgSearch(
  trimmed: string,
  terms: readonly string[],
  validRoots: readonly string[],
  opts: RgSearchOptions,
): Promise<RgSearchResult> {
  const maxFiles = Math.max(1, opts.maxFiles ?? DEFAULT_RG_MAX_FILES);
  const maxMatchesPerFile = Math.max(1, Math.min(opts.maxMatchesPerFile ?? DEFAULT_RG_MAX_MATCHES_PER_FILE, 20));
  const totalTimeoutMs = Math.max(100, opts.timeoutMs ?? DEFAULT_RG_TIMEOUT_MS);
  const deadlineMs = Date.now() + totalTimeoutMs;
  const caseInsensitive = Boolean(opts.ignoreCase) || trimmed === trimmed.toLowerCase();
  const caseFlag: '-i' | '-s' = caseInsensitive ? '-i' : '-s';

  const orderedTerms = terms
    .map((term, idx) => ({ term, idx, score: termSelectivityScore(term) }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((x) => x.term);
  const anchorTerm = orderedTerms[0]!;
  const otherTerms = orderedTerms.slice(1);

  const step1 = await runRgFilesWithMatches(
    anchorTerm,
    validRoots,
    opts,
    caseFlag,
    MAX_MULTI_TERM_CANDIDATE_FILES,
    deadlineMs - Date.now(),
    true,
  );
  if (step1.rgMissing) {
    return runMultiWordNodeFallback(trimmed, anchorTerm, otherTerms, validRoots, opts);
  }

  let candidateFiles = step1.files;
  let truncated = step1.truncated;
  let earlyStopped = step1.earlyStopped;
  let timedOut = step1.timedOut;
  let partial = step1.partial;
  const warnings = [...step1.warnings];

  if (opts.signal?.aborted) {
    return { hits: [], truncated: true, earlyStopped: true, timedOut, partial, rgMissing: false, warnings };
  }

  for (const term of otherTerms) {
    if (candidateFiles.length === 0) break;
    if (opts.signal?.aborted) {
      return { hits: [], truncated: true, earlyStopped: true, timedOut, partial, rgMissing: false, warnings };
    }
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 20) {
      return { hits: [], truncated: true, earlyStopped, timedOut: true, partial, rgMissing: false, warnings };
    }
    const nextFiles: string[] = [];
    const seenNext = new Set<string>();
    for (let offset = 0; offset < candidateFiles.length; offset += RG_FILE_CHUNK_SIZE) {
      if (opts.signal?.aborted) {
        return { hits: [], truncated: true, earlyStopped: true, timedOut, partial, rgMissing: false, warnings };
      }
      const chunkTimeout = deadlineMs - Date.now();
      if (chunkTimeout <= 20) {
        return { hits: [], truncated: true, earlyStopped, timedOut: true, partial, rgMissing: false, warnings };
      }
      const chunk = candidateFiles.slice(offset, offset + RG_FILE_CHUNK_SIZE);
      const res = await runRgFilesWithMatches(term, chunk, opts, caseFlag, chunk.length, chunkTimeout, false);
      if (res.timedOut) timedOut = true;
      if (res.earlyStopped) earlyStopped = true;
      if (res.truncated) truncated = true;
      if (res.partial) partial = true;
      if (res.warnings.length > 0 && warnings.length < 5) warnings.push(...res.warnings.slice(0, 5 - warnings.length));
      if (opts.signal?.aborted) {
        return { hits: [], truncated: true, earlyStopped: true, timedOut, partial, rgMissing: false, warnings };
      }
      if (res.timedOut) {
        return { hits: [], truncated: true, earlyStopped, timedOut: true, partial, rgMissing: false, warnings };
      }
      for (const f of res.files) {
        if (!seenNext.has(f)) {
          seenNext.add(f);
          nextFiles.push(f);
        }
      }
    }
    candidateFiles = nextFiles;
  }

  if (candidateFiles.length === 0) {
    return { hits: [], truncated, earlyStopped, timedOut, partial, rgMissing: false, warnings };
  }

  if (candidateFiles.length > maxFiles) {
    truncated = true;
    candidateFiles = candidateFiles.slice(0, maxFiles);
  }

  const hits: RgFileHit[] = [];
  const extractMaxMatches = Math.min(20, Math.max(maxMatchesPerFile, terms.length * 3));
  for (let offset = 0; offset < candidateFiles.length; offset += RG_FILE_CHUNK_SIZE) {
    if (opts.signal?.aborted) {
      earlyStopped = true;
      truncated = true;
      break;
    }
    const chunkTimeout = deadlineMs - Date.now();
    if (chunkTimeout <= 20) {
      timedOut = true;
      truncated = true;
      break;
    }
    const chunk = candidateFiles.slice(offset, offset + RG_FILE_CHUNK_SIZE);
    const extracted = await runStreamingRgOnce(
      terms,
      chunk,
      { ...opts, fixed: true, maxFiles: chunk.length, timeoutMs: chunkTimeout },
      trimmed,
      {
        caseFlagOverride: caseFlag,
        skipGlobs: true,
        maxMatchesOverride: extractMaxMatches,
        multiTerms: terms,
        caseInsensitive,
      },
    );
    if (extracted.result.timedOut) timedOut = true;
    if (extracted.result.earlyStopped) earlyStopped = true;
    if (extracted.result.truncated) truncated = true;
    if (extracted.result.partial) partial = true;
    if (extracted.result.warnings.length > 0 && warnings.length < 5) {
      warnings.push(...extracted.result.warnings.slice(0, 5 - warnings.length));
    }
    hits.push(...extracted.result.hits);
  }

  return {
    hits: hits.slice(0, maxFiles),
    truncated,
    earlyStopped,
    timedOut,
    partial,
    rgMissing: false,
    warnings,
  };
}
