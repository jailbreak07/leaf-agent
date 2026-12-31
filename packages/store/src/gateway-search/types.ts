import type { StatementSync } from 'node:sqlite';
import type {
  DetectedEntityId,
  RrfCandidateList,
} from '../../../platform/src/index.ts';
import type { ActorVisibilityScope } from '../queries.ts';

export const RRF_K = 60;
export const MAX_SEARCH_OFFSET = 20_000;
export const RECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;

export interface RawMessageSearchRow {
  id: string;
  actor_id: string;
  kind: string;
  summary: string;
  created_at: number;
  meta: string;
}

export interface RawInboxSearchRow {
  seq: number;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  ref_id: string | null;
  payload: string;
  created_at: number;
}

export interface RawDeliverableSearchRow {
  source_kind: string;
  source_id: string;
  file_n: number;
  file_path: string;
  file_name: string;
  file_format: string;
  file_role: string;
  message_id: string;
  from_actor: string;
  at: number;
  from_feed: number;
  title: string;
}

export interface RoFindHit {
  kind: 'issue' | 'inbox' | 'memory' | 'deliverable' | 'docs' | 'message';
  id: string;
  name?: string;
  num?: number;
  title: string;
  snippet: string;
  score?: number;
  status?: string;
  priority?: number;
  scope?: string;
  file_path?: string;
  file_name?: string;
  file_format?: string;
  file_role?: string;
  line_number?: number;
  source_kind?: string;
  source_id?: string;
  message_id?: string;
  message_kind?: string;
  feed_seq?: number;
  actor_id?: string;
  sender_id?: string;
  target_actor_id?: string;
  ref_id?: string | null;
  issue_title?: string;
  from?: string;
  at?: number;
  updated_at: number;
}

export type QueryEmbedderFn = (
  query: string,
  opts: {
    readonly model: string;
    readonly dims: number;
    readonly signal: AbortSignal;
  },
) => Promise<ArrayLike<number> | null>;

export type DenseEmbeddingProvider = 'gemini' | 'openai';

export interface DenseSearchOptions {
  /** Explicitly enables dense retrieval (default: false unless `LEAF_SEARCH_DENSE_ENABLED=1`). */
  readonly enabled?: boolean;
  /** Wire protocol for HTTP query embedding (`'gemini'` `:embedContent` or `'openai'` `/embeddings`; default: `'gemini'`). */
  readonly provider?: DenseEmbeddingProvider;
  /** Embedding model name stored in `context_embeddings.model` (default: `gemini-embedding-001`). */
  readonly model?: string;
  /** Vector dimensionality (default: `384`). */
  readonly dims?: number;
  /** Hard timeout in ms before silently falling back to local A4 (clamped to `<= 400ms`). */
  readonly timeoutMs?: number;
  /** Minimum cosine similarity threshold to retain a dense candidate (default: `0.25`). */
  readonly minSimilarity?: number;
  /** Optional API key override (falls back strictly to `env.LEAF_EMBEDDING_API_KEY`; keyless allowed only for loopback OpenAI-compatible runtimes). */
  readonly apiKey?: string;
  /** Optional embedding API base URL override (falls back to `env.LEAF_EMBEDDING_API_BASE`). */
  readonly apiBaseUrl?: string;
  /** Optional custom `fetch` implementation for testing or proxying. */
  readonly fetchImpl?: typeof fetch;
  /** Optional pre-computed query vector (bypasses network call while still running Int8 search). */
  readonly queryVector?: ArrayLike<number> | null;
  /** Optional custom async query embedder function (subject to the same strict 400ms timeout). */
  readonly embedQuery?: QueryEmbedderFn;
}

/**
 * Optional extension contract for plugging external semantic candidate retrieval into
 * `SearchReadOnlyQueries.searchAsync` RRF fusion without coupling core search to a vendor.
 */
export interface SearchSemanticCandidateHook {
  retrieve(req: {
    readonly query: string;
    readonly scopes: ReadonlySet<string>;
    readonly limit: number;
    readonly actorId?: string;
    readonly asOfTs?: number;
  }): Promise<RrfCandidateList<RoFindHit> | null>;
}

export interface SearchQueryOptions {
  /** Command palette searches delivered conversations. Agent searches retain full inbox history. */
  consoleFeed?: boolean;
  cursor?: string | null;
  word?: boolean;
  fixed?: boolean;
  ignoreCase?: boolean;
  globs?: readonly string[];
  context?: number;
  paths?: readonly string[];
  allWorkspaces?: boolean;
  cwd?: string;
  allowCwdFallback?: boolean;
  allowedRoots?: readonly string[];
  actorId?: string;
  /** Exclude user/input echoes from the caller's currently active turn. */
  excludeSelfTurnId?: string;
  extraRoots?: readonly string[];
  rgBin?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Optional valid-time point-in-time timestamp (epoch ms) filtering `[valid_at, invalid_at)`. */
  asOfTs?: number;
  /** When true, includes bi-temporally invalidated/superseded notes & memories (downweighted instead of filtered). */
  includeInvalidated?: boolean;
  /** When true, also excludes cancelled issues (used by shadow/turn recommender for 0% stale leakage). */
  excludeCancelledIssues?: boolean;
  /** Optional 384d Int8 dense retrieval configuration (default disabled / local-first; 400ms hard fallback to A4). */
  dense?: DenseSearchOptions | null;
  /** Optional pluggable semantic candidate retriever fused via RRF in `searchAsync`. */
  semanticRetriever?: SearchSemanticCandidateHook | null;
  /** When true, applies MMR diversity ranking with parent-issue eviction protection. */
  enableMmr?: boolean;
  /** Optional MMR relevance/diversity lambda in `(0, 1]` (default: `0.72`). */
  mmrLambda?: number;
  /** Optional escape hatch to skip deterministic 1-hop graph expansion. */
  disableGraph?: boolean;
  /** Optional abort signal (cancels in-flight `rg` subprocesses and bounded async snippet I/O). */
  signal?: AbortSignal;
}

export interface RoSearchResult {
  hits: RoFindHit[];
  next: string | null;
  truncated: boolean;
  warnings?: string[];
}

export interface SearchReadOnlyOptions<TFile = unknown> {
  getIssueSummaryById?: (
    idOrNum: string,
  ) => { body: string; updated_at: number; title: string } | null;
  extractFileLinks?: (text: string) => TFile[];
  defaultRoots?: readonly string[];
  /** Offload synchronous DB search scopes to a read-only worker thread during `searchAsync`. */
  offloadDbSearch?: boolean;
}

export interface DeferredFixedDeliverablesCheck {
  readonly fixedNeedleLower: string;
  readonly fixedNeedleCaseInvariant: boolean;
  readonly pendingByKey: Map<string, string>;
}

export interface DbScopeSearchOutput {
  selfTurnKeys?: ReadonlySet<string>;
  lists: RrfCandidateList<RoFindHit>[];
  anyScopeTruncated: boolean;
  snippetSources: Map<string, string>;
  entityIds: readonly DetectedEntityId[];
  actorScope: ActorVisibilityScope | null;
  isScoped: boolean;
  canReadWorkspaceKnowledge: boolean;
  /** Effective query string (tail segments for >128-token multi-paragraph queries, else normalized query). */
  effectiveQuery: string;
  /** Primary query string used for snippet highlighting (final tail segment for segmented long queries). */
  snippetQuery: string;
  /** Deliverable candidates whose fixed-substring disk verification was deferred to async I/O. */
  deferredFixedDeliverables?: DeferredFixedDeliverablesCheck;
}

export interface PreparedSearchStatements {
  readonly stmtSearchIssuesFtsV2: StatementSync | null;
  readonly stmtSearchIssuesLike: StatementSync;
  readonly stmtSearchInboxFtsV2: StatementSync | null;
  readonly stmtSearchInboxFtsV2Windowed: StatementSync | null;
  readonly stmtSearchInboxLike: StatementSync;
  readonly stmtSearchDeliverablesFtsV3: StatementSync | null;
  readonly stmtSearchDeliverablesFtsV3All: StatementSync | null;
  readonly stmtSearchDeliverablesLike: StatementSync | null;
  readonly stmtSearchDeliverablesLikeAll: StatementSync | null;
  readonly deliverablesHasRemovedColumn: boolean;
  readonly stmtSearchNotesFtsV2: StatementSync | null;
  readonly stmtSearchNotesLike: StatementSync;
  readonly stmtSearchMessagesFtsV2: StatementSync | null;
  readonly stmtSearchMessagesLike: StatementSync;
}

export type DeferSnippetFn = (kind: RoFindHit['kind'], id: string, rawText: string) => string;

export interface SearchExecutionDiagnostics {
  readonly usedDense: boolean;
  readonly fallbackReason: string | null;
  readonly filteredInvalidatedCount: number;
  readonly childToParentMap: ReadonlyMap<string, string>;
  readonly parentProtectionKeys: ReadonlySet<string>;
}

export interface SearchExecution {
  readonly result: RoSearchResult;
  readonly diagnostics: SearchExecutionDiagnostics;
}

export interface SearchCacheEntry extends SearchExecution {
  readonly createdAt: number;
  readonly watermarkKey: string;
}

export interface InFlightSearchEntry {
  promise: Promise<SearchExecution>;
  readonly controller: AbortController;
  activeCallers: number;
}

export interface FuseProxySearchResultsInput {
  readonly query: string;
  readonly dbHits: readonly RoFindHit[];
  readonly docHits: readonly RoFindHit[];
  readonly limit: number;
  readonly offset: number;
  readonly dbTruncated: boolean;
  readonly rgTruncated: boolean;
  readonly warnings?: readonly string[];
  readonly asOfTs?: number;
}

export interface ParsedSearchInputs {
  rawFixedQuery: string | undefined;
  trimmed: string;
  safeLimit: number;
  offset: number;
  scopes: Set<string>;
  candidateLimit: number;
  effectiveScopeOpts: SearchQueryOptions;
}
