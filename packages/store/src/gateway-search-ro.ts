export type {
  RoNoteView,
  RoRecordReadView,
} from './gateway-record-ro.ts';
export { parseCursorOffset } from './gateway-search/query-helpers.ts';
export { fuseProxySearchResults } from './gateway-search/ranking.ts';
export { SearchReadOnlyQueries } from './gateway-search/search-queries.ts';
export {
  MAX_SEARCH_OFFSET,
  type DenseSearchOptions,
  type FuseProxySearchResultsInput,
  type RoFindHit,
  type RoSearchResult,
  type SearchExecutionDiagnostics,
  type SearchQueryOptions,
  type SearchReadOnlyOptions,
  type SearchSemanticCandidateHook,
} from './gateway-search/types.ts';
