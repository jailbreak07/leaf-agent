import type { DatabaseSync } from 'node:sqlite';
import {
  OWNER_MSG_HIGH_DENSE_SIM,
  fuseRankedLists,
  isTrustedOwnerSenderId,
  redactSecrets,
  type DetectedEntityId,
  type RrfCandidateList,
} from '../../../platform/src/index.ts';
import { cleanDeliverableRefs } from '../deliverable-snippet.ts';
import { loadBitemporalStatesForHits } from '../search-graph.ts';
import { applyMmrDiversityRanking } from '../search-ranking.ts';
import {
  htmlReport,
  loadDeliverableExcerpts,
  loadIssueCloseSummaries,
  makeRedactedSnippet,
  resolveDeliverableBodySnippet,
} from './hit-mappers.ts';
import { isPureCommitShaQuery } from './query-helpers.ts';
import {
  buildExplicitEntityKeySet,
  computeHitRankingMultiplier,
  isLexicalRrfSource,
} from './ranking.ts';
import {
  MAX_SEARCH_OFFSET,
  RRF_K,
  type RoFindHit,
  type RoSearchResult,
} from './types.ts';

export interface FuseScopeExtras {
  readonly consoleFeed?: boolean;
  readonly includeInvalidated?: boolean;
  readonly excludeCancelledIssues?: boolean;
  readonly parentProtectionKeys?: ReadonlySet<string>;
  readonly protectedOwnerMsgKeys?: ReadonlySet<string>;
  readonly childToParentMap?: ReadonlyMap<string, string>;
  readonly denseScores?: ReadonlyMap<string, number>;
  readonly enableMmr?: boolean;
  readonly mmrLambda?: number;
  readonly deliverableRoots?: readonly string[];
  readonly snippetQuery?: string;
  readonly deferDeliverableBodySnippets?: boolean;
  readonly onFilteredInvalidated?: (count: number) => void;
}

const GRAPH_1HOP_TOP_LEXICAL_CAP_RATIO = 0.65;

export function fuseScopeLists(
  db: DatabaseSync,
  lists: readonly RrfCandidateList<RoFindHit>[],
  safeLimit: number,
  offset: number,
  extraTruncated: boolean,
  trimmedQuery: string,
  snippetSources: ReadonlyMap<string, string>,
  warnings?: string[],
  entityIds?: readonly DetectedEntityId[],
  asOfTs?: number,
  extras: FuseScopeExtras = {},
): RoSearchResult {
  const rawFused = fuseRankedLists(lists, {
    k: RRF_K,
    getKey: (h) => `${h.kind}:${h.id}`,
    getTimestamp: (h) => h.updated_at || h.at || 0,
  });

  // Track which hits had a lexical BM25/FTS/LIKE match, strong vs Pass-3 OR membership,
  // graph_1hop contributions, and dense ranks/scores
  const lexicalHitKeys = new Set<string>();
  const strongLexicalHitKeys = new Set<string>();
  const orLexicalHitKeys = new Set<string>();
  const graphHitKeys = new Set<string>();
  const denseOrSemanticHitKeys = new Set<string>();
  const orRawRrfByKey = new Map<string, number>();
  const graphRawRrfByKey = new Map<string, number>();
  const denseRankByKey = new Map<string, number>();
  const mergedDenseScores = new Map<string, number>(extras.denseScores ?? []);
  for (const list of lists) {
    const lexical = isLexicalRrfSource(list.source);
    const isOr = lexical && list.source.endsWith(':or');
    const isStrongLexical = lexical && !isOr;
    const isGraph1Hop = list.source === 'graph_1hop';
    const isDense = list.source === 'dense_int8' || list.source.startsWith('semantic');
    const listWeight = list.weight ?? 1.0;
    const seenInList = new Set<string>();
    for (let i = 0; i < list.items.length; i += 1) {
      const item = list.items[i]!;
      const k = `${item.kind}:${item.id}`;
      const rrfContribution = listWeight / (RRF_K + i + 1);
      if (lexical) {
        lexicalHitKeys.add(k);
        if (isStrongLexical) {
          strongLexicalHitKeys.add(k);
        } else if (isOr) {
          orLexicalHitKeys.add(k);
          if (!seenInList.has(k)) {
            orRawRrfByKey.set(k, (orRawRrfByKey.get(k) ?? 0) + rrfContribution);
          }
        }
      }
      if (isGraph1Hop) {
        graphHitKeys.add(k);
        if (!seenInList.has(k)) {
          graphRawRrfByKey.set(k, (graphRawRrfByKey.get(k) ?? 0) + rrfContribution);
        }
      }
      if (isDense) {
        denseOrSemanticHitKeys.add(k);
        const prevRank = denseRankByKey.get(k);
        if (prevRank === undefined || i < prevRank) {
          denseRankByKey.set(k, i);
        }
        if (
          !mergedDenseScores.has(k) &&
          typeof item.score === 'number' &&
          Number.isFinite(item.score) &&
          item.score >= 0 &&
          item.score <= 1.0
        ) {
          mergedDenseScores.set(k, item.score);
        }
      }
      seenInList.add(k);
    }
  }

  let maxTs = 0;
  for (const entry of rawFused) {
    const ts = entry.item.updated_at || entry.item.at || 0;
    if (ts > maxTs) maxTs = ts;
  }
  const refNowMs = asOfTs !== undefined ? asOfTs : maxTs > 0 ? maxTs : Date.now();
  const explicitEntityKeys = buildExplicitEntityKeySet(entityIds);
  const pureShaQuery = isPureCommitShaQuery(trimmedQuery);
  const temporalStates = loadBitemporalStatesForHits(
    db,
    rawFused.map((e) => e.item),
    refNowMs,
    asOfTs,
  );

  const includeInvalidated = Boolean(extras.includeInvalidated);
  const excludeCancelledIssues = Boolean(extras.excludeCancelledIssues);
  let filteredInvalidatedCount = 0;

  // Precompute raw RRF score map so single-channel `bm25=null` Owner message protection
  // scales cleanly regardless of how many lexical/broadened/dense RRF passes fired.
  const rawRrfByKey = new Map<string, number>();
  let topIssueRawRrf = 0;
  for (const entry of rawFused) {
    const k = `${entry.item.kind}:${entry.item.id}`;
    rawRrfByKey.set(k, entry.score);
    if (entry.item.kind === 'issue' && entry.score > topIssueRawRrf) {
      topIssueRawRrf = entry.score;
    }
  }

  const adjusted: Array<{ item: RoFindHit; score: number; ts: number; order: number }> = [];
  for (let idx = 0; idx < rawFused.length; idx += 1) {
    const entry = rawFused[idx]!;
    const hitKey = `${entry.item.kind}:${entry.item.id}`;
    const temporal = temporalStates.get(hitKey);
    if (asOfTs !== undefined && temporal && temporal.validAt > asOfTs) {
      continue;
    }

    // Bi-temporal `invalid_at IS NULL` default filtering (0% stale leakage on superseded notes,
    // invalidated memories, and removed deliverables; preserves `--as-of` historical validity
    // when `asOfTs < invalidAt` and explicit `includeInvalidated: true` inspection).
    if (!includeInvalidated) {
      const isNote = entry.item.kind === 'message' && entry.item.message_kind === 'note';
      const isMemory = entry.item.kind === 'memory';
      const isDeliverable = entry.item.kind === 'deliverable';
      if ((isNote || isMemory || isDeliverable) && temporal?.invalidatedAtQueryTime) {
        filteredInvalidatedCount += 1;
        continue;
      }
      if (excludeCancelledIssues && entry.item.kind === 'issue') {
        const isCancelledAtQueryTime =
          asOfTs !== undefined
            ? temporal
              ? temporal.invalidatedAtQueryTime
              : entry.item.status === 'cancelled'
            : entry.item.status === 'cancelled' || Boolean(temporal?.invalidatedAtQueryTime);
        if (isCancelledAtQueryTime) {
          filteredInvalidatedCount += 1;
          continue;
        }
      }
    }

    let baseScore = entry.score;

    // Prevent Pass-3 OR + `graph_1hop` double-scoring on non-strong, non-parent hits
    // (hub summary notes / old epics previously got `orRrf + graphRrf`, doubling their score and
    // crowding out exact Pass-1 target issues). Keep `max(orRrf, graphRrf)` instead of sum.
    if (
      orLexicalHitKeys.has(hitKey) &&
      graphHitKeys.has(hitKey) &&
      !strongLexicalHitKeys.has(hitKey) &&
      !explicitEntityKeys.has(hitKey) &&
      !extras.parentProtectionKeys?.has(hitKey)
    ) {
      const orRrf = orRawRrfByKey.get(hitKey) ?? 0;
      const graphRrf = graphRawRrfByKey.get(hitKey) ?? 0;
      baseScore = Math.max(0, baseScore - Math.min(orRrf, graphRrf));
    }

    // Forensic Bucket 2 protection: prevent colloquial Owner verbatim messages with high dense
    // similarity (>= 0.72) or relevant 1-hop `ref_id` to Top-10 hit issues from single-channel
    // `bm25=null` RRF collapse behind multi-channel lexical+dense docs.
    if (
      entry.item.kind === 'inbox' &&
      isTrustedOwnerSenderId(entry.item.sender_id) &&
      !lexicalHitKeys.has(hitKey)
    ) {
      const denseSim = mergedDenseScores.get(hitKey) ?? 0;
      const isHighDenseOwner = denseSim >= OWNER_MSG_HIGH_DENSE_SIM;
      const isTop10RefOwner = Boolean(extras.protectedOwnerMsgKeys?.has(hitKey));
      if (isHighDenseOwner || isTop10RefOwner) {
        const denseRank = denseRankByKey.get(hitKey) ?? 10;
        const denseAdditive = isHighDenseOwner
          ? entry.score + (0.95 + 0.35 * denseSim) / (RRF_K + Math.min(denseRank + 1, 12))
          : 0;
        const denseScaleFloor =
          isHighDenseOwner && topIssueRawRrf > 0
            ? topIssueRawRrf * (0.72 + 0.14 * denseSim)
            : 0;
        const parentRefKey = entry.item.ref_id ? `issue:${entry.item.ref_id.trim().toUpperCase()}` : null;
        const parentRawRrf = (parentRefKey ? rawRrfByKey.get(parentRefKey) : undefined) ?? topIssueRawRrf;
        const refAdditive = isTop10RefOwner ? entry.score + 0.45 / (RRF_K + 6) : 0;
        const refScaleFloor = isTop10RefOwner && parentRawRrf > 0 ? parentRawRrf * 0.55 : 0;
        const synergy = isHighDenseOwner && isTop10RefOwner ? 0.12 / (RRF_K + 6) : 0;
        baseScore =
          Math.max(baseScore, denseAdditive, denseScaleFloor, refAdditive, refScaleFloor) + synergy;
      }
    }

    adjusted.push({
      item: entry.item,
      score:
        baseScore *
        computeHitRankingMultiplier(
          entry.item,
          refNowMs,
          explicitEntityKeys,
          temporal,
          extras.parentProtectionKeys,
          asOfTs,
          pureShaQuery,
        ),
      ts: entry.item.updated_at || entry.item.at || 0,
      order: idx,
    });
  }

  // Post-multiplier ceiling (`<= 0.65 * topStrongLexicalScore`) for `graph_1hop`
  // candidates that lack a strong lexical / dense / explicit-ID / parent-protection signal,
  // ensuring 1-hop graph neighbors assist recall without ever crowding out exact lexical targets.
  if (graphHitKeys.size > 0 && strongLexicalHitKeys.size > 0) {
    let topStrongLexicalScore = 0;
    for (const entry of adjusted) {
      const hitKey = `${entry.item.kind}:${entry.item.id}`;
      if (strongLexicalHitKeys.has(hitKey) && entry.score > topStrongLexicalScore) {
        topStrongLexicalScore = entry.score;
      }
    }
    if (topStrongLexicalScore > 0) {
      const maxGraphScore = topStrongLexicalScore * GRAPH_1HOP_TOP_LEXICAL_CAP_RATIO;
      for (const entry of adjusted) {
        const hitKey = `${entry.item.kind}:${entry.item.id}`;
        if (
          graphHitKeys.has(hitKey) &&
          !strongLexicalHitKeys.has(hitKey) &&
          !denseOrSemanticHitKeys.has(hitKey) &&
          !explicitEntityKeys.has(hitKey) &&
          !extras.parentProtectionKeys?.has(hitKey) &&
          entry.score > maxGraphScore
        ) {
          entry.score = maxGraphScore;
        }
      }
    }
  }

  // Post-multiplier parent-score ceiling for 1-hop pulled Owner messages:
  // Applied AFTER recency and sender multipliers so a pulled-up comment can NEVER outrank
  // its parent issue or flood out higher-scoring matching issues.
  if (extras.protectedOwnerMsgKeys && extras.protectedOwnerMsgKeys.size > 0) {
    const finalScoreByKey = new Map<string, number>();
    for (const entry of adjusted) {
      finalScoreByKey.set(`${entry.item.kind}:${entry.item.id}`, entry.score);
    }
    for (const entry of adjusted) {
      if (entry.item.kind !== 'inbox') continue;
      const hitKey = `${entry.item.kind}:${entry.item.id}`;
      if (!extras.protectedOwnerMsgKeys.has(hitKey) || lexicalHitKeys.has(hitKey)) continue;
      const parentRefKey = entry.item.ref_id
        ? `issue:${entry.item.ref_id.trim().toUpperCase()}`
        : null;
      const parentFinalScore = parentRefKey ? finalScoreByKey.get(parentRefKey) : undefined;
      if (parentFinalScore !== undefined && parentFinalScore > 0) {
        const denseSim = mergedDenseScores.get(hitKey) ?? 0;
        const capRatio = denseSim >= OWNER_MSG_HIGH_DENSE_SIM ? 0.92 : 0.65;
        const maxAllowed = parentFinalScore * capRatio;
        if (entry.score > maxAllowed) {
          entry.score = maxAllowed;
        }
      }
    }
  }

  extras.onFilteredInvalidated?.(filteredInvalidatedCount);

  // Console Enter opens the first result. Even protected parent issues must
  // stay below the text that led to them. Scale the whole group together so
  // references keep their relative order, including the owner-message caps.
  if (extras.consoleFeed && lexicalHitKeys.size && (graphHitKeys.size || extras.protectedOwnerMsgKeys?.size)) {
    let lowestMatch = Infinity;
    let highestNeighbor = 0;
    const neighbors: typeof adjusted = [];
    for (const entry of adjusted) {
      const key = `${entry.item.kind}:${entry.item.id}`;
      if (lexicalHitKeys.has(key)) {
        lowestMatch = Math.min(lowestMatch, entry.score);
      } else if (graphHitKeys.has(key) || extras.protectedOwnerMsgKeys?.has(key)) {
        neighbors.push(entry);
        highestNeighbor = Math.max(highestNeighbor, entry.score);
      }
    }
    if (highestNeighbor >= lowestMatch && highestNeighbor > 0) {
      const scale = lowestMatch * GRAPH_1HOP_TOP_LEXICAL_CAP_RATIO / highestNeighbor;
      for (const entry of neighbors) entry.score *= scale;
    }
  }

  // A cancelled issue's normal weight must never let a mention win an ID lookup.
  if (explicitEntityKeys.size === 1 && /^#?i?\d+$/i.test(trimmedQuery)) {
    const exact = adjusted.find(e => e.item.kind === 'issue' && explicitEntityKeys.has(`issue:${e.item.id}`));
    if (exact) {
      for (const other of adjusted) {
        if (other !== exact && other.score >= exact.score) exact.score = other.score + 1 / (RRF_K + 1);
      }
    }
  }

  adjusted.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 1e-12) return scoreDiff;
    if (b.ts !== a.ts) return b.ts - a.ts;
    return a.order - b.order;
  });

  // Deduplicate deliverable hits by `file_path` after ranking, keeping the highest-scored entry.
  const seenDelivPaths = new Set<string>();
  const deduped: typeof adjusted = [];
  for (const entry of adjusted) {
    if (entry.item.kind === 'deliverable' && entry.item.file_path) {
      if (seenDelivPaths.has(entry.item.file_path)) continue;
      seenDelivPaths.add(entry.item.file_path);
    }
    deduped.push(entry);
  }

  // Optional MMR diversity re-ranking with strict parent-issue eviction protection (Bucket 1)
  const finalRanked = extras.enableMmr
    ? applyMmrDiversityRanking(deduped, {
        lambda: extras.mmrLambda,
        limit: Math.min(deduped.length, offset + safeLimit + 16),
        childToParentMap: extras.childToParentMap,
        parentProtectionKeys: extras.parentProtectionKeys,
      })
    : deduped;

  const effectiveSnippetQuery = extras.snippetQuery ?? trimmedQuery;
  const pageSlice = finalRanked.slice(offset, offset + safeLimit);
  const pageItems = pageSlice.map(entry => entry.item);
  const summaries = loadIssueCloseSummaries(db, pageItems);
  const excerpts = extras.deferDeliverableBodySnippets ? undefined : loadDeliverableExcerpts(
    db, pageItems.filter(h => h.kind === 'deliverable' && h.source_kind && h.source_id && h.file_path),
  );
  const hits: RoFindHit[] = pageSlice.map((entry) => {
    const rawSnippet = snippetSources.get(`${entry.item.kind}:${entry.item.id}`);
    const bodySnippet =
      entry.item.kind === 'deliverable' && !extras.deferDeliverableBodySnippets && !(extras.consoleFeed && htmlReport(entry.item))
        ? resolveDeliverableBodySnippet(entry.item, effectiveSnippetQuery, excerpts?.get(entry.item), extras.deliverableRoots)
        : null;
    const closeSummary = entry.item.kind === 'issue' ? summaries.get(entry.item.id) : null;
    const effectiveRawSnippet = closeSummary
      ? rawSnippet
        ? `${rawSnippet}\n${closeSummary}`
        : closeSummary
      : rawSnippet;
    const finalSnippet =
      bodySnippet ??
      (effectiveRawSnippet !== undefined
        ? makeRedactedSnippet(effectiveRawSnippet, effectiveSnippetQuery)
        : undefined);
    const safeSnippet =
      finalSnippet !== undefined
        ? (extras.consoleFeed ? cleanDeliverableRefs(finalSnippet) : finalSnippet)
        : typeof entry.item.snippet === 'string'
          ? redactSecrets(entry.item.snippet)
          : undefined;
    return {
      ...entry.item,
      title: redactSecrets(entry.item.title),
      ...(safeSnippet !== undefined ? { snippet: safeSnippet } : {}),
      score: Math.round(entry.score * 1_000_000) / 1_000_000,
    };
  });
  const hasMore = finalRanked.length > offset + safeLimit;
  const truncated = hasMore || extraTruncated;
  const lastHit = hits[hits.length - 1];
  const nextOffset = offset + hits.length;
  const next =
    truncated && lastHit && nextOffset < MAX_SEARCH_OFFSET
      ? `f${nextOffset}t${lastHit.updated_at || lastHit.at || 0}`
      : null;
  const finalWarnings = warnings ? [...warnings] : [];
  if (asOfTs !== undefined && hits.length > 0) {
    let editedAfterAsOf = 0;
    for (const h of hits) {
      if ((h.kind === 'issue' || h.kind === 'memory') && h.updated_at > asOfTs) {
        const st = temporalStates.get(`${h.kind}:${h.id}`);
        const cancelledOnlyAfterAsOf =
          h.kind === 'issue' &&
          st?.invalidAt !== null &&
          st?.invalidAt !== undefined &&
          st.invalidAt > asOfTs &&
          h.updated_at === st.invalidAt;
        if (!cancelledOnlyAfterAsOf) {
          editedAfterAsOf += 1;
        }
      }
    }
    if (editedAfterAsOf > 0) {
      finalWarnings.push(
        `--as-of filters entity valid-time [valid_at, invalid_at); ${editedAfterAsOf} mutable hit(s) were edited after ${asOfTs} and reflect current text.`,
      );
    }
  }

  return {
    hits,
    next,
    truncated,
    ...(finalWarnings.length > 0 ? { warnings: finalWarnings } : {}),
  };
}
