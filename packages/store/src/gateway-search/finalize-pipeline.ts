import {
  redactSecrets,
  type DetectedEntityId,
  type RrfCandidateList,
} from '../../../platform/src/index.ts';
import {
  collectDeliverableWorkspaceRoots,
  excerptMatchesQuery,
  readBoundedDeliverableSnippetBody,
} from '../deliverable-snippet.ts';
import type { ActorVisibilityScope } from '../queries.ts';
import {
  expandDeterministicSearchGraph,
  filterCandidateListsForAsOf,
} from '../search-graph.ts';
import type { ReadOnlyStoreContext } from '../watermarks.ts';
import { fuseScopeLists } from './fusion.ts';
import {
  attachConsoleIssueTitles,
  consoleHtmlSnippet,
  htmlReport,
  projectConsoleSearchLists,
} from './hit-mappers.ts';
import { filterWeakOrOnlyCandidateLists } from './query-helpers.ts';
import { isLexicalRrfSource } from './ranking.ts';
import type {
  RoFindHit,
  SearchExecution,
  SearchQueryOptions,
} from './types.ts';

export interface FinalizeSearchPipelineParams {
  lists: RrfCandidateList<RoFindHit>[];
  trimmed: string;
  effectiveQuery: string;
  snippetQuery: string;
  scopes: ReadonlySet<string>;
  safeLimit: number;
  offset: number;
  candidateLimit: number;
  anyTruncated: boolean;
  snippetSources: Map<string, string>;
  entityIds: readonly DetectedEntityId[];
  selfTurnKeys?: ReadonlySet<string>;
  actorScope: ActorVisibilityScope | null;
  isScoped: boolean;
  canReadWorkspaceKnowledge: boolean;
  opts: SearchQueryOptions;
  warnings?: string[];
  denseScores?: ReadonlyMap<string, number>;
  usedDense?: boolean;
  fallbackReason?: string | null;
  deferDeliverableBodySnippets?: boolean;
  htmlSnippets?: Map<string, string | null>;
  deliverableRoots?: readonly string[];
}

export function finalizeSearchPipeline(
  ctx: ReadOnlyStoreContext,
  defaultRoots: readonly string[] | undefined,
  params: FinalizeSearchPipelineParams,
): SearchExecution {
  const {
    lists,
    trimmed,
    effectiveQuery,
    snippetQuery,
    scopes,
    safeLimit,
    offset,
    candidateLimit,
    anyTruncated,
    snippetSources,
    entityIds,
    actorScope,
    isScoped,
    canReadWorkspaceKnowledge,
    opts,
    warnings,
    denseScores,
  } = params;

  const asOfFilteredLists =
    opts.asOfTs !== undefined
      ? filterCandidateListsForAsOf(ctx.db, lists, opts.asOfTs)
      : lists;
  let baseLists = opts.fixed
    ? asOfFilteredLists
    : filterWeakOrOnlyCandidateLists(asOfFilteredLists, effectiveQuery, snippetSources);

  const deliverableRoots =
    params.deliverableRoots ??
    collectDeliverableWorkspaceRoots(ctx.db, {
      extraRoots: opts.extraRoots ?? defaultRoots,
      env: opts.env,
    });
  const verified = params.htmlSnippets ?? new Map<string, string | null>();
  const visibleHit = (hit: RoFindHit) => {
    if (!htmlReport(hit)) return true;
    const file = hit.file_path!;
    if (!verified.has(file) && !params.htmlSnippets) {
      const body = readBoundedDeliverableSnippetBody(file, { workspaceRoots: deliverableRoots, visibleHtmlOnly: true });
      verified.set(file, consoleHtmlSnippet(body, snippetQuery));
    }
    const snippet = verified.get(file);
    if (!snippet && !excerptMatchesQuery([file, hit.title, hit.source_id].join(' '), snippetQuery)) return false;
    snippetSources.set(`${hit.kind}:${hit.id}`, snippet || hit.title || file);
    return true;
  };
  // Drop script-only seeds before expanding their parent issues. Technical
  // symbols can also bring the same report back as a graph neighbor.
  if (opts.consoleFeed) baseLists = baseLists.map(list => ({ ...list, items: list.items.filter(visibleHit) }));

  let parentProtectionKeys: ReadonlySet<string> = new Set();
  let protectedOwnerMsgKeys: ReadonlySet<string> | undefined;
  let childToParentMap: ReadonlyMap<string, string> = new Map();
  if (!opts.fixed && !opts.disableGraph && canReadWorkspaceKnowledge) {
    const lexicalHitKeys = new Set<string>();
    for (const list of baseLists) {
      if (!isLexicalRrfSource(list.source)) continue;
      for (const item of list.items) lexicalHitKeys.add(`${item.kind}:${item.id}`);
    }
    const graphRes = expandDeterministicSearchGraph(
      ctx,
      trimmed,
      baseLists,
      scopes,
      candidateLimit,
      snippetSources,
      {
        canReadWorkspaceKnowledge,
        actorScope,
        isScoped,
        asOfTs: opts.asOfTs,
        includeInvalidated: opts.includeInvalidated,
        ...(denseScores ? { denseScores } : {}),
        lexicalHitKeys,
      },
    );
    if (graphRes.list) baseLists.push(opts.consoleFeed
      ? { ...graphRes.list, items: graphRes.list.items.filter(visibleHit) }
      : graphRes.list);
    if (graphRes.ownerRefList) baseLists.push(graphRes.ownerRefList);
    parentProtectionKeys = graphRes.parentProtectionKeys;
    protectedOwnerMsgKeys = graphRes.protectedOwnerMsgKeys;
    childToParentMap = graphRes.childToParentMap;
  }

  let filteredInvalidatedCount = 0;
  // Graph expansion and dense recall may reintroduce lexical exclusions.
  const { selfTurnKeys } = params;
  const listsForFusion = selfTurnKeys?.size
    ? baseLists.map((list) => ({
        ...list,
        items: list.items.filter((hit) => !selfTurnKeys.has(`${hit.kind}:${hit.id}`)),
      }))
    : baseLists;
  const result = fuseScopeLists(
    ctx.db,
    opts.consoleFeed ? projectConsoleSearchLists(ctx, listsForFusion) : listsForFusion,
    safeLimit,
    offset,
    anyTruncated,
    trimmed,
    snippetSources,
    warnings,
    entityIds,
    opts.asOfTs,
    {
      consoleFeed: opts.consoleFeed,
      includeInvalidated: opts.includeInvalidated,
      excludeCancelledIssues: opts.excludeCancelledIssues,
      parentProtectionKeys,
      protectedOwnerMsgKeys,
      childToParentMap,
      ...(denseScores ? { denseScores } : {}),
      enableMmr: opts.enableMmr,
      mmrLambda: opts.mmrLambda,
      deliverableRoots,
      snippetQuery,
      deferDeliverableBodySnippets: params.deferDeliverableBodySnippets,
      onFilteredInvalidated: (cnt) => {
        filteredInvalidatedCount = cnt;
      },
    },
  );

  if (opts.consoleFeed && canReadWorkspaceKnowledge && scopes.has('issues')) {
    attachConsoleIssueTitles(ctx.db, result.hits);
    for (const hit of result.hits) {
      if (typeof hit.issue_title === 'string') {
        hit.issue_title = redactSecrets(hit.issue_title);
      }
    }
  }
  return {
    result,
    diagnostics: {
      usedDense: params.usedDense ?? false,
      fallbackReason: params.fallbackReason ?? null,
      filteredInvalidatedCount,
      parentProtectionKeys,
      childToParentMap,
    },
  };
}
