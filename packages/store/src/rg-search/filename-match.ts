import path from 'node:path';
import { DEFAULT_SNIPPET_IO_CONCURRENCY, runWithBoundedConcurrency } from '../deliverable-snippet.ts';
import { inferRgFileFormat, isBlockedSensitivePath } from '../rg-search-fallback.ts';
import { safeMtimeMsAsync } from './hit-formatting.ts';
import { appendRgGlobArgs, runRgProcess } from './process.ts';
import {
  DEFAULT_RG_MAX_FILES,
  DEFAULT_RG_TIMEOUT_MS,
  trimTrailingNewline,
  type RgFileHit,
  type RgSearchOptions,
  type RgSearchResult,
} from './types.ts';

const FILENAME_EXT_QUERY_RE = /^[^\s/\\*?+()[\]{}|^$]+\.[a-zA-Z][a-zA-Z0-9]{0,7}$/;
const FILEPATH_QUERY_RE = /^[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+$/;

export function looksLikeFileNameOrPathQuery(trimmed: string): boolean {
  if (!trimmed || trimmed.length > 260 || /\s/.test(trimmed)) return false;
  return FILENAME_EXT_QUERY_RE.test(trimmed) || FILEPATH_QUERY_RE.test(trimmed);
}

export async function runRgFilenameMatch(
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

export function mergeFilenameAndContentHits(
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
