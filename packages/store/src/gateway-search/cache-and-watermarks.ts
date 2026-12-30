import {
  normalizeSearchQuery,
  parseSearchScopes,
} from '../../../platform/src/index.ts';
import { isDenseSearchEnabled } from '../context-embeddings.ts';
import { getCachedPreparedStatement, readDbVersionSnapshot } from '../db.ts';
import type { ReadOnlyStoreContext } from '../watermarks.ts';
import { normalizeExplicitIssueLookup, parseCursorOffset } from './query-helpers.ts';
import {
  MAX_SEARCH_OFFSET,
  type ParsedSearchInputs,
  type SearchCacheEntry,
  type SearchExecution,
  type SearchQueryOptions,
} from './types.ts';

const SEARCH_CACHE_MAX_ENTRIES = 64;
const CONSOLE_SEARCH_CACHE_TTL_MS = 250;

export function makeEmptySearchExecution(): SearchExecution {
  return {
    result: { hits: [], next: null, truncated: false },
    diagnostics: {
      usedDense: false,
      fallbackReason: null,
      filteredInvalidatedCount: 0,
      childToParentMap: new Map(),
      parentProtectionKeys: new Set(),
    },
  };
}

export function computeDbWatermarkKey(ctx: ReadOnlyStoreContext): string | null {
  // data_version sees other connections' commits. total_changes() also sees
  // writes on a shared handle, but does not rewind on ROLLBACK. Never publish
  // transaction-local reads to the cache.
  if (ctx.db.isTransaction) return null;
  const version = readDbVersionSnapshot(ctx.db);
  if (!version) return null;
  const { dataVersion, schemaVersion, totalChanges } = version;
  return `${ctx.getDbEpoch() ?? ''}:${dataVersion}:${schemaVersion}:${totalChanges}`;
}

export function computeSearchScopeWatermarkKey(
  ctx: ReadOnlyStoreContext,
  scopes: ReadonlySet<string>,
): string | null {
  if (ctx.db.isTransaction) return null;

  // Workspace file search and deliverables can change outside the SQLite tails used
  // below. Keep the old full-database revision for those scopes and for unmigrated DBs.
  const supportedScopes = new Set(['issues', 'inbox', 'messages', 'memories']);
  for (const scope of scopes) {
    if (!supportedScopes.has(scope)) return computeDbWatermarkKey(ctx);
  }
  const version = readDbVersionSnapshot(ctx.db);
  if (!version) return computeDbWatermarkKey(ctx);

  const tail = (sql: string, column: string): number | null => {
    const stmt = getCachedPreparedStatement(ctx.db, sql);
    if (!stmt) return null;
    try {
      const row = stmt.get() as Record<string, unknown> | undefined;
      const value = Number(row?.[column] ?? 0);
      return Number.isFinite(value) ? Math.trunc(value) : null;
    } catch {
      return null;
    }
  };

  const parts: string[] = [];
  const addTail = (label: string, sql: string, column: string): boolean => {
    const value = tail(sql, column);
    if (value === null) return false;
    parts.push(`${label}=${value}`);
    return true;
  };
  const addCompositeTail = (label: string, sql: string, columns: readonly string[]): boolean => {
    const stmt = getCachedPreparedStatement(ctx.db, sql);
    if (!stmt) return false;
    try {
      const row = stmt.get() as Record<string, unknown> | undefined;
      const values = columns.map((column) => Number(row?.[column] ?? 0));
      if (values.some((value) => !Number.isFinite(value))) return false;
      parts.push(`${label}=${values.map((value) => Math.trunc(value)).join(':')}`);
      return true;
    } catch {
      return false;
    }
  };

  // Actor visibility and graph/temporal edges affect scoped result membership even
  // when the lexical hit table itself is unchanged.
  if (!addTail('actors', 'SELECT COALESCE(MAX(rowid), 0) AS tail FROM actors', 'tail')) {
    return computeDbWatermarkKey(ctx);
  }
  if (!addTail('actor_sync', "SELECT COALESCE(MAX(seq), 0) AS tail FROM sync_actions WHERE entity_type = 'actor'", 'tail')) {
    return computeDbWatermarkKey(ctx);
  }
  if (!addCompositeTail(
    'edges',
    'SELECT COALESCE(MAX(updated_at), 0) AS updated, COUNT(*) AS count FROM search_edges',
    ['updated', 'count'],
  )) {
    return computeDbWatermarkKey(ctx);
  }
  if (!addCompositeTail(
    'temporal',
    'SELECT COALESCE(MAX(updated_at), 0) AS updated, COUNT(*) AS count FROM search_temporal',
    ['updated', 'count'],
  )) {
    return computeDbWatermarkKey(ctx);
  }

  const needsMessages = scopes.has('messages') || scopes.has('memories');
  if (needsMessages) {
    if (!addTail('messages', 'SELECT COALESCE(MAX(rowid), 0) AS tail FROM messages_meta', 'tail')) {
      return computeDbWatermarkKey(ctx);
    }
    if (!addTail('message_sync', "SELECT COALESCE(MAX(seq), 0) AS tail FROM sync_actions WHERE entity_type = 'message'", 'tail')) {
      return computeDbWatermarkKey(ctx);
    }
  }
  if (scopes.has('issues')) {
    if (!addTail('issues', 'SELECT COALESCE(MAX(rowid), 0) AS tail FROM issues', 'tail')) {
      return computeDbWatermarkKey(ctx);
    }
    if (!addTail('issue_sync', "SELECT COALESCE(MAX(seq), 0) AS tail FROM sync_actions WHERE entity_type = 'issue'", 'tail')) {
      return computeDbWatermarkKey(ctx);
    }
  }
  if (scopes.has('inbox')) {
    if (!addTail('inbox', 'SELECT COALESCE(MAX(seq), 0) AS tail FROM inbox', 'tail')) {
      return computeDbWatermarkKey(ctx);
    }
    if (!addTail('inbox_sync', "SELECT COALESCE(MAX(seq), 0) AS tail FROM sync_actions WHERE entity_type = 'inbox'", 'tail')) {
      return computeDbWatermarkKey(ctx);
    }
  }

  return `${ctx.getDbEpoch() ?? ''}:${version.schemaVersion}:${parts.join('|')}`;
}

export function buildSearchCacheKey(
  parsed: ParsedSearchInputs,
  opts: SearchQueryOptions,
  mode: 'sync' | 'async',
): string {
  const {
    rawFixedQuery,
    trimmed,
    safeLimit,
    offset,
    scopes,
  } = parsed;
  return JSON.stringify([
    safeLimit,
    offset,
    [...scopes].sort(),
    mode === 'async' && scopes.has('docs'),
    Boolean(opts.consoleFeed),
    Boolean(opts.fixed),
    Boolean(opts.word),
    Boolean(opts.ignoreCase),
    opts.globs ?? [],
    opts.paths ?? [],
    Boolean(opts.allWorkspaces),
    opts.cwd ?? null,
    Boolean(opts.allowCwdFallback),
    opts.allowedRoots ?? [],
    opts.extraRoots ?? [],
    opts.context ?? null,
    opts.rgBin ?? null,
    opts.timeoutMs ?? null,
    opts.actorId ?? null,
    opts.excludeSelfTurnId ?? null,
    opts.asOfTs ?? null,
    Boolean(opts.includeInvalidated),
    Boolean(opts.excludeCancelledIssues),
    Boolean(opts.enableMmr),
    opts.mmrLambda ?? null,
    Boolean(opts.disableGraph),
    rawFixedQuery ?? trimmed,
  ]);
}

export function canCacheSearch(
  parsed: ParsedSearchInputs,
  opts: SearchQueryOptions,
): boolean {
  if (opts.semanticRetriever || isDenseSearchEnabled(opts.dense, opts.env)) return false;
  if (opts.env && opts.env !== process.env) return false;
  // Console search may include live workspace files. Its short TTL is intentional
  // because scheduled inbox rows can become visible as time advances without a DB
  // commit. Non-console searches with a docs scope remain uncached because files
  // have no SQLite freshness token.
  return opts.consoleFeed || !parsed.scopes.has('docs');
}

export function readSearchCacheEntry(
  cache: Map<string, SearchCacheEntry>,
  cacheKey: string,
  now: number,
  consoleFeed: boolean,
  watermarkKey: string,
): SearchCacheEntry | null {
  const entry = cache.get(cacheKey);
  if (!entry) return null;
  if (entry.watermarkKey !== watermarkKey) {
    cache.delete(cacheKey);
    return null;
  }
  if (consoleFeed && now - entry.createdAt >= CONSOLE_SEARCH_CACHE_TTL_MS) {
    cache.delete(cacheKey);
    return null;
  }
  return entry;
}

export function writeSearchCacheEntry(
  cache: Map<string, SearchCacheEntry>,
  cacheKey: string,
  execution: SearchExecution,
  now: number,
  watermarkKey: string,
): void {
  if (cache.size >= SEARCH_CACHE_MAX_ENTRIES && !cache.has(cacheKey)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.delete(cacheKey);
  cache.set(cacheKey, { ...execution, createdAt: now, watermarkKey });
}

export function parseSearchInputs(
  query: string,
  limit: number,
  scope: string | null | undefined,
  opts: SearchQueryOptions,
  defaultRoots?: readonly string[],
): ParsedSearchInputs | { offsetCapped: true; offset: number } | null {
  const lookupQuery = opts.fixed ? query : normalizeExplicitIssueLookup(query);
  const rawFixedQuery = opts.fixed ? lookupQuery.trim() : undefined;
  const trimmed = normalizeSearchQuery(lookupQuery);
  if (!trimmed || (opts.fixed && rawFixedQuery!.includes('\0'))) return null;
  const safeLimit = Math.max(1, Math.min(limit, 200));
  const offset = parseCursorOffset(opts.cursor);
  if (offset >= MAX_SEARCH_OFFSET) return { offsetCapped: true, offset };
  const scopes = parseSearchScopes(scope);
  const candidateLimit = Math.max(safeLimit + offset + 1, 30);
  const effectiveScopeOpts =
    opts.extraRoots === undefined && defaultRoots !== undefined
      ? { ...opts, extraRoots: defaultRoots }
      : opts;
  return { rawFixedQuery, trimmed, safeLimit, offset, scopes, candidateLimit, effectiveScopeOpts };
}
