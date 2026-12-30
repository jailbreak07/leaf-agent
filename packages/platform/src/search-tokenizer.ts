/**
 * Unified lexical search tokenization, FTS5 query building, multi-token snippet extraction,
 * and Reciprocal Rank Fusion (RRF, k=60).
 *
 * Pure JS/TS with zero native or npm dependencies. Designed for SQLite FTS5
 * `content='', contentless_delete=1` tables using `porter unicode61` / `unicode61`.
 */

export { broadenCjkRun, segmentCjkRun, type SegmentCjkRunOptions } from './search-tokenizer/cjk.ts';
export { MAX_FTS_PHRASE_TOKENS, countFtsTokens } from './search-tokenizer/fts-phrases.ts';
export { normalizeSearchIndexText, spaceCjkChars, splitIdentifierParts } from './search-tokenizer/index-text.ts';
export { extractExplicitEntityIds, type DetectedEntityId } from './search-tokenizer/query-input.ts';
export {
  buildLexicalFtsQuery,
  buildLexicalFtsQueryPlan,
  type LexicalFtsQueryOptions,
  type LexicalFtsQueryPlan,
} from './search-tokenizer/query-plan.ts';
export {
  fuseRankedLists,
  type RrfCandidateList,
  type RrfFusedItem,
  type RrfFuseOptions,
} from './search-tokenizer/rank-fusion.ts';
export { extractSnippetTerms, makeSnippet } from './search-tokenizer/snippet.ts';
export { isSearchStopword } from './search-tokenizer/stopwords.ts';
export { MAX_FTS_TOTAL_PHRASE_TOKENS, MAX_OR_SEARCH_TOKENS } from './search-tokenizer/term-collector.ts';
