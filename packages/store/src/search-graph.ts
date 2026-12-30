/**
 * Deterministic 1-hop entity association graph expansion, parent-issue protection,
 * and valid-time `[valid_at, invalid_at)` evaluation (`A4+`) for `SearchReadOnlyQueries`.
 *
 * Strictly read-only, zero external dependencies, gracefully falls back on unmigrated
 * legacy DBs lacking `search_edges` / `search_temporal`, and keeps local P95 well under 25ms.
 */

export { expandDeterministicSearchGraph } from './search-graph/expand.ts';
export {
  filterCandidateListsForAsOf,
  loadBitemporalStatesForHits,
  type ResolvedTemporalState,
} from './search-graph/temporal.ts';
export {
  GRAPH_1HOP_LIST_WEIGHT,
  OWNER_REF_1HOP_LIST_WEIGHT,
  PARENT_PROTECTION_BOOST,
  SUPERSEDED_NOTE_WEIGHT,
  type GraphExpansionOutput,
} from './search-graph/types.ts';
