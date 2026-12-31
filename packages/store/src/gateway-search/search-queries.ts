import { resolveSqliteDbFilePath, withPinnedDbSchema } from '../db.ts';
import {
  RecordReadOnlyReader,
  type RoNoteView,
  type RoRecordReadView,
} from '../gateway-record-ro.ts';
import { collectAuthorizedSearchRoots } from '../rg-search.ts';
import type { ReadOnlyStoreContext } from '../watermarks.ts';
import { executeSearchAsyncPipeline } from './async-executor.ts';
import {
  buildSearchCacheKey,
  canCacheSearch,
  computeSearchScopeWatermarkKey,
  makeEmptySearchExecution,
  parseSearchInputs,
  readSearchCacheEntry,
  writeSearchCacheEntry,
} from './cache-and-watermarks.ts';
import { finalizeSearchPipeline } from './finalize-pipeline.ts';
import { makeOffsetCappedSearchResult } from './query-helpers.ts';
import { queryDbSearchScopes } from './scope-executors.ts';
import { SearchDbWorkerClient } from './search-worker.ts';
import { prepareSearchStatements } from './sql-and-statements.ts';
import type {
  InFlightSearchEntry,
  ParsedSearchInputs,
  PreparedSearchStatements,
  RoSearchResult,
  SearchCacheEntry,
  SearchExecution,
  SearchExecutionDiagnostics,
  SearchQueryOptions,
  SearchReadOnlyOptions,
} from './types.ts';

export class SearchReadOnlyQueries<TFile = unknown> {
  private readonly ctx: ReadOnlyStoreContext;
  private readonly defaultRoots?: readonly string[];
  private readonly records: RecordReadOnlyReader<TFile>;
  private readonly stmts: PreparedSearchStatements;
  private readonly dbWorker: SearchDbWorkerClient | null;
  private readonly detachCloseListener: () => void;

  private readonly searchCache = new Map<string, SearchCacheEntry>();
  private readonly searchInFlight = new Map<string, InFlightSearchEntry>();

  constructor(ctx: ReadOnlyStoreContext, opts: SearchReadOnlyOptions<TFile> = {}) {
    this.ctx = ctx;
    this.defaultRoots = opts.defaultRoots;
    this.records = new RecordReadOnlyReader<TFile>(ctx, {
      getIssueSummaryById: opts.getIssueSummaryById,
      extractFileLinks: opts.extractFileLinks,
    });
    this.stmts = prepareSearchStatements(ctx.db);
    const dbFilePath = opts.offloadDbSearch ? resolveSqliteDbFilePath(ctx.db) : null;
    this.dbWorker = dbFilePath
      ? new SearchDbWorkerClient({ dbPath: dbFilePath, tracesDir: ctx.tracesDir })
      : null;
    this.detachCloseListener = this.dbWorker
      ? ctx.onClose(() => this.close())
      : () => {};
  }

  close(): void {
    this.detachCloseListener();
    this.dbWorker?.close();
  }

  getAuthorizedSearchRoots(extraRoots?: readonly string[], env?: NodeJS.ProcessEnv): string[] {
    return collectAuthorizedSearchRoots(this.ctx.db, extraRoots ?? this.defaultRoots, env);
  }

  /**
   * Synchronous DB-only search across SQLite scopes (`issues`, `inbox`, `memories`,
   * `deliverables`, `messages`) + deterministic `A4+` 1-hop entity graph and bitemporal
   * `[valid_at, invalid_at)` protection, fused via RRF (`k = 60`).
   * Use `searchAsync` to include live streaming `rg --json` workspace file/doc search
   * and optional `B3+` 384d Int8 semantic vector retrieval.
   */
  search(
    query: string,
    limit = 20,
    scope?: string | null,
    opts: SearchQueryOptions = {},
  ): RoSearchResult {
    return withPinnedDbSchema(this.ctx.db, () => {
      const parsed = parseSearchInputs(query, limit, scope, opts, this.defaultRoots);
      if (!parsed) return { hits: [], next: null, truncated: false };
      if ('offsetCapped' in parsed) return makeOffsetCappedSearchResult(parsed.offset);
      const { rawFixedQuery, trimmed, safeLimit, offset, scopes, candidateLimit, effectiveScopeOpts } = parsed;

      const watermarkKey = canCacheSearch(parsed, opts)
        ? computeSearchScopeWatermarkKey(this.ctx, parsed.scopes)
        : null;
      const cacheable = watermarkKey !== null;
      const cacheKey = cacheable ? buildSearchCacheKey(parsed, opts, 'sync') : null;
      if (cacheKey) {
        const hit = readSearchCacheEntry(
          this.searchCache,
          cacheKey,
          Date.now(),
          Boolean(opts.consoleFeed),
          watermarkKey!,
        );
        if (hit) return hit.result;
      }

      const scopeRes = queryDbSearchScopes(
        this.ctx,
        this.stmts,
        trimmed,
        scopes,
        candidateLimit,
        effectiveScopeOpts,
        undefined,
        rawFixedQuery,
      );

      const execution = finalizeSearchPipeline(this.ctx, this.defaultRoots, {
        ...scopeRes,
        trimmed,
        scopes,
        safeLimit,
        offset,
        candidateLimit,
        anyTruncated: scopeRes.anyScopeTruncated,
        opts,
      });

      if (cacheKey) writeSearchCacheEntry(this.searchCache, cacheKey, execution, Date.now(), watermarkKey!);
      return execution.result;
    });
  }

  /**
   * Full unified search: runs SQLite FTS5 v2 DB scopes + live streaming `rg --json`
   * workspace file/doc search (when `docs` scope is active) + `A4+` deterministic
   * 1-hop entity graph & valid-time protection (plus optional `semanticRetriever` hook),
   * fused via RRF (`k = 60`).
   */
  async searchAsync(
    query: string,
    limit = 20,
    scope?: string | null,
    opts: SearchQueryOptions = {},
    onDiagnostics?: (diag: SearchExecutionDiagnostics) => void,
  ): Promise<RoSearchResult> {
    const parsed = parseSearchInputs(query, limit, scope, opts, this.defaultRoots);
    if (!parsed) return { hits: [], next: null, truncated: false };
    if ('offsetCapped' in parsed) return makeOffsetCappedSearchResult(parsed.offset);
    // Callbacks belong to individual callers, including cache hits and joiners.
    // A throwing callback must not reject the shared task for other callers.
    const execution = await this.getSearchExecution(parsed, opts);
    onDiagnostics?.(execution.diagnostics);
    return execution.result;
  }

  private getSearchExecution(
    parsed: ParsedSearchInputs,
    opts: SearchQueryOptions,
  ): Promise<SearchExecution> {
    if (opts.signal?.aborted) return Promise.resolve(makeEmptySearchExecution());
    const wmKey = canCacheSearch(parsed, opts)
      ? computeSearchScopeWatermarkKey(this.ctx, parsed.scopes)
      : null;
    if (wmKey === null) {
      return executeSearchAsyncPipeline(this.ctx, this.stmts, this.defaultRoots, parsed, opts, this.dbWorker);
    }
    const cacheKey = buildSearchCacheKey(parsed, opts, 'async');
    const hit = readSearchCacheEntry(
      this.searchCache,
      cacheKey,
      Date.now(),
      Boolean(opts.consoleFeed),
      wmKey,
    );
    if (hit) return Promise.resolve(hit);

    // A write during an async search must start a new revision-specific task.
    // Ref-count callers so aborting all waiters immediately terminates `rg` & async snippet I/O,
    // while aborting one waiter does not cancel other live callers sharing the same query.
    const inFlightKey = `${wmKey}|${cacheKey}`;
    let entry = this.searchInFlight.get(inFlightKey);
    if (entry) {
      entry.activeCallers += 1;
    } else {
      const controller = new AbortController();
      const created: InFlightSearchEntry = {
        promise: Promise.resolve(makeEmptySearchExecution()),
        controller,
        activeCallers: 1,
      };
      const task = executeSearchAsyncPipeline(
        this.ctx,
        this.stmts,
        this.defaultRoots,
        parsed,
        { ...opts, signal: controller.signal },
        this.dbWorker,
      )
        .then((execution) => {
          if (
            !controller.signal.aborted &&
            !this.ctx.isClosed &&
            computeSearchScopeWatermarkKey(this.ctx, parsed.scopes) === wmKey
          ) {
            writeSearchCacheEntry(this.searchCache, cacheKey, execution, Date.now(), wmKey);
          }
          return execution;
        })
        .finally(() => {
          if (this.searchInFlight.get(inFlightKey) === created) {
            this.searchInFlight.delete(inFlightKey);
          }
        });
      created.promise = task;
      this.searchInFlight.set(inFlightKey, created);
      entry = created;
    }

    const callerSignal = opts.signal;
    if (!callerSignal) return entry.promise;
    const boundEntry = entry;
    return new Promise<SearchExecution>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        boundEntry.activeCallers -= 1;
        if (boundEntry.activeCallers <= 0) {
          if (this.searchInFlight.get(inFlightKey) === boundEntry) {
            this.searchInFlight.delete(inFlightKey);
          }
          boundEntry.controller.abort();
        }
        resolve(makeEmptySearchExecution());
      };
      if (callerSignal.aborted) {
        onAbort();
        return;
      }
      callerSignal.addEventListener('abort', onAbort, { once: true });
      boundEntry.promise.then(
        (res) => {
          if (settled) return;
          settled = true;
          callerSignal.removeEventListener('abort', onAbort);
          resolve(res);
        },
        (err) => {
          if (settled) return;
          settled = true;
          callerSignal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  readRecord(name: string, opts: { from?: number; lines?: string; now?: number; quote?: boolean } = {}): RoRecordReadView<TFile> | null {
    return this.records.readRecord(name, opts);
  }

  listNotes(opts: Parameters<RecordReadOnlyReader<TFile>['listNotes']>[0] = {}) {
    return this.records.listNotes(opts);
  }

  getNoteById(id: string): RoNoteView | null {
    return this.records.getNoteById(id);
  }
}
