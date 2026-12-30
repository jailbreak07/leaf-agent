/**
 * Streaming ripgrep (`rg --json`) workspace file & document search.
 *
 * Replaces the legacy `workspace_docs` + `workspace_docs_fts` SQLite sync table with
 * live, zero-bloat streaming search over scoped workspace roots.
 */

export { extractCleanHtmlText } from './html-text-scanner.ts';
export {
  MAX_HTTP_SEARCH_GLOBS,
  MAX_HTTP_SEARCH_PATHS,
  collectAuthorizedSearchRoots,
  isForbiddenSearchRoot,
  normalizeSearchRoots,
  resolveSearchRoots,
  splitSearchDirList,
  validateHttpSearchParams,
  type NormalizeSearchRootsOptions,
  type ValidateSearchParamsResult,
} from './rg-search-fallback.ts';
export { searchWorkspaceFilesWithRg } from './rg-search/search.ts';
export {
  DEFAULT_RG_MAX_FILES,
  DEFAULT_RG_MAX_FILE_SIZE,
  DEFAULT_RG_MAX_MATCHES_PER_FILE,
  DEFAULT_RG_TIMEOUT_MS,
  type ResolveSearchRootsOptions,
  type RgContextLine,
  type RgFileHit,
  type RgLineMatch,
  type RgSearchOptions,
  type RgSearchResult,
  type RgSubmatch,
} from './rg-search/types.ts';
