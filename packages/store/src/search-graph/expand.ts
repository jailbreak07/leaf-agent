import {
  extractQueryCodeAnchors,
  normalizeGraphCodeFilePath,
  type RrfCandidateList,
} from '../../../platform/src/index.ts';
import { getCachedPreparedStatement } from '../db.ts';
import { createDeferredSnippet } from '../gateway-search/hit-mappers.ts';
import type { RoFindHit } from '../gateway-search/types.ts';
import type { ReadOnlyStoreContext } from '../watermarks/context.ts';
import { hydrateRankedNeighbors } from './hydrate.ts';
import { pullUpOwnerRefMessages } from './owner-ref.ts';
import {
  dampenHubNeighbors,
  traverseLegacyGraphFallback,
  traverseSearchEdges,
} from './traversal.ts';
import {
  GRAPH_1HOP_LIST_WEIGHT,
  MAX_GRAPH_SEEDS,
  type GraphExpansionOptions,
  type GraphExpansionOutput,
  type NeighborScoreEntry,
  type SeedEntity,
} from './types.ts';

function collectSeedsAndDocAnchors(baseLists: readonly RrfCandidateList<RoFindHit>[]): {
  seeds: SeedEntity[];
  docCodeFiles: Set<string>;
} {
  const seedMap = new Map<string, SeedEntity>();
  const docCodeFiles = new Set<string>();
  // When strong (non-OR) lexical/doc/dense hits exist, exclude weak Pass-3 `:or`
  // lists from graph seeding so incidental OR matches never drag in unrelated 1-hop hubs.
  const hasNonOrBaseHits = baseLists.some((l) => !l.source.endsWith(':or') && l.items.length > 0);

  for (const list of baseLists) {
    if (hasNonOrBaseHits && list.source.endsWith(':or')) continue;
    const listWeight = list.weight ?? 1.0;
    const cap = Math.min(list.items.length, 10);
    for (let i = 0; i < cap; i += 1) {
      const hit = list.items[i]!;
      const strength = listWeight / (1 + i * 0.35);
      if (hit.kind === 'docs' && hit.file_path) {
        const norm = normalizeGraphCodeFilePath(hit.file_path);
        if (norm) {
          docCodeFiles.add(norm);
          const slash = norm.lastIndexOf('/');
          if (slash > 0) docCodeFiles.add(norm.slice(slash + 1));
        }
        continue;
      }
      let sKind: SeedEntity['kind'] | null = null;
      let sId = '';
      if (hit.kind === 'issue') {
        sKind = 'issue';
        sId = hit.id;
      } else if (
        hit.kind === 'message' &&
        (hit.message_kind === 'note' || hit.message_kind === 'compact')
      ) {
        sKind = 'note';
        sId = hit.id;
      } else if (hit.kind === 'deliverable' && hit.file_path) {
        sKind = 'deliverable';
        sId = hit.file_path;
      } else if (hit.kind === 'memory') {
        sKind = 'memory';
        sId = hit.id;
      } else if (hit.kind === 'inbox') {
        sKind = 'inbox';
        sId = hit.id;
      }
      if (!sKind || !sId) continue;
      const key = `${sKind}:${sId}`;
      const existing = seedMap.get(key);
      if (!existing || strength > existing.seedStrength) {
        seedMap.set(key, { kind: sKind, id: sId, seedStrength: strength });
      }
    }
  }

  const seeds = [...seedMap.values()]
    .sort((a, b) => b.seedStrength - a.seedStrength)
    .slice(0, MAX_GRAPH_SEEDS);
  return { seeds, docCodeFiles };
}

/**
 * Deterministic `A4+` 1-hop local entity graph expansion + parent-issue protection.
 *
 * Uses top-ranked lexical/doc seeds plus query code-file/symbol anchors to traverse
 * `search_edges` (1-hop forward/reverse + bounded code_file/symbol bridge), strictly honoring:
 * - active `scopes` (`issues`, `messages` [notes], `deliverables`, `memories`)
 * - actor visibility (`canReadWorkspaceKnowledge`, `canActorReadMemoryScope`)
 * - valid-time point-in-time `asOfTs` (excludes future seeds, edges, and entities)
 * - graceful structural fallback on unmigrated legacy RO DBs without `search_edges`.
 */
export function expandDeterministicSearchGraph(
  ctx: ReadOnlyStoreContext,
  trimmedQuery: string,
  baseLists: readonly RrfCandidateList<RoFindHit>[],
  scopes: ReadonlySet<string>,
  _candidateLimit: number,
  snippetSources: Map<string, string>,
  opts: GraphExpansionOptions,
): GraphExpansionOutput {
  const empty: GraphExpansionOutput = {
    list: null,
    ownerRefList: null,
    parentProtectionKeys: new Set(),
    protectedOwnerMsgKeys: new Set(),
    childToParentMap: new Map(),
  };
  if (!opts.canReadWorkspaceKnowledge) return empty;

  const allowIssues = scopes.has('issues');
  const allowNotes = scopes.has('messages');
  const allowDeliverables = scopes.has('deliverables');
  const allowMemories = scopes.has('memories');
  const allowInbox = scopes.has('inbox');
  if (!allowIssues && !allowNotes && !allowDeliverables && !allowMemories && !allowInbox) return empty;

  const { seeds, docCodeFiles } = collectSeedsAndDocAnchors(baseLists);
  const queryAnchors = extractQueryCodeAnchors(trimmedQuery);
  const directCodeFiles = new Set<string>(queryAnchors.codeFiles);
  const directSymbols = new Set<string>(queryAnchors.symbols);
  const directCommits = new Set<string>(queryAnchors.commits);

  if (
    seeds.length === 0 &&
    directCodeFiles.size === 0 &&
    docCodeFiles.size === 0 &&
    directSymbols.size === 0 &&
    directCommits.size === 0
  ) {
    return empty;
  }

  const db = ctx.db;
  const asOfTs = opts.asOfTs;
  const parentProtectionKeys = new Set<string>();
  const protectedOwnerMsgKeys = new Set<string>();
  const childToParentMap = new Map<string, string>();
  const neighborScores = new Map<string, NeighborScoreEntry>();

  // Direct deliverable -> parent issue protection from base hits (even if search_edges is absent)
  for (const list of baseLists) {
    for (const hit of list.items) {
      if (hit.kind === 'deliverable' && hit.source_kind === 'issue' && hit.source_id) {
        const parentKey = `issue:${hit.source_id}`;
        parentProtectionKeys.add(parentKey);
        childToParentMap.set(`deliverable:${hit.id}`, parentKey);
        if (hit.file_path) childToParentMap.set(`deliverable:${hit.file_path}`, parentKey);
      }
    }
  }

  const addNeighbor = (kind: string, id: string, scoreDelta: number) => {
    if (!id || scoreDelta <= 0) return;
    if (kind === 'issue' && !allowIssues) return;
    if (kind === 'note' && !allowNotes && !allowMemories) return;
    if (kind === 'deliverable' && !allowDeliverables) return;
    if (kind === 'memory' && !allowMemories) return;
    if (kind === 'inbox' && !allowInbox) return;
    if (
      kind !== 'issue' &&
      kind !== 'note' &&
      kind !== 'deliverable' &&
      kind !== 'memory' &&
      kind !== 'inbox'
    ) {
      return;
    }

    const key = `${kind}:${id}`;
    const prev = neighborScores.get(key);
    if (prev) {
      prev.score += scoreDelta;
    } else {
      neighborScores.set(key, { kind, id, score: scoreDelta });
    }
  };

  const liveNowMs = Date.now();
  const edgeIsActive = (validAt: number, invalidAt: number | null): boolean => {
    if (asOfTs === undefined) {
      if (opts.includeInvalidated) return true;
      return invalidAt === null || invalidAt > liveNowMs;
    }
    if (validAt > asOfTs) return false;
    if (invalidAt !== null && asOfTs >= invalidAt) return false;
    return true;
  };

  // Probe whether `search_edges` table exists
  const probeEdges = getCachedPreparedStatement(db, `SELECT 1 FROM search_edges LIMIT 1`);
  if (probeEdges) {
    traverseSearchEdges({
      db,
      seeds,
      directCodeFiles,
      directSymbols,
      directCommits,
      docCodeFiles,
      asOfTs,
      edgeIsActive,
      addNeighbor,
      parentProtectionKeys,
      childToParentMap,
    });
  } else {
    traverseLegacyGraphFallback({
      db,
      seeds,
      allowDeliverables,
      asOfTs,
      includeInvalidated: opts.includeInvalidated,
      addNeighbor,
      parentProtectionKeys,
    });
  }

  const rootId = ctx.getRootActorId();
  const deferSnippet = createDeferredSnippet(snippetSources);
  const visibleIds =
    opts.isScoped &&
    opts.actorScope &&
    !opts.actorScope.unrestricted &&
    opts.actorScope.visibleActorIds !== null
      ? [...opts.actorScope.visibleActorIds]
      : null;

  const ownerRefList = allowInbox
    ? pullUpOwnerRefMessages({
        db,
        trimmedQuery,
        seeds,
        rootId,
        deferSnippet,
        visibleIds,
        asOfTs,
        denseScores: opts.denseScores,
        lexicalHitKeys: opts.lexicalHitKeys,
        childToParentMap,
        protectedOwnerMsgKeys,
      })
    : null;

  const emptyGraphResult = (): GraphExpansionOutput => ({
    list: null,
    ownerRefList,
    parentProtectionKeys,
    protectedOwnerMsgKeys,
    childToParentMap,
  });

  if (neighborScores.size === 0) {
    return emptyGraphResult();
  }

  if (probeEdges) {
    dampenHubNeighbors(db, neighborScores, parentProtectionKeys);
  }

  if (neighborScores.size === 0) {
    return emptyGraphResult();
  }

  const graphItems = hydrateRankedNeighbors({
    db,
    neighborScores,
    rootId,
    deferSnippet,
    visibleIds,
    allowNotes,
    allowMemories,
    isScoped: opts.isScoped,
    actorScope: opts.actorScope,
    asOfTs,
    includeInvalidated: opts.includeInvalidated,
    liveNowMs,
  });

  return {
    list:
      graphItems.length > 0
        ? { source: 'graph_1hop', weight: GRAPH_1HOP_LIST_WEIGHT, items: graphItems }
        : null,
    ownerRefList,
    parentProtectionKeys,
    protectedOwnerMsgKeys,
    childToParentMap,
  };
}
