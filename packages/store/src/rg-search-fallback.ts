/**
 * Bounded pure-Node fallback file scanner for `rg-search.ts` when `rg` binary is missing (`ENOENT`).
 * Re-exports root-resolution and security-containment helpers from `rg-search-roots.ts`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { globPatternToRegex } from '../../platform/src/index.ts';
import type {
  RgContextLine,
  RgFileHit,
  RgLineMatch,
  RgSearchOptions,
  RgSearchResult,
  RgSubmatch,
} from './rg-search.ts';
import {
  MAX_HTTP_SEARCH_GLOBS,
  MAX_HTTP_SEARCH_PATHS,
  buildSnippetFromRgFile,
  collectAuthorizedSearchRoots,
  collectDefaultRgExcludeGlobs,
  globReferencesDirName,
  inferRgFileFormat,
  isBlockedSensitivePath,
  isForbiddenSearchRoot,
  normalizeSearchRoots,
  resolveSearchRoots,
  safeMtimeMs,
  safeRealPath,
  splitSearchDirList,
  validateHttpSearchParams,
  type NormalizeSearchRootsOptions,
  type ValidateSearchParamsResult,
} from './rg-search-roots.ts';

export {
  MAX_HTTP_SEARCH_GLOBS,
  MAX_HTTP_SEARCH_PATHS,
  collectAuthorizedSearchRoots,
  collectDefaultRgExcludeGlobs,
  globReferencesDirName,
  inferRgFileFormat,
  isBlockedSensitivePath,
  isForbiddenSearchRoot,
  normalizeSearchRoots,
  resolveSearchRoots,
  safeMtimeMs,
  safeRealPath,
  splitSearchDirList,
  validateHttpSearchParams,
  type NormalizeSearchRootsOptions,
  type ValidateSearchParamsResult,
};

const FALLBACK_MAX_FILES_SCANNED = 400;
const FALLBACK_MAX_FILE_BYTES = 256 * 1024;
const FALLBACK_MAX_DEPTH = 6;
const SKIP_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.worktrees',
  '.venv',
  'venv',
  'dist',
  'target',
  '.next',
  '.turbo',
  '__pycache__',
  '.vite-temp',
]);

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function matchesGlobFilters(filePath: string, globs?: readonly string[]): boolean {
  if (!globs || globs.length === 0) return true;
  const normalized = filePath.replaceAll('\\', '/');
  const base = path.basename(normalized);
  const includes: RegExp[] = [];
  const excludes: RegExp[] = [];

  for (const raw of globs) {
    const g = raw.trim();
    if (!g) continue;
    if (g.startsWith('!')) {
      excludes.push(globPatternToRegex(g.slice(1)));
    } else {
      includes.push(globPatternToRegex(g));
    }
  }
  for (const ex of excludes) {
    if (ex.test(normalized) || ex.test(base)) return false;
  }
  if (includes.length === 0) return true;
  return includes.some((inc) => inc.test(normalized) || inc.test(base));
}

function findLinearSubmatches(
  lineText: string,
  needle: string,
  caseInsensitive: boolean,
  wholeWord: boolean,
): RgSubmatch[] {
  if (!needle) return [];
  const haystack = caseInsensitive ? lineText.toLowerCase() : lineText;
  const query = caseInsensitive ? needle.toLowerCase() : needle;
  const submatches: RgSubmatch[] = [];
  let pos = 0;

  while (pos <= haystack.length - query.length) {
    const idx = haystack.indexOf(query, pos);
    if (idx === -1) break;
    const end = idx + query.length;
    let ok = true;
    if (wholeWord) {
      const prevCh = idx > 0 ? lineText[idx - 1]! : '';
      const nextCh = end < lineText.length ? lineText[end]! : '';
      if ((prevCh && WORD_CHAR_RE.test(prevCh)) || (nextCh && WORD_CHAR_RE.test(nextCh))) {
        ok = false;
      }
    }
    if (ok) {
      submatches.push({ text: lineText.slice(idx, end), start: idx, end });
      pos = end;
    } else {
      pos = idx + 1;
    }
  }
  return submatches;
}

/**
 * Bounded pure-Node fallback used ONLY when `rg` binary is missing (`ENOENT`).
 * Uses linear-time fixed/whole-word substring matching (zero backtracking `new RegExp(untrusted)`).
 */
export function runBoundedNodeFallbackSearch(
  query: string,
  roots: readonly string[],
  opts: RgSearchOptions,
  defaultMaxFiles: number,
  defaultMaxMatchesPerFile: number,
  caseInsensitiveOverride?: boolean,
): RgSearchResult {
  const maxFiles = Math.max(1, opts.maxFiles ?? defaultMaxFiles);
  const maxMatchesPerFile = Math.max(1, opts.maxMatchesPerFile ?? defaultMaxMatchesPerFile);
  const ctxLines = Math.max(0, Math.min(10, Math.floor(opts.context ?? 0)));
  const caseInsensitive =
    caseInsensitiveOverride !== undefined
      ? caseInsensitiveOverride
      : Boolean(opts.ignoreCase) || query === query.toLowerCase();
  const wholeWord = Boolean(opts.word);
  const positiveGlobs = (opts.globs ?? [])
    .map((g) => g.trim())
    .filter((g) => g.length > 0 && !g.startsWith('!'));
  const hits: RgFileHit[] = [];
  let scannedFiles = 0;
  let truncated = false;

  const scanFile = (filePath: string) => {
    if (scannedFiles >= FALLBACK_MAX_FILES_SCANNED) {
      truncated = true;
      return;
    }
    if (isBlockedSensitivePath(filePath)) return;
    if (!matchesGlobFilters(filePath, opts.globs)) return;
    scannedFiles += 1;

    let st: fs.Stats;
    try {
      st = fs.statSync(filePath);
      if (!st.isFile() || st.size === 0 || st.size > FALLBACK_MAX_FILE_BYTES) return;
    } catch {
      return;
    }

    let buf: Buffer;
    try {
      buf = fs.readFileSync(filePath);
    } catch {
      return;
    }
    const probeLen = Math.min(buf.length, 4096);
    for (let i = 0; i < probeLen; i += 1) {
      if (buf[i] === 0) return;
    }

    const lines = buf.toString('utf8').split(/\r?\n/);
    const matches: RgLineMatch[] = [];
    const contextMap = new Map<number, string>();

    for (let i = 0; i < lines.length; i += 1) {
      if (matches.length >= maxMatchesPerFile) break;
      const lineText = lines[i]!;
      const submatches = findLinearSubmatches(lineText, query, caseInsensitive, wholeWord);
      if (submatches.length > 0) {
        matches.push({ lineNumber: i + 1, lineText, submatches });
        if (ctxLines > 0) {
          for (let d = -ctxLines; d <= ctxLines; d += 1) {
            if (d === 0) continue;
            const ci = i + d;
            if (ci >= 0 && ci < lines.length) {
              contextMap.set(ci + 1, lines[ci]!);
            }
          }
        }
      }
    }

    if (matches.length > 0) {
      if (hits.length >= maxFiles) {
        truncated = true;
        return;
      }
      const contextLines: RgContextLine[] = [...contextMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([lineNumber, lineText]) => ({ lineNumber, lineText }));
      const fileName = path.basename(filePath);
      hits.push({
        filePath,
        fileName,
        fileFormat: inferRgFileFormat(filePath),
        title: fileName,
        snippet: buildSnippetFromRgFile(matches, contextLines, ctxLines > 0, 'utf16'),
        lineNumber: matches[0]!.lineNumber,
        matches,
        contextLines,
        mtimeMs: Math.floor(st.mtimeMs),
      });
    }
  };

  const walk = (dir: string, depth: number) => {
    if (depth > FALLBACK_MAX_DEPTH || truncated || scannedFiles >= FALLBACK_MAX_FILES_SCANNED) {
      if (scannedFiles >= FALLBACK_MAX_FILES_SCANNED) truncated = true;
      return;
    }
    if (isBlockedSensitivePath(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (truncated || scannedFiles >= FALLBACK_MAX_FILES_SCANNED) {
        if (scannedFiles >= FALLBACK_MAX_FILES_SCANNED) truncated = true;
        return;
      }
      const explicitlyTargetedDir =
        ent.isDirectory() && positiveGlobs.some((g) => globReferencesDirName(g, ent.name));
      if (!explicitlyTargetedDir && (ent.name.startsWith('.') || SKIP_DIR_NAMES.has(ent.name))) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        scanFile(full);
      }
    }
  };

  for (const root of roots) {
    if (truncated || scannedFiles >= FALLBACK_MAX_FILES_SCANNED) {
      if (scannedFiles >= FALLBACK_MAX_FILES_SCANNED) truncated = true;
      break;
    }
    try {
      const st = fs.statSync(root);
      if (st.isFile()) scanFile(root);
      else if (st.isDirectory()) walk(root, 0);
    } catch {
      // ignore inaccessible root
    }
  }

  return {
    hits,
    truncated,
    earlyStopped: truncated && hits.length >= maxFiles,
    timedOut: false,
    partial: false,
    rgMissing: true,
    warnings: ['ripgrep (rg) binary not found in PATH; used bounded Node fallback scanner'],
  };
}
