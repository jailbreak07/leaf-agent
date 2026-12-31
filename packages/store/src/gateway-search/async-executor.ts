import { redactSecrets } from '../../../platform/src/index.ts';
import {
  isDenseSearchEnabled,
  searchContextEmbeddingsReadOnly,
} from '../context-embeddings.ts';
import { withPinnedDbSchema } from '../db.ts';
import {
  DEFAULT_SNIPPET_IO_CONCURRENCY,
  cleanDeliverableRefs,
  collectDeliverableWorkspaceRoots,
  readBoundedDeliverableSnippetBodyAsync,
  runWithBoundedConcurrency,
} from '../deliverable-snippet.ts';
import { resolveActorVisibilityScope } from '../queries.ts';
import { resolveSearchRoots, searchWorkspaceFilesWithRg } from '../rg-search.ts';
import type { ReadOnlyStoreContext } from '../watermarks.ts';
import { makeEmptySearchExecution } from './cache-and-watermarks.ts';
import { finalizeSearchPipeline } from './finalize-pipeline.ts';
import {
  consoleHtmlSnippet,
  htmlReport,
  loadDeliverableExcerpts,
  mapRgHitsToFindHits,
  resolveDeliverableBodySnippetAsync,
} from './hit-mappers.ts';
import { queryDbSearchScopes } from './scope-executors.ts';
import { pickWorkerSearchOptions, type SearchDbWorkerClient } from './search-worker.ts';
import { SCOPE_WEIGHTS } from './sql-and-statements.ts';
import type {
  ParsedSearchInputs,
  PreparedSearchStatements,
  SearchExecution,
  SearchQueryOptions,
} from './types.ts';

export async function executeSearchAsyncPipeline(
  ctx: ReadOnlyStoreContext,
  stmts: PreparedSearchStatements,
  defaultRoots: readonly string[] | undefined,
  parsed: ParsedSearchInputs,
  opts: SearchQueryOptions,
  dbWorker?: SearchDbWorkerClient | null,
): Promise<SearchExecution> {
  // Let same-tick HTTP requests register the shared in-flight promise before any
  // synchronous SQLite work begins. This is the event-loop coalescing boundary.
  await Promise.resolve();
  if (opts.signal?.aborted) return makeEmptySearchExecution();
  const { rawFixedQuery, trimmed, safeLimit, offset, scopes, candidateLimit, effectiveScopeOpts } = parsed;

  // Enforce fail-closed actorScope before spawning workspace `rg` file search (`docs` scope)
  // so blank/unauthorized (`denied`) and unknown/unregistered (`!unrestricted && !actorExists`)
  // actorId values never execute workspace file search and return empty results.
  const preResolvedActorScope =
    opts.actorId !== undefined ? resolveActorVisibilityScope(ctx.db, opts.actorId) : null;
  if (preResolvedActorScope?.denied) {
    return makeEmptySearchExecution();
  }

  const canReadWorkspaceDocs =
    !preResolvedActorScope || preResolvedActorScope.unrestricted || preResolvedActorScope.actorExists;
  const shouldRunRg = scopes.has('docs') && !preResolvedActorScope?.denied && canReadWorkspaceDocs;
  const rgPromise = shouldRunRg
    ? (() => {
        const roots = resolveSearchRoots(ctx.db, {
          paths: opts.paths,
          allWorkspaces: opts.allWorkspaces,
          cwd: opts.cwd,
          allowCwdFallback: opts.allowCwdFallback,
          allowedRoots: opts.allowedRoots,
          actorId: opts.actorId,
          extraRoots: opts.extraRoots ?? defaultRoots,
          env: opts.env,
        });
        return searchWorkspaceFilesWithRg(trimmed, {
          roots,
          word: opts.word,
          fixed: opts.fixed,
          ignoreCase: opts.ignoreCase,
          globs: opts.globs,
          context: opts.context,
          maxFiles: candidateLimit,
          rgBin: opts.rgBin,
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
        });
      })()
    : null;

  let scopeRes =
    dbWorker && !ctx.db.isTransaction
      ? await dbWorker.run(
          {
            trimmed,
            scopes: [...scopes],
            candidateLimit,
            opts: pickWorkerSearchOptions(effectiveScopeOpts),
            preResolvedActorScope,
            rawFixedQuery,
            deferFixedDeliverableDiskCheck: true,
          },
          opts.signal,
        )
      : null;
  if (opts.signal?.aborted || ctx.isClosed) {
    if (rgPromise) await rgPromise.catch(() => {});
    return makeEmptySearchExecution();
  }
  if (!scopeRes) {
    scopeRes = withPinnedDbSchema(ctx.db, () => queryDbSearchScopes(
      ctx,
      stmts,
      trimmed,
      scopes,
      candidateLimit,
      effectiveScopeOpts,
      preResolvedActorScope,
      rawFixedQuery,
      true,
    ));
  }
  const { lists, snippetSources, actorScope, canReadWorkspaceKnowledge } = scopeRes;

  const deliverableRoots = collectDeliverableWorkspaceRoots(ctx.db, {
    extraRoots: opts.extraRoots ?? defaultRoots,
    env: opts.env,
  });
  const prefetchedDiskBodies = new Map<string, string | null>();
  if (scopeRes.deferredFixedDeliverables && scopeRes.deferredFixedDeliverables.pendingByKey.size > 0) {
    const { fixedNeedleLower, fixedNeedleCaseInvariant, pendingByKey } = scopeRes.deferredFixedDeliverables;
    const uniquePaths = [...new Set(pendingByKey.values())];
    await runWithBoundedConcurrency(
      uniquePaths,
      DEFAULT_SNIPPET_IO_CONCURRENCY,
      async (fp) => {
        const body = await readBoundedDeliverableSnippetBodyAsync(fp, {
          workspaceRoots: deliverableRoots,
          signal: opts.signal,
        });
        prefetchedDiskBodies.set(fp, body);
      },
      opts.signal,
    );
    if (opts.signal?.aborted) {
      if (rgPromise) await rgPromise.catch(() => {});
      return makeEmptySearchExecution();
    }
    const matchesFixed = (body: string | null | undefined): boolean => {
      if (!body || body.length < fixedNeedleLower.length) return false;
      return fixedNeedleCaseInvariant
        ? body.includes(fixedNeedleLower)
        : body.toLowerCase().includes(fixedNeedleLower);
    };
    for (let i = lists.length - 1; i >= 0; i -= 1) {
      const list = lists[i]!;
      let droppedAny = false;
      const kept = list.items.filter((item) => {
        const key = `${item.kind}:${item.id}`;
        const pendingPath = pendingByKey.get(key);
        if (pendingPath === undefined) return true;
        const ok = matchesFixed(prefetchedDiskBodies.get(pendingPath));
        if (!ok) droppedAny = true;
        return ok;
      });
      if (droppedAny) {
        if (kept.length > 0) {
          lists[i] = { ...list, items: kept };
        } else {
          lists.splice(i, 1);
        }
      }
    }
  }

  const semanticPromise =
    !opts.fixed && !actorScope?.denied && opts.semanticRetriever
      ? opts.semanticRetriever
          .retrieve({
            query: trimmed,
            scopes,
            limit: candidateLimit,
            actorId: opts.actorId,
            asOfTs: opts.asOfTs,
          })
          .catch(() => null)
      : null;

  const densePromise =
    !opts.fixed && !actorScope?.denied && isDenseSearchEnabled(opts.dense, opts.env)
      ? searchContextEmbeddingsReadOnly(ctx, {
          query: trimmed,
          scopes,
          limit: candidateLimit,
          actorId: opts.actorId,
          actorScope,
          asOfTs: opts.asOfTs,
          includeInvalidated: opts.includeInvalidated,
          dense: opts.dense,
          env: opts.env,
          snippetSources,
        }).catch(() => ({
          list: null,
          denseScores: new Map<string, number>(),
          usedDense: false,
          fallbackReason: 'dense_unexpected_error',
        }))
      : null;

  let rgTruncated = false;
  const warnings: string[] = [];
  if (rgPromise && !actorScope?.denied && canReadWorkspaceKnowledge) {
    const rgRes = await rgPromise;
    if (opts.signal?.aborted) return makeEmptySearchExecution();
    rgTruncated = rgRes.truncated;
    if (rgRes.warnings.length > 0) warnings.push(...rgRes.warnings);
    const filteredRgHits =
      opts.asOfTs !== undefined
        ? rgRes.hits.filter((h) => h.mtimeMs <= opts.asOfTs!)
        : rgRes.hits;
    if (filteredRgHits.length > 0) {
      const docItems = mapRgHitsToFindHits(filteredRgHits, ctx.getRootActorId());
      lists.push({ source: 'docs', weight: SCOPE_WEIGHTS.docs, items: docItems });
    }
  }

  if (semanticPromise) {
    const semList = await semanticPromise;
    if (opts.signal?.aborted) return makeEmptySearchExecution();
    if (semList && semList.items.length > 0) {
      lists.push(semList);
    }
  }

  let denseScores: ReadonlyMap<string, number> | undefined;
  let usedDense = false;
  let fallbackReason: string | null = null;
  if (densePromise) {
    const denseOutcome = await densePromise;
    if (opts.signal?.aborted) return makeEmptySearchExecution();
    usedDense = denseOutcome.usedDense;
    fallbackReason = denseOutcome.fallbackReason;
    if (denseOutcome.list && denseOutcome.list.items.length > 0) {
      lists.push(denseOutcome.list);
    }
    if (denseOutcome.denseScores.size > 0) {
      denseScores = denseOutcome.denseScores;
    }
  }

  if (opts.signal?.aborted) return makeEmptySearchExecution();
  const htmlSnippets = new Map<string, string | null>();
  if (opts.consoleFeed) {
    const paths = new Set(lists.flatMap(list => list.items.filter(htmlReport).map(h => h.file_path!)));
    await runWithBoundedConcurrency([...paths], DEFAULT_SNIPPET_IO_CONCURRENCY, async file => {
      const body = await readBoundedDeliverableSnippetBodyAsync(file, {
        workspaceRoots: deliverableRoots, visibleHtmlOnly: true, signal: opts.signal,
      });
      htmlSnippets.set(file, consoleHtmlSnippet(body, scopeRes.snippetQuery));
    }, opts.signal);
    if (opts.signal?.aborted || ctx.isClosed) return makeEmptySearchExecution();
  }
  if (opts.signal?.aborted || ctx.isClosed) return makeEmptySearchExecution();
  const execution = withPinnedDbSchema(ctx.db, () => finalizeSearchPipeline(ctx, defaultRoots, {
    ...scopeRes,
    trimmed,
    scopes,
    safeLimit,
    offset,
    candidateLimit,
    anyTruncated: scopeRes.anyScopeTruncated || rgTruncated,
    opts,
    warnings,
    denseScores,
    usedDense,
    fallbackReason,
    deferDeliverableBodySnippets: true,
    htmlSnippets,
    deliverableRoots,
  }));

  const deliverableHits = execution.result.hits.filter(
    (h) => h.kind === 'deliverable' && h.source_kind && h.source_id && h.file_path && !(opts.consoleFeed && htmlReport(h)),
  );
  if (deliverableHits.length > 0 && !opts.signal?.aborted && !ctx.isClosed) {
    const excerpts = loadDeliverableExcerpts(ctx.db, deliverableHits);
    await runWithBoundedConcurrency(
      deliverableHits,
      DEFAULT_SNIPPET_IO_CONCURRENCY,
      async (hit) => {
        const prefetched =
          hit.file_path && prefetchedDiskBodies.has(hit.file_path)
            ? prefetchedDiskBodies.get(hit.file_path)
            : undefined;
        const bodySnippet = await resolveDeliverableBodySnippetAsync(
          hit,
          scopeRes.snippetQuery,
          excerpts.get(hit),
          deliverableRoots,
          opts.signal,
          prefetched,
        );
        if (bodySnippet && !opts.signal?.aborted) {
          hit.snippet = redactSecrets(opts.consoleFeed ? cleanDeliverableRefs(bodySnippet) : bodySnippet);
        }
      },
      opts.signal,
    );
  }

  if (opts.signal?.aborted) return makeEmptySearchExecution();
  return execution;
}
