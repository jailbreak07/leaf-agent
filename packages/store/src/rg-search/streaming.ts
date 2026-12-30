import {
  isBlockedSensitivePath,
  runBoundedNodeFallbackSearch,
} from '../rg-search-fallback.ts';
import {
  finalizeFileHitsAsync,
  postProcessHtmlFallbackHitsAsync,
} from './hit-formatting.ts';
import { buildRgArgs, runRgProcess } from './process.ts';
import {
  DEFAULT_RG_MAX_FILES,
  DEFAULT_RG_MAX_MATCHES_PER_FILE,
  DEFAULT_RG_TIMEOUT_MS,
  makeEmptyRgResult,
  trimTrailingNewline,
  type BuildRgArgsInternalOptions,
  type PendingFileEntry,
  type RgSearchOptions,
  type RgSearchResult,
  type RgSubmatch,
} from './types.ts';

export async function runStreamingRgOnce(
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
