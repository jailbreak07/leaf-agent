/**
 * Streaming ripgrep (`rg --json`) workspace file & document search
 *
 * Replaces the 74.7 MB `workspace_docs` + `workspace_docs_fts` SQLite sync table with
 * live, zero-bloat streaming search over scoped workspace roots.
 */

import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createUtf8LineDecoder, makeSnippet } from '../../platform/src/index.ts';
import { DEFAULT_SNIPPET_IO_CONCURRENCY, runWithBoundedConcurrency } from './deliverable-snippet.ts';
import { buildMultiLineSnippet, buildSnippetFromRgFile } from './rg-search-roots.ts';
import { buildHtmlSnippetForFile, extractCleanHtmlText } from './html-text-scanner.ts';
import {
  MAX_HTTP_SEARCH_GLOBS,
  MAX_HTTP_SEARCH_PATHS,
  collectAuthorizedSearchRoots,
  collectDefaultRgExcludeGlobs,
  inferRgFileFormat,
  isBlockedSensitivePath,
  isForbiddenSearchRoot,
  normalizeSearchRoots,
  resolveSearchRoots,
  runBoundedNodeFallbackSearch,
  splitSearchDirList,
  validateHttpSearchParams,
  type NormalizeSearchRootsOptions,
  type ValidateSearchParamsResult,
} from './rg-search-fallback.ts';

export {
  MAX_HTTP_SEARCH_GLOBS,
  MAX_HTTP_SEARCH_PATHS,
  collectAuthorizedSearchRoots,
  extractCleanHtmlText,
  isForbiddenSearchRoot,
  normalizeSearchRoots,
  resolveSearchRoots,
  splitSearchDirList,
  validateHttpSearchParams,
  type NormalizeSearchRootsOptions,
  type ValidateSearchParamsResult,
};

export const DEFAULT_RG_MAX_FILES = 30;
export const DEFAULT_RG_MAX_MATCHES_PER_FILE = 3;
export const DEFAULT_RG_MAX_FILE_SIZE = '2M';
export const DEFAULT_RG_TIMEOUT_MS = 5000;

const RG_REGEX_META_RE = /[\\^$.*+?()[\]{}|]/;
const FILENAME_EXT_QUERY_RE = /^[^\s/\\*?+()[\]{}|^$]+\.[a-zA-Z][a-zA-Z0-9]{0,7}$/;
const FILEPATH_QUERY_RE = /^[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+$/;
const CJK_CHAR_TEST_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// Bound both per-term rg passes and the combined argv for snippet extraction.
const MAX_MULTI_TERM_CLAUSES = 64;
const MAX_MULTI_TERM_BYTES = 16 * 1024;
const MAX_MULTI_TERM_CANDIDATE_FILES = 400;
const RG_FILE_CHUNK_SIZE = 100;
const MAX_NODE_FALLBACK_MULTIWORD_BYTES = 2 * 1024 * 1024;
const MAX_ASYNC_HTML_SNIPPET_READ_BYTES = 512 * 1024;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

export interface RgSubmatch {
  text: string;
  start: number;
  end: number;
}

export interface RgLineMatch {
  lineNumber: number;
  lineText: string;
  submatches: RgSubmatch[];
}

export interface RgContextLine {
  lineNumber: number;
  lineText: string;
}

export interface RgFileHit {
  filePath: string;
  fileName: string;
  fileFormat: string;
  title: string;
  snippet: string;
  lineNumber: number;
  matches: RgLineMatch[];
  contextLines: RgContextLine[];
  mtimeMs: number;
}

export interface RgSearchOptions {
  roots: readonly string[];
  word?: boolean;
  fixed?: boolean;
  ignoreCase?: boolean;
  globs?: readonly string[];
  context?: number;
  maxFiles?: number;
  maxMatchesPerFile?: number;
  maxFileSize?: string;
  timeoutMs?: number;
  rgBin?: string;
  signal?: AbortSignal;
}

export interface RgSearchResult {
  hits: RgFileHit[];
  truncated: boolean;
  earlyStopped: boolean;
  timedOut: boolean;
  partial: boolean;
  rgMissing: boolean;
  warnings: string[];
}

export interface ResolveSearchRootsOptions {
  /** Explicit `--path` targets (overrides default scoped roots). */
  paths?: readonly string[];
  /** When true (`--all-workspaces`), include all distinct absolute actor `work_dir` rows. */
  allWorkspaces?: boolean;
  /** Caller working directory (e.g. `ctxEnv.cwd`). */
  cwd?: string;
  /** Whether to fall back to `cwd` (default `true` for CLI; `false` for Gateway daemon). */
  allowCwdFallback?: boolean;
  /** Optional strict containment allowlist of authorized root directories (defense-in-depth). */
  allowedRoots?: readonly string[];
  /** Caller actor ID (prioritizes that actor's absolute `work_dir` if set). */
  actorId?: string;
  /** Extra configured roots (e.g. Gateway `workFileRoots`). */
  extraRoots?: readonly string[];
  /** Optional `env` override (reads `LEAF_SKILLS_DIR` if present). */
  env?: NodeJS.ProcessEnv;
}

function trimTrailingNewline(s: string): string {
  return s.replace(/\r?\n$/, '');
}

function buildMultiTermTextSnippet(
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

function parseMultiWordRgTerms(trimmed: string, opts: RgSearchOptions): string[] | null | { warning: string } {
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

interface BuildRgArgsInternalOptions {
  caseFlagOverride?: '-i' | '-s';
  skipGlobs?: boolean;
  maxMatchesOverride?: number;
}

function appendRgGlobArgs(args: string[], globs?: readonly string[]): void {
  for (const excludeGlob of collectDefaultRgExcludeGlobs(globs)) {
    args.push('-g', excludeGlob);
  }
  if (globs) {
    for (const glob of globs) {
      if (glob.trim()) args.push('-g', glob.trim());
    }
  }
}

function buildRgArgs(
  patterns: readonly string[],
  opts: RgSearchOptions,
  targets: readonly string[],
  internal: BuildRgArgsInternalOptions = {},
): string[] {
  const maxMatchesPerFile = Math.max(
    1,
    Math.min(internal.maxMatchesOverride ?? opts.maxMatchesPerFile ?? DEFAULT_RG_MAX_MATCHES_PER_FILE, 20),
  );
  const maxFileSize = opts.maxFileSize ?? DEFAULT_RG_MAX_FILE_SIZE;
  const args: string[] = [
    '--json',
    '--no-messages',
    '--max-filesize',
    maxFileSize,
    '--max-columns',
    '4096',
    '--max-columns-preview',
    '-m',
    String(maxMatchesPerFile),
    internal.caseFlagOverride ?? (opts.ignoreCase ? '-i' : '-S'),
  ];

  if (opts.word) args.push('-w');
  if (opts.fixed) args.push('-F');
  if (opts.context !== undefined && opts.context > 0) {
    args.push('-C', String(Math.min(10, Math.floor(opts.context))));
  }

  if (!internal.skipGlobs) {
    appendRgGlobArgs(args, opts.globs);
  }
  for (const pat of patterns) {
    args.push('-e', pat);
  }
  args.push('--', ...targets);
  return args;
}

interface PendingFileEntry {
  filePath: string;
  matches: RgLineMatch[];
  contextLines: RgContextLine[];
  blocked: boolean;
  counted: boolean;
}

async function safeMtimeMsAsync(filePath: string): Promise<number> {
  try {
    const st = await fsp.stat(filePath);
    return Number.isFinite(st.mtimeMs) ? Math.floor(st.mtimeMs) : 0;
  } catch {
    return 0;
  }
}

async function buildHtmlSnippetForFileAsync(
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

async function finalizeFileHitsAsync(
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

async function postProcessHtmlFallbackHitsAsync(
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

interface RgProcessOutcome {
  truncated: boolean;
  earlyStopped: boolean;
  timedOut: boolean;
  partial: boolean;
  rgMissing: boolean;
  stderrText: string;
  exitCode: number | null;
  warnings: string[];
}

function runRgProcess(
  rgBin: string,
  args: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  maxLineBytes: number,
  onLine: (line: string, stopEarly: () => void) => void,
): Promise<RgProcessOutcome> {
  return new Promise((resolve) => {
    let truncated = false;
    let earlyStopped = false;
    let timedOut = false;
    let settled = false;
    let stderrText = '';
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(rgBin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      resolve({
        truncated: false,
        earlyStopped: false,
        timedOut: false,
        partial: code !== 'ENOENT',
        rgMissing: code === 'ENOENT',
        stderrText: '',
        exitCode: null,
        warnings: code === 'ENOENT' ? [] : [err instanceof Error ? err.message : String(err)],
      });
      return;
    }

    const terminateChild = () => {
      if (child.killed) return;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore already-exited child
      }
      if (!killEscalationTimer) {
        killEscalationTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 250);
        killEscalationTimer.unref?.();
      }
    };

    const stopEarly = () => {
      truncated = true;
      earlyStopped = true;
      terminateChild();
    };

    const wallTimer = setTimeout(() => {
      timedOut = true;
      truncated = true;
      terminateChild();
    }, Math.max(50, timeoutMs));
    wallTimer.unref?.();

    if (signal) {
      if (signal.aborted) stopEarly();
      else signal.addEventListener('abort', stopEarly, { once: true });
    }

    const cleanupTimers = () => {
      clearTimeout(wallTimer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
      signal?.removeEventListener('abort', stopEarly);
    };

    const decoder = createUtf8LineDecoder((rawLine) => onLine(rawLine, stopEarly), { maxLineBytes });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (!earlyStopped && !timedOut) decoder.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < 8192) stderrText += chunk.toString('utf8');
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve({
        truncated,
        earlyStopped,
        timedOut,
        partial: err.code !== 'ENOENT',
        rgMissing: err.code === 'ENOENT',
        stderrText,
        exitCode: null,
        warnings: err.code === 'ENOENT' ? [] : [err.message],
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (!earlyStopped && !timedOut) decoder.flush();
      const warnings: string[] = [];
      const trimmedErr = stderrText.trim();
      if (trimmedErr) warnings.push(...trimmedErr.split(/\r?\n/).slice(0, 5));
      resolve({
        truncated,
        earlyStopped,
        timedOut,
        partial: code === 2 && !earlyStopped && !timedOut,
        rgMissing: false,
        stderrText,
        exitCode: code,
        warnings,
      });
    });
  });
}

async function runStreamingRgOnce(
  patterns: readonly string[],
  targets: readonly string[],
  opts: RgSearchOptions,
  queryForSnippet: string,
  internal: BuildRgArgsInternalOptions & { multiTerms?: readonly string[]; caseInsensitive?: boolean } = {},
): Promise<{ result: RgSearchResult; stderrText: string; exitCode: number | null }> {
  const rgBin = opts.rgBin ?? 'rg';
  const maxFiles = Math.max(1, opts.maxFiles ?? DEFAULT_RG_MAX_FILES);
  const timeoutMs = Math.max(50, opts.timeoutMs ?? DEFAULT_RG_TIMEOUT_MS);
  const hasContext = (opts.context ?? 0) > 0;
  const args = buildRgArgs(patterns, opts, targets, internal);
  const maxMatchesCap = opts.maxMatchesPerFile ?? DEFAULT_RG_MAX_MATCHES_PER_FILE;
  const fileMap = new Map<string, PendingFileEntry>();
  let matchedFileCount = 0;

  const getOrCreateEntry = (
    filePath: string,
    isMatchEvent: boolean,
    stopEarly: () => void,
  ): PendingFileEntry | null => {
    let entry = fileMap.get(filePath);
    if (!entry) {
      const blocked = isBlockedSensitivePath(filePath);
      if (!blocked && isMatchEvent && matchedFileCount >= maxFiles) {
        stopEarly();
        return null;
      }
      entry = { filePath, matches: [], contextLines: [], blocked, counted: false };
      fileMap.set(filePath, entry);
    }
    if (isMatchEvent && !entry.blocked && !entry.counted) {
      if (matchedFileCount >= maxFiles) {
        stopEarly();
        return null;
      }
      entry.counted = true;
      matchedFileCount += 1;
    }
    return entry;
  };

  if (opts.signal?.aborted) {
    return {
      result: makeEmptyRgResult({ truncated: true, earlyStopped: true }),
      stderrText: '',
      exitCode: null,
    };
  }
  const proc = await runRgProcess(rgBin, args, timeoutMs, opts.signal, 512 * 1024, (rawLine, stopEarly) => {
    if (!rawLine.trim()) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = parsed.type;
    const data = parsed.data as Record<string, unknown> | undefined;
    if (!data) return;
    const pathObj = data.path as { text?: string } | undefined;
    const filePath = typeof pathObj?.text === 'string' ? pathObj.text : '';
    if (!filePath) return;

    if (type === 'match') {
      const entry = getOrCreateEntry(filePath, true, stopEarly);
      if (!entry || entry.blocked) return;
      const linesObj = data.lines as { text?: string } | undefined;
      const lineText = trimTrailingNewline(typeof linesObj?.text === 'string' ? linesObj.text : '');
      const lineNumber = typeof data.line_number === 'number' ? data.line_number : 1;
      const rawSubs = Array.isArray(data.submatches) ? data.submatches : [];
      const submatches: RgSubmatch[] = [];
      for (const s of rawSubs) {
        if (!s || typeof s !== 'object') continue;
        const rec = s as { match?: { text?: string }; start?: number; end?: number };
        submatches.push({
          text: typeof rec.match?.text === 'string' ? rec.match.text : '',
          start: typeof rec.start === 'number' ? rec.start : 0,
          end: typeof rec.end === 'number' ? rec.end : 0,
        });
      }
      entry.matches.push({ lineNumber, lineText, submatches });
    } else if (type === 'context') {
      const entry = getOrCreateEntry(filePath, false, stopEarly);
      if (!entry || entry.blocked) return;
      const linesObj = data.lines as { text?: string } | undefined;
      const lineText = trimTrailingNewline(typeof linesObj?.text === 'string' ? linesObj.text : '');
      const lineNumber = typeof data.line_number === 'number' ? data.line_number : 1;
      entry.contextLines.push({ lineNumber, lineText });
    }
  });

  if (proc.rgMissing) {
    return {
      result: await postProcessHtmlFallbackHitsAsync(
        runBoundedNodeFallbackSearch(
          queryForSnippet,
          targets,
          opts,
          DEFAULT_RG_MAX_FILES,
          DEFAULT_RG_MAX_MATCHES_PER_FILE,
          internal.caseInsensitive,
        ),
        queryForSnippet,
        hasContext,
        opts.signal,
      ),
      stderrText: proc.stderrText,
      exitCode: null,
    };
  }

  if (opts.signal?.aborted) {
    return {
      result: {
        hits: [],
        truncated: true,
        earlyStopped: true,
        timedOut: proc.timedOut,
        partial: proc.partial,
        rgMissing: false,
        warnings: proc.warnings,
      },
      stderrText: proc.stderrText,
      exitCode: proc.exitCode,
    };
  }

  return {
    result: {
      hits: await finalizeFileHitsAsync(
        fileMap,
        hasContext,
        queryForSnippet,
        internal.multiTerms,
        internal.caseInsensitive ?? true,
        maxMatchesCap,
        opts.signal,
      ),
      truncated: proc.truncated,
      earlyStopped: proc.earlyStopped,
      timedOut: proc.timedOut,
      partial: proc.partial,
      rgMissing: false,
      warnings: proc.warnings,
    },
    stderrText: proc.stderrText,
    exitCode: proc.exitCode,
  };
}

interface RgFilesWithMatchesResult {
  files: string[];
  truncated: boolean;
  earlyStopped: boolean;
  timedOut: boolean;
  partial: boolean;
  rgMissing: boolean;
  warnings: string[];
}

async function runRgFilesWithMatches(
  term: string,
  targets: readonly string[],
  opts: RgSearchOptions,
  caseFlag: '-i' | '-s',
  maxCandidateFiles: number,
  timeoutMs: number,
  applyGlobs: boolean,
): Promise<RgFilesWithMatchesResult> {
  const rgBin = opts.rgBin ?? 'rg';
  const maxFileSize = opts.maxFileSize ?? DEFAULT_RG_MAX_FILE_SIZE;
  const args: string[] = [
    '--files-with-matches',
    '--no-messages',
    '--max-filesize',
    maxFileSize,
    caseFlag,
    '-F',
  ];
  if (opts.word) args.push('-w');
  if (applyGlobs) {
    appendRgGlobArgs(args, opts.globs);
  }
  args.push('-e', term, '--', ...targets);

  const files: string[] = [];
  const seen = new Set<string>();
  const proc = await runRgProcess(rgBin, args, timeoutMs, opts.signal, 64 * 1024, (rawLine, stopEarly) => {
    const filePath = trimTrailingNewline(rawLine).trim();
    if (!filePath || seen.has(filePath) || isBlockedSensitivePath(filePath)) return;
    if (files.length >= maxCandidateFiles) {
      stopEarly();
      return;
    }
    seen.add(filePath);
    files.push(filePath);
  });

  return {
    files,
    truncated: proc.truncated,
    earlyStopped: proc.earlyStopped,
    timedOut: proc.timedOut,
    partial: proc.partial,
    rgMissing: proc.rgMissing,
    warnings: proc.warnings,
  };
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

async function runMultiWordRgSearch(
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

function looksLikeFileNameOrPathQuery(trimmed: string): boolean {
  if (!trimmed || trimmed.length > 260 || /\s/.test(trimmed)) return false;
  return FILENAME_EXT_QUERY_RE.test(trimmed) || FILEPATH_QUERY_RE.test(trimmed);
}

async function runRgFilenameMatch(
  trimmed: string,
  targets: readonly string[],
  opts: RgSearchOptions,
): Promise<RgFileHit[]> {
  const rgBin = opts.rgBin ?? 'rg';
  const maxFiles = Math.max(1, opts.maxFiles ?? DEFAULT_RG_MAX_FILES);
  const timeoutMs = Math.max(50, Math.min(opts.timeoutMs ?? DEFAULT_RG_TIMEOUT_MS, 2000));
  const caseInsensitive = Boolean(opts.ignoreCase) || trimmed === trimmed.toLowerCase();
  const needleNorm = trimmed.replaceAll('\\', '/').replace(/^\.\//, '');
  const needleCmp = caseInsensitive ? needleNorm.toLowerCase() : needleNorm;
  const hasSlash = needleNorm.includes('/');

  const args: string[] = ['--files', '--no-messages'];
  appendRgGlobArgs(args, opts.globs);
  args.push('--', ...targets);

  const maxCandidates = Math.max(maxFiles * 4, 64);
  const candidates: Array<{ filePath: string; tier: number }> = [];
  const seen = new Set<string>();

  const proc = await runRgProcess(rgBin, args, timeoutMs, opts.signal, 64 * 1024, (rawLine, stopEarly) => {
    const filePath = trimTrailingNewline(rawLine).trim();
    if (!filePath || seen.has(filePath) || isBlockedSensitivePath(filePath)) return;
    const normPath = filePath.replaceAll('\\', '/');
    const baseName = path.posix.basename(normPath);
    const pathCmp = caseInsensitive ? normPath.toLowerCase() : normPath;
    const baseCmp = caseInsensitive ? baseName.toLowerCase() : baseName;

    let tier = -1;
    if (!hasSlash && baseCmp === needleCmp) {
      tier = 0;
    } else if (pathCmp === needleCmp || pathCmp.endsWith(`/${needleCmp}`)) {
      tier = 1;
    } else if (!opts.word && (baseCmp.includes(needleCmp) || pathCmp.includes(needleCmp))) {
      tier = 2;
    }
    if (tier === -1) return;

    seen.add(filePath);
    candidates.push({ filePath, tier });
    if (candidates.length >= maxCandidates) {
      stopEarly();
    }
  });

  if (proc.rgMissing || candidates.length === 0 || opts.signal?.aborted) return [];
  candidates.sort((a, b) => a.tier - b.tier || a.filePath.length - b.filePath.length || a.filePath.localeCompare(b.filePath));

  const topCandidates = candidates.slice(0, maxFiles);
  const resolved = await runWithBoundedConcurrency(
    topCandidates,
    DEFAULT_SNIPPET_IO_CONCURRENCY,
    async ({ filePath }): Promise<RgFileHit> => {
      const fileName = path.basename(filePath);
      return {
        filePath,
        fileName,
        fileFormat: inferRgFileFormat(filePath),
        title: fileName,
        snippet: filePath,
        lineNumber: 1,
        matches: [{ lineNumber: 1, lineText: filePath, submatches: [] }],
        contextLines: [],
        mtimeMs: await safeMtimeMsAsync(filePath),
      };
    },
    opts.signal,
  );
  if (opts.signal?.aborted) return [];
  return resolved.filter((h): h is RgFileHit => h !== undefined);
}

function mergeFilenameAndContentHits(
  filenameHits: readonly RgFileHit[],
  contentResult: RgSearchResult,
  maxFiles: number,
): RgSearchResult {
  if (filenameHits.length === 0) return contentResult;
  const contentByPath = new Map<string, RgFileHit>();
  for (const hit of contentResult.hits) {
    contentByPath.set(hit.filePath, hit);
  }
  const merged: RgFileHit[] = [];
  const seen = new Set<string>();
  let dropped = false;
  for (const fHit of filenameHits) {
    if (seen.has(fHit.filePath)) continue;
    if (merged.length >= maxFiles) {
      dropped = true;
      break;
    }
    seen.add(fHit.filePath);
    merged.push(contentByPath.get(fHit.filePath) ?? fHit);
  }
  for (const cHit of contentResult.hits) {
    if (seen.has(cHit.filePath)) continue;
    if (merged.length >= maxFiles) {
      dropped = true;
      break;
    }
    seen.add(cHit.filePath);
    merged.push(cHit);
  }
  return {
    ...contentResult,
    hits: merged,
    truncated: contentResult.truncated || dropped,
  };
}

function makeEmptyRgResult(overrides?: Partial<RgSearchResult>): RgSearchResult {
  return {
    hits: [],
    truncated: false,
    earlyStopped: false,
    timedOut: false,
    partial: false,
    rgMissing: false,
    warnings: [],
    ...overrides,
  };
}

/**
 * Streams ripgrep (`rg --json`) across the provided roots.
 * Supports multi-word file intersection (for space-separated non-regex queries),
 * concurrent `rg --files` filename matching for file/path queries,
 * clean HTML snippet extraction for `.html`/`.htm` files, and `-F` retry on regex parse errors.
 */
export async function searchWorkspaceFilesWithRg(
  query: string,
  opts: RgSearchOptions,
): Promise<RgSearchResult> {
  if (opts.signal?.aborted) {
    return makeEmptyRgResult({ truncated: true, earlyStopped: true });
  }
  const trimmed = query.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return makeEmptyRgResult();
  }

  const validRoots = normalizeSearchRoots(opts.roots);
  if (validRoots.length === 0) {
    return makeEmptyRgResult();
  }

  const multiTerms = parseMultiWordRgTerms(trimmed, opts);
  if (multiTerms && 'warning' in multiTerms) {
    return makeEmptyRgResult({ truncated: true, partial: true, warnings: [multiTerms.warning] });
  }
  if (multiTerms) {
    return runMultiWordRgSearch(trimmed, multiTerms, validRoots, opts);
  }

  const maxFiles = Math.max(1, opts.maxFiles ?? DEFAULT_RG_MAX_FILES);
  const filenamePromise = looksLikeFileNameOrPathQuery(trimmed)
    ? runRgFilenameMatch(trimmed, validRoots, opts)
    : null;

  const first = await runStreamingRgOnce([trimmed], validRoots, opts, trimmed);
  let contentResult = first.result;
  if (
    !opts.signal?.aborted &&
    !opts.fixed &&
    !first.result.rgMissing &&
    first.exitCode === 2 &&
    first.result.hits.length === 0 &&
    /regex parse error/i.test(first.stderrText)
  ) {
    const retry = await runStreamingRgOnce([trimmed], validRoots, { ...opts, fixed: true }, trimmed);
    contentResult = retry.result;
  }

  if (!filenamePromise) {
    return contentResult;
  }
  const filenameHits = await filenamePromise;
  if (opts.signal?.aborted) {
    return makeEmptyRgResult({ truncated: true, earlyStopped: true });
  }
  return mergeFilenameAndContentHits(filenameHits, contentResult, maxFiles);
}
