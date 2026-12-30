import { normalizeSearchRoots } from '../rg-search-fallback.ts';
import {
  looksLikeFileNameOrPathQuery,
  mergeFilenameAndContentHits,
  runRgFilenameMatch,
} from './filename-match.ts';
import { parseMultiWordRgTerms, runMultiWordRgSearch } from './multi-word.ts';
import { runStreamingRgOnce } from './streaming.ts';
import {
  DEFAULT_RG_MAX_FILES,
  makeEmptyRgResult,
  type RgSearchOptions,
  type RgSearchResult,
} from './types.ts';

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
