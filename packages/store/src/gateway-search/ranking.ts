import {
  isTrustedOwnerSenderId,
  normalizeSearchQuery,
  type DetectedEntityId,
} from '../../../platform/src/index.ts';
import {
  PARENT_PROTECTION_BOOST,
  SUPERSEDED_NOTE_WEIGHT,
  type ResolvedTemporalState,
} from '../search-graph.ts';
import { isPureCommitShaQuery, makeOffsetCappedSearchResult } from './query-helpers.ts';
import { SCOPE_WEIGHTS } from './sql-and-statements.ts';
import {
  MAX_SEARCH_OFFSET,
  RECENCY_HALF_LIFE_MS,
  RRF_K,
  type FuseProxySearchResultsInput,
  type RoFindHit,
  type RoSearchResult,
} from './types.ts';

const ACTIVE_ISSUE_DOING_BOOST = 1.24;
const ACTIVE_ISSUE_TODO_BOOST = 1.15;
const DONE_ISSUE_WEIGHT = 0.88;
const CANCELLED_ISSUE_WEIGHT = 0.5;
const COMPACT_HANDOFF_WEIGHT = 0.9;
const NON_NOTE_CHATTER_WEIGHT = 0.45;
const USER_SENDER_BOOST = 1.25;
const EXPLICIT_ENTITY_ID_BOOST = 2.0;

const NON_LEXICAL_RRF_SOURCES = new Set(['dense_int8', 'graph_1hop', 'owner_ref_1hop']);

export function isLexicalRrfSource(source: string): boolean {
  if (NON_LEXICAL_RRF_SOURCES.has(source)) return false;
  if (source.startsWith('semantic')) return false;
  return true;
}

export function buildExplicitEntityKeySet(entityIds?: readonly DetectedEntityId[]): Set<string> {
  const keys = new Set<string>();
  if (!entityIds) return keys;
  for (const ent of entityIds) {
    if (ent.kind === 'issue') keys.add(`issue:${ent.id}`);
    else if (ent.kind === 'note') keys.add(`message:${ent.id}`);
    else if (ent.kind === 'inbox') keys.add(`inbox:${ent.id}`);
  }
  return keys;
}

export function computeHitRankingMultiplier(
  hit: RoFindHit,
  refNowMs: number,
  explicitEntityKeys: ReadonlySet<string>,
  temporal?: ResolvedTemporalState,
  parentProtectionKeys?: ReadonlySet<string>,
  asOfTs?: number,
  pureShaQuery = false,
): number {
  let mult = 1.0;
  const hitKey = `${hit.kind}:${hit.id}`;
  const isExplicitEntity = explicitEntityKeys.has(hitKey);

  if (isExplicitEntity) {
    mult *= EXPLICIT_ENTITY_ID_BOOST;
  }

  if (parentProtectionKeys?.has(hitKey)) {
    mult *= PARENT_PROTECTION_BOOST;
  }

  if (hit.kind === 'issue') {
    // Live queries strictly honor authoritative `hit.status === 'cancelled'` even if a
    // temporal row exists; point-in-time `--as-of` queries evaluate `[valid_at, invalid_at)`.
    const isCancelledAtQueryTime =
      asOfTs !== undefined
        ? temporal
          ? temporal.invalidatedAtQueryTime
          : hit.status === 'cancelled'
        : hit.status === 'cancelled' || Boolean(temporal?.invalidatedAtQueryTime);
    if (isCancelledAtQueryTime) {
      mult *= CANCELLED_ISSUE_WEIGHT;
    } else if (asOfTs === undefined && !isExplicitEntity && !pureShaQuery) {
      if (hit.status === 'doing') {
        mult *= ACTIVE_ISSUE_DOING_BOOST;
      } else if (hit.status === 'todo') {
        mult *= ACTIVE_ISSUE_TODO_BOOST;
      } else if (hit.status === 'done') {
        mult *= DONE_ISSUE_WEIGHT;
      }
    }
  }

  if (hit.kind === 'message' && hit.message_kind === 'note' && temporal?.invalidatedAtQueryTime) {
    mult *= SUPERSEDED_NOTE_WEIGHT;
  }

  if (hit.kind === 'message') {
    if (hit.message_kind === 'compact') {
      mult *= COMPACT_HANDOFF_WEIGHT;
    } else if (hit.message_kind !== 'note') {
      mult *= NON_NOTE_CHATTER_WEIGHT;
    }
  }

  if (isTrustedOwnerSenderId(hit.sender_id)) {
    mult *= USER_SENDER_BOOST;
  }

  const ts = hit.updated_at || hit.at || 0;
  if (ts > 0 && refNowMs > ts && !isExplicitEntity && !pureShaQuery) {
    const ageMs = refNowMs - ts;
    const decay = 1 / (1 + ageMs / RECENCY_HALF_LIFE_MS);
    const isTimelessKnowledge =
      hit.kind === 'memory' || (hit.kind === 'message' && hit.message_kind === 'note');
    if (isTimelessKnowledge) {
      mult *= 0.72 + 0.28 * decay;
    } else if (hit.kind === 'issue' && hit.status === 'done') {
      mult *= 0.48 + 0.52 * decay;
    } else {
      mult *= 0.58 + 0.42 * decay;
    }
  }

  return mult;
}

/**
 * Fuses proxy-mode DB hits (already RRF+multiplier scored by `SearchReadOnlyQueries.search`)
 * with local workspace `rg` doc hits using the same RRF (`k = 60`, `SCOPE_WEIGHTS.docs`) and
 * recency decay formula as `fuseScopeLists`, emitting a unified offset cursor (`f<offset>t<ts>`).
 */
export function fuseProxySearchResults(input: FuseProxySearchResultsInput): RoSearchResult {
  const safeLimit = Math.max(1, Math.min(input.limit, 200));
  const safeOffset = Math.max(0, Math.trunc(input.offset));
  if (safeOffset >= MAX_SEARCH_OFFSET) {
    return makeOffsetCappedSearchResult(safeOffset, input.warnings);
  }

  let maxTs = 0;
  for (const h of input.dbHits) {
    const ts = h.updated_at || h.at || 0;
    if (ts > maxTs) maxTs = ts;
  }
  for (const h of input.docHits) {
    const ts = h.updated_at || h.at || 0;
    if (ts > maxTs) maxTs = ts;
  }
  const refNowMs = input.asOfTs !== undefined ? input.asOfTs : maxTs > 0 ? maxTs : Date.now();
  const pureShaQuery = isPureCommitShaQuery(normalizeSearchQuery(input.query));

  type RankedEntry = { item: RoFindHit; score: number; ts: number; order: number };
  const byKey = new Map<string, RankedEntry>();
  let orderCounter = 0;

  for (let i = 0; i < input.dbHits.length; i += 1) {
    const hit = input.dbHits[i]!;
    const key = `${hit.kind}:${hit.id}`;
    const rawScore =
      typeof hit.score === 'number' && Number.isFinite(hit.score)
        ? hit.score
        : Math.round((1.0 / (RRF_K + i + 1)) * 1_000_000) / 1_000_000;
    const ts = hit.updated_at || hit.at || 0;
    const prev = byKey.get(key);
    if (!prev || rawScore > prev.score) {
      byKey.set(key, {
        item: { ...hit, score: rawScore },
        score: rawScore,
        ts,
        order: prev ? prev.order : orderCounter++,
      });
    }
  }

  for (let i = 0; i < input.docHits.length; i += 1) {
    const hit = input.docHits[i]!;
    const key = `${hit.kind}:${hit.id}`;
    const rrfScore = SCOPE_WEIGHTS.docs / (RRF_K + i + 1);
    const ts = hit.updated_at || hit.at || 0;
    const recencyMult =
      ts > 0 && refNowMs > ts && !pureShaQuery
        ? 0.58 + 0.42 * (1 / (1 + (refNowMs - ts) / RECENCY_HALF_LIFE_MS))
        : 1.0;
    const score = Math.round(rrfScore * recencyMult * 1_000_000) / 1_000_000;
    const prev = byKey.get(key);
    if (!prev || score > prev.score) {
      byKey.set(key, {
        item: { ...hit, score },
        score,
        ts,
        order: prev ? prev.order : orderCounter++,
      });
    }
  }

  const ranked = [...byKey.values()];
  ranked.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 1e-12) return scoreDiff;
    if (b.ts !== a.ts) return b.ts - a.ts;
    return a.order - b.order;
  });

  const hits = ranked.slice(safeOffset, safeOffset + safeLimit).map((e) => e.item);
  const hasMore = ranked.length > safeOffset + safeLimit;
  const truncated = hasMore || input.dbTruncated || input.rgTruncated;
  const lastHit = hits[hits.length - 1];
  const nextOffset = safeOffset + hits.length;
  const next =
    truncated && lastHit && nextOffset < MAX_SEARCH_OFFSET
      ? `f${nextOffset}t${lastHit.updated_at || lastHit.at || 0}`
      : null;

  return {
    hits,
    next,
    truncated,
    ...(input.warnings && input.warnings.length > 0 ? { warnings: [...input.warnings] } : {}),
  };
}
