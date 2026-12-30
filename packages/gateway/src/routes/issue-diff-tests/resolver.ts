import type { DatabaseSync } from 'node:sqlite';
import {
  queryIssueDiffTestMessages,
  safeParseJsonOrEmpty,
} from '../../../../store/src/index.ts';
import { resolveMetaStepsAsync } from '../../../../store/src/cas-ro.ts';
import {
  SHA256_HEX_RE,
  asObj,
  extractDiffTestTimelineEvents,
  type MessageMetaRow,
  type ResolveIssueDiffTestsParams,
} from './message-extractor.ts';
import {
  evaluateTestTimeline,
  type IssueDiffTestsState,
  type TimelineEvent,
} from './timeline.ts';

export type { ResolveIssueDiffTestsParams };

const MAX_MESSAGE_ROWS = 200;
const MAX_DIFF_TESTS_CACHE_ENTRIES = 256;
const DIFF_TESTS_CACHE_TTL_MS = 30_000;
const CAS_STEPS_ASYNC_CONCURRENCY = 8;

interface CachedDiffTestTimeline {
  expiresAt: number;
  events: TimelineEvent[];
}

const diffTestsTimelineCacheByDb = new WeakMap<DatabaseSync, Map<string, CachedDiffTestTimeline>>();

function getDiffTestsTimelineCache(db: DatabaseSync): Map<string, CachedDiffTestTimeline> {
  let cache = diffTestsTimelineCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    diffTestsTimelineCacheByDb.set(db, cache);
  }
  return cache;
}

function buildDiffTestsCacheKey(
  params: ResolveIssueDiffTestsParams,
  rows: readonly MessageMetaRow[],
): string {
  const newest = rows[0]!;
  const oldest = rows[rows.length - 1]!;
  let contentSig = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    contentSig = (contentSig * 31 + (r.meta?.length ?? 0) + (r.summary?.length ?? 0)) | 0;
  }
  return [
    params.issueId.trim().toUpperCase(),
    params.actorId,
    params.tracesDir ?? '',
    params.worktreeReal,
    params.repoTopLevel,
    params.rawWorktree ?? '',
    params.rawRepo ?? '',
    params.knownRoots.join('\x1f'),
    newest.id,
    String(newest.created_at),
    oldest.id,
    String(rows.length),
    String(contentSig),
  ].join('\0');
}

function storeCachedDiffTestTimeline(
  db: DatabaseSync,
  key: string,
  events: TimelineEvent[],
): void {
  const cache = getDiffTestsTimelineCache(db);
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { expiresAt: Date.now() + DIFF_TESTS_CACHE_TTL_MS, events });
  while (cache.size > MAX_DIFF_TESTS_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * Non-blocking async variant for Gateway HTTP diff routes: caches parsed test timelines
 * by `(issueId, actorId, latestMessageId, ...)` and hydrates externalized CAS step blobs
 * asynchronously via `resolveMetaStepsAsync` so Gateway's event loop never stalls.
 */
export async function resolveIssueDiffTestsAsync(
  params: ResolveIssueDiffTestsParams,
): Promise<IssueDiffTestsState> {
  const { db, tracesDir, issueId, actorId, head, headCommitMs, dirty } = params;
  const rows: MessageMetaRow[] | null = queryIssueDiffTestMessages(db, actorId, MAX_MESSAGE_ROWS);
  if (!rows || rows.length === 0) {
    return { state: 'unconfigured', head, checks: [] };
  }

  const cacheKey = buildDiffTestsCacheKey(params, rows);
  const cache = getDiffTestsTimelineCache(db);
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    cache.delete(cacheKey);
    cache.set(cacheKey, cached);
    return evaluateTestTimeline(cached.events, { head, headCommitMs, dirty });
  }

  const orderedRows = [...rows].reverse();
  const parsedMetaByRowIdx = orderedRows.map((row) => asObj(safeParseJsonOrEmpty(row.meta)) ?? {});
  const normalizedIssueId = issueId.trim().toUpperCase();
  const preResolvedStepsByRowIdx = new Map<number, unknown[] | undefined>();
  const casHydrationJobs: Array<{ rowIdx: number; meta: Record<string, unknown> }> = [];

  for (let rowIdx = 0; rowIdx < orderedRows.length; rowIdx += 1) {
    const row = orderedRows[rowIdx]!;
    if (row.role === 'tool' || row.kind === 'tool') continue;
    const meta = parsedMetaByRowIdx[rowIdx]!;
    const rowIssueRaw =
      typeof meta.issueId === 'string'
        ? meta.issueId
        : typeof meta.issue === 'string'
          ? meta.issue
          : null;
    if (rowIssueRaw && rowIssueRaw.trim() && rowIssueRaw.trim().toUpperCase() !== normalizedIssueId) {
      continue;
    }
    if (Array.isArray(meta.steps) && meta.steps.length > 0) {
      preResolvedStepsByRowIdx.set(rowIdx, meta.steps);
      continue;
    }
    const sha256 = typeof meta.stepsCasSha256 === 'string' ? meta.stepsCasSha256.trim() : '';
    if (sha256 && tracesDir && SHA256_HEX_RE.test(sha256)) {
      casHydrationJobs.push({ rowIdx, meta });
    } else {
      preResolvedStepsByRowIdx.set(rowIdx, undefined);
    }
  }

  if (casHydrationJobs.length > 0) {
    let cursor = 0;
    const workerCount = Math.min(CAS_STEPS_ASYNC_CONCURRENCY, casHydrationJobs.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < casHydrationJobs.length) {
          const job = casHydrationJobs[cursor++]!;
          const steps = await resolveMetaStepsAsync(job.meta, tracesDir);
          preResolvedStepsByRowIdx.set(job.rowIdx, steps);
        }
      }),
    );
  }

  const events = extractDiffTestTimelineEvents(
    orderedRows,
    params,
    parsedMetaByRowIdx,
    preResolvedStepsByRowIdx,
  );
  storeCachedDiffTestTimeline(db, cacheKey, events);
  return evaluateTestTimeline(events, { head, headCommitMs, dirty });
}
