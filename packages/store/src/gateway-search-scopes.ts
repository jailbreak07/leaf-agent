/**
 * Per-scope SQLite FTS5 v2/v3 & LIKE search executors, scoped statement caching,
 * and column specs for `gateway-search-ro.ts`.
 */

export { getCachedPreparedStatement } from './db.ts';
export {
  attachConsoleIssueTitles,
  createDeferredSnippet,
  hydrateDeliverableSearchHits,
  hydrateIssueSearchHits,
  isSystemPinMemoryNoteRow,
  loadDeliverableExcerpts,
  mapDeliverableSearchHit,
  mapInboxSearchHit,
  mapIssueSearchHit,
  mapMessageSearchHit,
  projectConsoleSearchLists,
} from './gateway-search/hit-mappers.ts';
export { filterWeakOrOnlyCandidateLists } from './gateway-search/query-helpers.ts';
export { queryDbSearchScopes } from './gateway-search/scope-executors.ts';
export {
  DELIV_ALIASED,
  DELIV_COLS,
  INBOX_ALIASED,
  INBOX_BASE_WHERE,
  INBOX_COLS,
  ISSUE_ALIASED,
  ISSUE_COLS,
  MSG_ALIASED,
  MSG_BASE_WHERE,
  MSG_COLS,
  SCOPE_WEIGHTS,
  SEARCH_MESSAGES_FTS_V2_SQL,
  SEARCH_NOTES_FTS_V2_SQL,
  buildBoundedFtsSql,
  buildWindowedInboxFtsSql,
  consoleFeedInboxSearchFilterSql,
  inboxBaseWhereSql,
  wrapMessagesFtsMatchQuery,
  wrapNotesFtsMatchQuery,
} from './gateway-search/sql-and-statements.ts';
export type {
  DbScopeSearchOutput,
  DeferSnippetFn,
  DeferredFixedDeliverablesCheck,
  DenseEmbeddingProvider,
  DenseSearchOptions,
  PreparedSearchStatements,
  QueryEmbedderFn,
  RawDeliverableSearchRow,
  RawInboxSearchRow,
  RawMessageSearchRow,
  RoFindHit,
  RoSearchResult,
  SearchQueryOptions,
  SearchReadOnlyOptions,
  SearchSemanticCandidateHook,
} from './gateway-search/types.ts';
