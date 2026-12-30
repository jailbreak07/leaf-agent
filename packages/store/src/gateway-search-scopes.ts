/**
 * Per-scope SQLite FTS5 v2/v3 & LIKE search executors, scoped statement caching,
 * and column specs for `gateway-search-ro.ts`.
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { forEachChunk, getCachedPreparedStatement, prepareInboxQuery, sqlPlaceholders } from './db.ts';
import {
  INBOX_FTS_MAX_CHARS,
  INBOX_FTS_TAIL_WHERE,
  MESSAGES_META_FTS_CONTENT_MAX_CHARS,
  MESSAGES_META_FTS_SUMMARY_MAX_CHARS,
  MESSAGES_META_FTS_TAIL_WHERE,
  inboxFtsSourceText,
  messageMetaFtsSourceTexts,
} from './inbox-search.ts';
export { getCachedPreparedStatement } from './db.ts';
import {
  MAX_FTS_TOTAL_PHRASE_TOKENS,
  MAX_LIKE_PATTERN_CHARS,
  MAX_SEARCH_TOKENS,
  buildLexicalFtsQueryPlan,
  buildMultiTokenLikeWhere,
  escapeLikePattern,
  extractExplicitEntityIds,
  extractSnippetTerms,
  isSearchStopword,
  normalizeSearchQuery,
  type DetectedEntityId,
  type LexicalFtsQueryPlan,
  type RrfCandidateList,
} from '../../platform/src/index.ts';
import {
  collectDeliverableWorkspaceRoots,
  readBoundedDeliverableSnippetBody,
} from './deliverable-snippet.ts';
import {
  canActorReadSystemPinNoteMeta,
  resolveActorVisibilityScope,
  type ActorVisibilityScope,
} from './queries.ts';
import {
  extractFeedText,
  firstLineTitle,
  safeParseJsonOrEmpty,
  type RawIssueProjectionRow,
} from './record-helpers.ts';
import { nonCancelledInboxSqlPredicate } from './owner-inbox.ts';
import { FEED_HIST_WHERE, FEED_INBOX_WHERE, INBOX_SEQ_BASE, type ReadOnlyStoreContext } from './watermarks.ts';

export const ISSUE_COLS = 'id, num, title, body, status, priority, updated_at';
export const INBOX_COLS = 'seq, target_actor_id, sender_id, kind, ref_id, payload, created_at';
export const DELIV_COLS =
  'source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title';
export const MSG_COLS = 'id, actor_id, kind, summary, created_at, meta';

export const ISSUE_ALIASED = ISSUE_COLS.replaceAll(/\b(\w+)\b/g, 'i.$1');
export const INBOX_ALIASED = INBOX_COLS.replaceAll(/\b(\w+)\b/g, 'ib.$1');
export const DELIV_ALIASED = DELIV_COLS.replaceAll(/\b(\w+)\b/g, 'd.$1');
export const MSG_ALIASED = MSG_COLS.replaceAll(/\b(\w+)\b/g, 'm.$1');

export function inboxBaseWhereSql(alias = ''): string {
  const p = alias ? `${alias}.` : '';
  return `${p}kind NOT IN ('idle_sweep', 'issue.read') AND (NOT json_valid(${p}payload) OR COALESCE(json_extract(${p}payload, '$.cc'), 0) != 1) AND ${nonCancelledInboxSqlPredicate(alias)}`;
}
export const INBOX_BASE_WHERE = inboxBaseWhereSql();
export const MSG_BASE_WHERE = `role != 'tool' AND kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files')`;

/**
 * Builds an FTS5 candidate query with SQLite doing relevance ranking before the result limit.
 * The former rowid-ended window made every match between the newest and oldest slices
 * invisible once a common term occurred more than a few hundred times. Keeping the rank and
 * rowid as private projections avoids changing any public search row shape. Candidate joins
 * and predicates stay inside the FTS subquery so visibility and temporal filters apply first.
 */
export function buildBoundedFtsSql(opts: {
  ftsTable: string;
  bm25Weights: string;
  projectedCols: string;
  resultJoinSql: string;
  candidateJoinSql?: string;
  candidateWhereSql?: string | null;
}): string {
  const candidateJoin = opts.candidateJoinSql ? ` ${opts.candidateJoinSql}` : '';
  const candidateWhere = opts.candidateWhereSql ? ` AND (${opts.candidateWhereSql})` : '';
  // Keep the FTS coroutine as the outer side of the result join. A planner may otherwise
  // choose a full scan of the projected content table after ANALYZE, even though the join
  // key is the INTEGER PRIMARY KEY rowid.
  const resultJoin = opts.resultJoinSql.replace(/^JOIN\b/i, 'CROSS JOIN');
  return `SELECT ${opts.projectedCols}, f.__search_rank, f.__search_rowid
    FROM (
      SELECT ${opts.ftsTable}.rowid AS __search_rowid,
             bm25(${opts.ftsTable}, ${opts.bm25Weights}) AS __search_rank
      FROM ${opts.ftsTable}${candidateJoin}
      WHERE ${opts.ftsTable} MATCH ?${candidateWhere}
      ORDER BY __search_rank, ${opts.ftsTable}.rowid DESC
      LIMIT ?
    ) f ${resultJoin}`;
}

/**
 * FTS5 v2 SQL for notes/compact and non-note messages. `kind` column weight is 0.0 in
 * `bm25(...)` so `note` vs `compact` IDF never skews ranking.
 */
export const SEARCH_NOTES_FTS_V2_SQL = buildBoundedFtsSql({
  ftsTable: 'messages_meta_fts_v2',
  bm25Weights: '15.0, 0.0, 1.0, 2.0',
  projectedCols: MSG_ALIASED,
  candidateJoinSql: 'JOIN messages_meta m_candidate ON m_candidate.rowid = messages_meta_fts_v2.rowid',
  candidateWhereSql: `m_candidate.role != 'tool' AND m_candidate.kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files') AND m_candidate.kind IN ('note', 'compact')`,
  resultJoinSql: 'JOIN messages_meta m ON m.rowid = f.__search_rowid',
});

export const SEARCH_MESSAGES_FTS_V2_SQL = buildBoundedFtsSql({
  ftsTable: 'messages_meta_fts_v2',
  bm25Weights: '15.0, 0.0, 1.0, 2.0',
  projectedCols: MSG_ALIASED,
  candidateJoinSql: 'JOIN messages_meta m_candidate ON m_candidate.rowid = messages_meta_fts_v2.rowid',
  candidateWhereSql: `m_candidate.role != 'tool' AND m_candidate.kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files') AND m_candidate.kind NOT IN ('note', 'compact') AND m_candidate.id NOT LIKE 'inbox:%'`,
  resultJoinSql: 'JOIN messages_meta m ON m.rowid = f.__search_rowid',
});

export function wrapNotesFtsMatchQuery(queryStr: string): string {
  return `kind : ("note" OR "compact") AND (${queryStr})`;
}

function wrapSystemPinNoteFtsMatchQuery(queryStr: string): string {
  return `kind : "note" AND (${queryStr})`;
}

export function wrapMessagesFtsMatchQuery(queryStr: string): string {
  return `(${queryStr}) NOT kind : ("note" OR "compact") NOT id : ^"inbox"`;
}

const EXACT_PASS_WEIGHT_FACTOR = 1.0;
const BROADENED_PASS_WEIGHT_FACTOR = 0.65;
const OR_PASS_WEIGHT_FACTOR = 0.35;
const ENTITY_ID_DIRECT_WEIGHT = 3.0;
export const SCOPE_WEIGHTS = {
  issues: 1.02,
  notes: 1.04,
  docs: 1.01,
  inbox: 1.0,
  memories: 1.0,
  deliverables: 0.99,
  messages: 0.98,
} as const;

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

// Page hits are already deduplicated by path, but a path may have several
// revisions or belong to more than one issue. Resolve the original tuple
// and preference order for every key in a single statement.
export function loadDeliverableExcerpts<T extends Pick<RoFindHit, 'source_kind' | 'source_id' | 'file_path'>>(
  db: DatabaseSync,
  items: readonly T[],
): Map<T, string | null> {
  const excerpts = new Map<T, string | null>();
  if (!items.length) return excerpts;
  const sql = (order: string) => `SELECT k.key AS idx, (
    SELECT d.content_excerpt FROM deliverables d
    WHERE d.source_kind = json_extract(k.value, '$[0]')
      AND d.source_id = json_extract(k.value, '$[1]')
      AND d.file_path = json_extract(k.value, '$[2]')
    ${order} LIMIT 1
  ) AS content_excerpt FROM json_each(?) k`;
  const stmt = getCachedPreparedStatement(db, sql('ORDER BY d.removed_from_source, (d.content_excerpt IS NULL), d.rowid'))
    ?? getCachedPreparedStatement(db, sql(''));
  if (!stmt) return excerpts;
  try {
    const keys = items.map(item => [item.source_kind, item.source_id, item.file_path]);
    for (const row of stmt.iterate(JSON.stringify(keys))) {
      excerpts.set(items[Number(row.idx)]!, row.content_excerpt as string | null);
    }
  } catch {
    // Excerpts are optional on older schemas.
  }
  return excerpts;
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

function extractMessageDisplayText(row: RawMessageSearchRow): string {
  const meta = safeParseJsonOrEmpty(row.meta) as Record<string, unknown>;
  const content =
    typeof meta.content === 'string' && meta.content.trim().length > 0
      ? meta.content
      : typeof meta.text === 'string' && meta.text.trim().length > 0
        ? meta.text
        : '';
  if (content && (!row.summary || content.length > row.summary.length)) {
    return content;
  }
  return row.summary || content;
}

/**
 * Evaluates whether a `messages_meta` note row belongs to `--scope memories` (active or
 * historical `systemPin` decision/memory notes) under live, `--include-invalidated`, or `--as-of`.
 */
export function isSystemPinMemoryNoteRow(
  row: { kind: string; created_at: number; meta: string },
  opts: { asOfTs?: number; includeInvalidated?: boolean },
  nowMs = Date.now(),
): boolean {
  if (row.kind !== 'note') return false;
  const meta = safeParseJsonOrEmpty(row.meta) as Record<string, unknown>;
  const isPinned = meta.systemPin === true || meta.systemPin === 1;
  const isExplicitlyUnpinned = meta.systemPin === false || meta.systemPin === 0;
  const rawUnpinnedAt =
    typeof meta.unpinnedAt === 'number' && Number.isFinite(meta.unpinnedAt) && meta.unpinnedAt > 0
      ? Math.trunc(meta.unpinnedAt)
      : null;
  const wasEverPinned = isPinned || (isExplicitlyUnpinned && rawUnpinnedAt !== null);
  if (!wasEverPinned) return false;

  const rawValidAt =
    typeof meta.validAt === 'number' && Number.isFinite(meta.validAt) && meta.validAt > 0
      ? Math.trunc(meta.validAt)
      : null;
  const rawPinnedAt =
    typeof meta.pinnedAt === 'number' && Number.isFinite(meta.pinnedAt) && meta.pinnedAt > 0
      ? Math.trunc(meta.pinnedAt)
      : null;
  const createdAt = Math.max(0, Math.trunc(Number(row.created_at) || 0));
  const validAt =
    rawValidAt ?? (rawPinnedAt !== null ? Math.min(createdAt || rawPinnedAt, rawPinnedAt) : createdAt);

  const rawInvalidAt =
    typeof meta.invalidAt === 'number' && Number.isFinite(meta.invalidAt) && meta.invalidAt > 0
      ? Math.trunc(meta.invalidAt)
      : typeof meta.supersededAt === 'number' &&
          Number.isFinite(meta.supersededAt) &&
          meta.supersededAt > 0
        ? Math.trunc(meta.supersededAt)
        : null;
  const effectiveEndAt =
    rawUnpinnedAt !== null && rawInvalidAt !== null
      ? Math.min(rawUnpinnedAt, rawInvalidAt)
      : (rawUnpinnedAt ?? (isPinned ? null : rawInvalidAt));

  if (opts.asOfTs !== undefined) {
    if (validAt > opts.asOfTs) return false;
    if (opts.includeInvalidated) return true;
    return effectiveEndAt === null || effectiveEndAt > opts.asOfTs;
  }

  if (opts.includeInvalidated) return true;
  return isPinned && (effectiveEndAt === null || effectiveEndAt > nowMs);
}

export type DeferSnippetFn = (kind: RoFindHit['kind'], id: string, rawText: string) => string;

export function createDeferredSnippet(
  snippetSources?: Map<string, string>,
  overwrite = false,
): DeferSnippetFn {
  return (kind, id, rawText) => {
    if (snippetSources) {
      const key = `${kind}:${id}`;
      if (overwrite || !snippetSources.has(key)) snippetSources.set(key, rawText);
    }
    return '';
  };
}

export function mapInboxSearchHit(
  ib: RawInboxSearchRow,
  rootId: string,
  deferSnippet: DeferSnippetFn,
  precomputedText?: string,
): RoFindHit {
  const text = precomputedText ?? (extractFeedText(safeParseJsonOrEmpty(ib.payload)) || '');
  const id = `inbox:${ib.seq}`;
  const label = ib.ref_id ? `${ib.kind} ${ib.ref_id}` : ib.kind;
  return {
    kind: 'inbox',
    id,
    name: id,
    title: firstLineTitle(text, 80) || label,
    snippet: deferSnippet('inbox', id, text || label),
    message_kind: ib.kind,
    sender_id: ib.sender_id,
    target_actor_id: ib.target_actor_id,
    ref_id: ib.ref_id,
    from: ib.sender_id || rootId,
    at: Number(ib.created_at),
    updated_at: Number(ib.created_at),
  };
}

// Graph and semantic expansion can add inbox rows outside the lexical SQL.
// Resolve feed identities in batches before fusion, retaining normal navigation
// for branch conversations and non-feed records such as notes.
export function projectConsoleSearchLists(
  ctx: ReadOnlyStoreContext,
  lists: readonly RrfCandidateList<RoFindHit>[],
): RrfCandidateList<RoFindHit>[] {
  const seqs = new Set<number>(), ids = new Set<string>();
  for (const { items } of lists) {
    for (const hit of items) {
      if (hit.kind === 'inbox') seqs.add(Number(hit.id.slice(6)));
      if (hit.kind === 'message' && hit.message_kind !== 'note' && hit.message_kind !== 'compact') ids.add(hit.id);
    }
  }
  const rootId = ctx.getRootActorId();
  const inbox = new Map<string, Partial<RoFindHit>>();
  const history = new Map<string, Partial<RoFindHit>>();
  forEachChunk([...seqs], 500, (chunk) => {
    const rows = ctx.db.prepare(
      `SELECT seq, target_actor_id, COALESCE(ref_id, CASE WHEN json_valid(payload) THEN json_extract(payload, '$.about') END) AS about
       FROM inbox WHERE seq IN (${sqlPlaceholders(chunk.length)}) AND ${FEED_INBOX_WHERE}`,
    ).all(...chunk);
    for (const row of rows) {
      const ref = typeof row.about === 'string' && row.about.trim();
      const main = row.target_actor_id === 'user' || row.target_actor_id === 'root' || row.target_actor_id === rootId;
      inbox.set(`inbox:${row.seq}`, ref ? { ref_id: ref } : main ? { feed_seq: INBOX_SEQ_BASE + Number(row.seq) } : {});
    }
  });
  forEachChunk([...ids], 500, (chunk) => {
    const rows = ctx.db.prepare(
      `SELECT id, rowid, CASE WHEN json_valid(meta) THEN json_extract(meta, '$.about') END AS about
       FROM messages_meta WHERE id IN (${sqlPlaceholders(chunk.length)}) AND ${FEED_HIST_WHERE}`,
    ).all(...chunk);
    for (const row of rows) {
      const ref = typeof row.about === 'string' && row.about.trim();
      history.set(String(row.id), ref ? { ref_id: ref } : { feed_seq: Number(row.rowid) });
    }
  });
  return lists.map(list => ({
    ...list,
    items: list.items.flatMap((hit): RoFindHit[] => {
      const projection = hit.kind === 'inbox' ? inbox.get(hit.id) : hit.kind === 'message' ? history.get(hit.id) : undefined;
      if (hit.kind === 'inbox' && !projection) return [];
      return [projection ? { ...hit, ...projection } : hit];
    }),
  }));
}

// A comment can be the only hit for its issue on this page. Keep its own
// title and anchor intact, and fetch the issue labels in one bounded query.
export function attachConsoleIssueTitles(db: DatabaseSync, hits: RoFindHit[]): void {
  const ids = new Set<string>();
  for (const hit of hits) {
    if (hit.ref_id && /^I\d+$/.test(hit.ref_id)) ids.add(hit.ref_id);
  }
  if (!ids.size) return;
  const stmt = getCachedPreparedStatement(
    db, `SELECT id, title FROM issues WHERE id IN (${sqlPlaceholders(ids.size)})`,
  );
  if (!stmt) return;
  const rows = stmt.all(...ids) as Array<{ id: string; title: string }>;
  const titles = new Map(rows.map(row => [row.id, row.title]));
  for (const hit of hits) {
    const title = hit.ref_id && titles.get(hit.ref_id);
    if (title) hit.issue_title = title;
  }
}

export function hydrateIssueSearchHits(
  db: DatabaseSync,
  issueIds: readonly string[],
  rootId: string,
  deferSnippet: DeferSnippetFn,
  out: Map<string, RoFindHit>,
  asOfTs?: number,
): void {
  if (issueIds.length === 0) return;
  const stmt = getCachedPreparedStatement(
    db,
    `SELECT ${ISSUE_COLS}, created_at FROM issues WHERE id IN (${sqlPlaceholders(issueIds.length)})`,
  );
  if (!stmt) return;
  const rows = stmt.all(...issueIds) as unknown as Array<RawIssueProjectionRow & { created_at: number }>;
  for (const r of rows) {
    if (asOfTs !== undefined && Number(r.created_at ?? 0) > asOfTs) continue;
    out.set(`issue:${r.id}`, mapIssueSearchHit(r, rootId, deferSnippet));
  }
}

export function hydrateDeliverableSearchHits(
  db: DatabaseSync,
  filePaths: readonly string[],
  rootId: string,
  deferSnippet: DeferSnippetFn,
  out: Map<string, RoFindHit>,
  opts: { asOfTs?: number; includeInvalidated?: boolean },
): void {
  if (filePaths.length === 0) return;
  const ph = sqlPlaceholders(filePaths.length);
  const includeRemoved = Boolean(opts.includeInvalidated || opts.asOfTs !== undefined);
  const stmt =
    (!includeRemoved
      ? getCachedPreparedStatement(
          db,
          `SELECT ${DELIV_COLS} FROM deliverables WHERE file_path IN (${ph}) AND removed_from_source = 0 ORDER BY rowid ASC`,
        )
      : null) ??
    getCachedPreparedStatement(
      db,
      `SELECT ${DELIV_COLS} FROM deliverables WHERE file_path IN (${ph}) ORDER BY rowid ASC`,
    );
  if (!stmt) return;
  const rows = stmt.all(...filePaths) as unknown as RawDeliverableSearchRow[];
  const seenPaths = new Set<string>();
  for (const d of rows) {
    if (seenPaths.has(d.file_path)) continue;
    if (opts.asOfTs !== undefined && Number(d.at ?? 0) > opts.asOfTs) continue;
    seenPaths.add(d.file_path);
    out.set(`deliverable:${d.file_path}`, mapDeliverableSearchHit(d, rootId, deferSnippet));
  }
}

export function mapIssueSearchHit(
  r: RawIssueProjectionRow,
  rootId: string,
  deferSnippet: DeferSnippetFn,
): RoFindHit {
  return {
    kind: 'issue',
    id: r.id,
    name: r.id,
    num: Number(r.num),
    title: r.title,
    snippet: deferSnippet('issue', r.id, r.body || r.title),
    status: r.status,
    priority: Number(r.priority),
    from: rootId,
    at: Number(r.updated_at),
    updated_at: Number(r.updated_at),
  };
}

export function mapMessageSearchHit(
  m: RawMessageSearchRow,
  rootId: string,
  deferSnippet: DeferSnippetFn,
): RoFindHit {
  const displayText = extractMessageDisplayText(m);
  const cliMeta = m.kind === 'cli_history' ? (safeParseJsonOrEmpty(m.meta) as Record<string, unknown>) : null;
  const cliSource = typeof cliMeta?.source === 'string' && cliMeta.source.trim() ? cliMeta.source.trim() : undefined;
  const cliProjectPath =
    typeof cliMeta?.projectPath === 'string' && cliMeta.projectPath.trim() ? cliMeta.projectPath.trim() : undefined;
  return {
    kind: 'message',
    id: m.id,
    name: m.id,
    title: firstLineTitle(displayText, 80) || m.id,
    snippet: deferSnippet('message', m.id, displayText),
    message_kind: m.kind,
    ...(cliSource ? { source_kind: cliSource } : {}),
    ...(cliProjectPath ? { source_id: cliProjectPath } : {}),
    actor_id: m.actor_id,
    from: m.kind === 'cli_history' ? (cliSource || 'cli_history') : m.actor_id || rootId,
    at: Number(m.created_at),
    updated_at: Number(m.created_at),
  };
}

export function mapDeliverableSearchHit(
  d: RawDeliverableSearchRow,
  rootId: string,
  deferSnippet: DeferSnippetFn,
): RoFindHit {
  const delivId = `${d.source_kind}:${d.source_id}:${d.file_n}`;
  return {
    kind: 'deliverable',
    id: delivId,
    name: d.file_name,
    title: d.title || d.file_name,
    snippet: deferSnippet('deliverable', delivId, d.title || d.file_path),
    file_path: d.file_path,
    file_name: d.file_name,
    file_format: d.file_format,
    file_role: d.file_role,
    source_kind: d.source_kind,
    source_id: d.source_id,
    message_id: d.message_id,
    from: d.from_actor || rootId,
    at: Number(d.at),
    updated_at: Number(d.at),
  };
}

function combineRowFilters<T>(
  a?: (row: T) => boolean,
  b?: (row: T) => boolean,
): ((row: T) => boolean) | undefined {
  if (!a) return b;
  if (!b) return a;
  return (row: T) => a(row) && b(row);
}

function querySearchEntity<T>(
  db: DatabaseSync,
  qCtx: {
    plan: LexicalFtsQueryPlan;
    trimmed: string;
    tokens: readonly string[];
    candidateLimit: number;
    fixed: boolean;
  },
  spec: {
    ftsV2: StatementSync | null;
    like: StatementSync | null;
    table: string;
    selectCols: string;
    likeCols: readonly string[];
    fixedCols?: readonly string[];
    fixedCjkSupplement?: {
      query: (limit: number) => Iterable<T>;
      matches: (row: T) => boolean;
    };
    jsonColumn?: string;
    includeCloseSummaries?: boolean;
    orderCol: string;
    extraWhereSql?: string | null;
    getRowKey: (row: T) => string;
    extraParams?: readonly (string | number)[];
    rowFilter?: (row: T) => boolean;
    prepareBatch?: (rows: readonly T[]) => void;
    dedupePass?: boolean;
    ftsMatchWrap?: (queryStr: string) => string;
  },
): { primary: T[]; broadened: T[]; fallback: T[]; truncated: boolean } {
  const { plan, trimmed, tokens, candidateLimit, fixed } = qCtx;
  const extraParams = spec.extraParams ?? [];
  const fetchLimit = candidateLimit + 1;
  const sqlLimit = spec.rowFilter
    ? fixed
      ? Math.min(Math.max(fetchLimit * 10, 1000), 5000)
      : Math.min(Math.max(fetchLimit * 5, 500), 5000)
    : spec.dedupePass
      ? Math.min(Math.max(fetchLimit * 3, 120), Math.max(fetchLimit, 2000))
      : fetchLimit;
  const runFts = spec.ftsV2
    ? (queryStr: string): T[] => {
        const match = spec.ftsMatchWrap ? spec.ftsMatchWrap(queryStr) : queryStr;
        return spec.ftsV2!.all(match, ...extraParams, sqlLimit) as unknown as T[];
      }
    : null;

  const filterAndDedupe = (rawRows: Iterable<T>, seen: Set<string>, cap: number, matches?: (row: T) => boolean) => {
    const out: T[] = [];
    let scanned = 0;
    for (const row of rawRows) {
      // Fixed deliverable search may overfetch 5000 candidates. Bound
      // excerpt memory and stop fetching once the result budget is full.
      if (spec.prepareBatch && Array.isArray(rawRows) && scanned % 128 === 0) {
        spec.prepareBatch(rawRows.slice(scanned, scanned + 128));
      }
      scanned++;
      if (matches && !matches(row)) continue;
      if (spec.rowFilter && !spec.rowFilter(row)) continue;
      const key = spec.getRowKey(row);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(row);
      if (out.length >= cap) break;
    }
    return { rows: out, scanned };
  };

  const runLike = (streaming = false): Iterable<T> => {
    if (!fixed && tokens.length <= 1 && spec.like && extraParams.length === 0) {
      const pat = escapeLikePattern(normalizeSearchQuery(tokens[0] ?? trimmed, MAX_LIKE_PATTERN_CHARS));
      const args = [...spec.likeCols.map(() => pat), sqlLimit];
      return (streaming && !spec.prepareBatch ? spec.like.iterate(...args) : spec.like.all(...args)) as unknown as Iterable<T>;
    }
    const columns = fixed ? [...spec.likeCols, ...(spec.fixedCols ?? [])] : spec.likeCols;
    const terms = fixed || !tokens.length ? [trimmed] : tokens;
    const { whereSql, params } = buildMultiTokenLikeWhere(columns, terms);
    let predicate = whereSql;
    const needle = normalizeSearchQuery(trimmed, MAX_LIKE_PATTERN_CHARS);
    if (fixed && spec.includeCloseSummaries) {
      predicate += ` OR i.id IN (SELECT issue_id FROM issue_close_events WHERE summary LIKE ? ESCAPE '\\')`;
      params.push(escapeLikePattern(needle));
    }
    if (fixed && spec.jsonColumn) {
      // Serialized payloads escape quotes, backslashes and line breaks.
      const encoded = JSON.stringify(needle).slice(1, -1);
      if (encoded !== needle) {
        predicate += ` OR ${spec.jsonColumn} LIKE ? ESCAPE '\\'`;
        params.push(escapeLikePattern(encoded));
      }
    }
    // Evaluate cheap structural predicates (role/kind/actor filters) before multi-column LIKE scans.
    if (spec.extraWhereSql) predicate = `${spec.extraWhereSql} AND (${predicate})`;
    const sql = `SELECT ${spec.selectCols} FROM ${spec.table} WHERE ${predicate} ORDER BY ${spec.orderCol} DESC LIMIT ?`;
    const stmt = getCachedPreparedStatement(db, sql) ?? db.prepare(sql);
    const args = spec.extraWhereSql ? [...extraParams, ...params, sqlLimit] : [...params, sqlLimit];
    return (streaming && !spec.prepareBatch ? stmt.iterate(...args) : stmt.all(...args)) as unknown as Iterable<T>;
  };

  if (plan.exactQuery && runFts) {
    try {
      // Pass 1 ranks a single MATCH expression. BM25 scores from a broader
      // prefix query are not comparable with scores for the exact terms.
      const exactPass = runFts(plan.exactQuery);
      const seen = new Set<string>();
      const pass1 = filterAndDedupe(exactPass, seen, fetchLimit).rows;
      let rawHitLimit = exactPass.length >= sqlLimit;
      // Porter indexes whole words. Even a successful MATCH can omit infixes
      // (e.g. a short SHA also present as a standalone word). Keep BM25 hits
      // first, then fill the remaining budget with verified literal matches.
      // CJK characters are indexed individually, but only within the indexed prefix.
      const supplement = plan.fixedCjkOnly ? spec.fixedCjkSupplement : undefined;
      if (fixed && pass1.length < fetchLimit && (!plan.fixedCjkOnly || supplement)) {
        const raw = supplement ? supplement.query(sqlLimit) : runLike(true);
        const { rows, scanned } = filterAndDedupe(raw, seen, fetchLimit - pass1.length, supplement?.matches);
        pass1.push(...rows);
        if (scanned >= sqlLimit && pass1.length < fetchLimit) rawHitLimit = true;
      }
      const broadened: T[] = [];
      const fallback: T[] = [];

      const collectInto = (target: T[], queryStr: string) => {
        const remaining = fetchLimit - pass1.length - broadened.length - fallback.length;
        if (remaining <= 0) return;
        const ftsRun = runFts(queryStr);
        if (ftsRun.length >= sqlLimit) rawHitLimit = true;
        target.push(...filterAndDedupe(ftsRun, seen, remaining).rows);
      };

      // Pass 2 (weight 0.65): broadened CJK compound / split-identifier AND when Pass 1 < fetchLimit
      if (plan.broadenedQuery && pass1.length < fetchLimit) {
        collectInto(broadened, plan.broadenedQuery);
      }
      // Pass 2b (weight 0.65): 3-char CJK broadening ONLY when Pass 1 (and Pass 2) returned 0 hits
      if (plan.zeroHitBroadenedQuery && pass1.length === 0 && broadened.length === 0) {
        collectInto(broadened, plan.zeroHitBroadenedQuery);
      }

      // Pass 3 (weight 0.35): multi-term OR fallback when Pass 1 + Pass 2 are sparse
      if (plan.orQuery && pass1.length + broadened.length < fetchLimit) {
        collectInto(fallback, plan.orQuery);
      }

      const truncated = pass1.length + broadened.length + fallback.length > candidateLimit || rawHitLimit;
      const primary = pass1.slice(0, candidateLimit);
      const remAfterPrimary = Math.max(0, candidateLimit - primary.length);
      const cappedBroadened = broadened.slice(0, remAfterPrimary);
      const remAfterBroadened = Math.max(0, remAfterPrimary - cappedBroadened.length);
      return {
        primary,
        broadened: cappedBroadened,
        fallback: fallback.slice(0, remAfterBroadened),
        truncated,
      };
    } catch {
      // Fall through to LIKE on runtime/syntax/corrupt-vtab errors
    }
  }
  if (spec.rowFilter || spec.dedupePass) {
    const rawRows = runLike(true);
    const { rows, scanned } = filterAndDedupe(rawRows, new Set<string>(), fetchLimit);
    return {
      primary: rows.slice(0, candidateLimit),
      broadened: [],
      fallback: [],
      truncated: rows.length > candidateLimit || (scanned >= sqlLimit && rows.length < fetchLimit),
    };
  }
  const rows = runLike(false) as T[];
  return {
    primary: rows.slice(0, candidateLimit),
    broadened: [],
    fallback: [],
    truncated: rows.length > candidateLimit,
  };
}

const LONG_QUERY_SCAN_CAP_CHARS = 4096;
const LONG_QUERY_SEGMENT_MAX_TOKENS = 96;
const LONG_QUERY_TAIL1_WEIGHT = 1.35;
const LONG_QUERY_TAIL2_WEIGHT = 0.75;
const LONG_QUERY_SEGMENT_SPLIT_RE = /[\r\n]+|[。！？!?；;]+/;
const FTS_TOKEN_SCAN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[a-zA-Z0-9]+/gu;
const OR_CONTENT_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const MIN_OR_ONLY_CONTENT_OVERLAP = 2;

interface TailQuerySegment {
  readonly text: string;
  readonly weight: number;
}

/**
 * Estimates the FTS5 token count (each CJK char = 1 token, each ASCII alnum run = 1 token)
 * within a bounded prefix/suffix scan so pathological inputs stay O(1).
 */
function estimateFtsTokenCount(text: string): number {
  if (!text) return 0;
  const sample = text.length > LONG_QUERY_SCAN_CAP_CHARS ? text.slice(0, LONG_QUERY_SCAN_CAP_CHARS) : text;
  let count = 0;
  FTS_TOKEN_SCAN_RE.lastIndex = 0;
  while (FTS_TOKEN_SCAN_RE.exec(sample) !== null) {
    count += 1;
    if (count > MAX_FTS_TOTAL_PHRASE_TOKENS + 1) break;
  }
  return count;
}

function trimToTailTokens(seg: string, maxTokens: number): { tail: string; prefix: string } {
  const bounded = seg.length > LONG_QUERY_SCAN_CAP_CHARS ? seg.slice(-LONG_QUERY_SCAN_CAP_CHARS) : seg;
  const tokenStarts: number[] = [];
  FTS_TOKEN_SCAN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FTS_TOKEN_SCAN_RE.exec(bounded)) !== null) {
    tokenStarts.push(m.index);
  }
  if (tokenStarts.length <= maxTokens) {
    return { tail: bounded.trim(), prefix: '' };
  }
  const splitPos = tokenStarts[tokenStarts.length - maxTokens]!;
  return {
    tail: bounded.slice(splitPos).trim(),
    prefix: bounded.slice(0, splitPos).trim(),
  };
}

/**
 * Tail-first segmented retrieval for >128-token multi-paragraph queries.
 * When a non-fixed query exceeds `MAX_FTS_TOTAL_PHRASE_TOKENS` (128), leading background
 * paragraphs would exhaust the FTS5 token budget and drop the tail question completely.
 * Returns up to 2 tail-first segments weighted `[1.35, 0.75]` (or `null` for normal queries).
 */
function extractTailSegmentsForLongQuery(rawQuery: string): readonly TailQuerySegment[] | null {
  if (!rawQuery || estimateFtsTokenCount(rawQuery) <= MAX_FTS_TOTAL_PHRASE_TOKENS) {
    return null;
  }
  const bounded =
    rawQuery.length > LONG_QUERY_SCAN_CAP_CHARS
      ? rawQuery.slice(-LONG_QUERY_SCAN_CAP_CHARS)
      : rawQuery;
  const parts = bounded
    .split(LONG_QUERY_SEGMENT_SPLIT_RE)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  // Only segment genuine multi-paragraph / multi-sentence long queries (>= 2 segments);
  // single-line pathological separator runs stay on the bounded single-query FTS5 path.
  if (parts.length < 2) return null;

  const last = trimToTailTokens(parts[parts.length - 1]!, LONG_QUERY_SEGMENT_MAX_TOKENS).tail;
  const prev = trimToTailTokens(parts[parts.length - 2]!, LONG_QUERY_SEGMENT_MAX_TOKENS).tail;
  const out: TailQuerySegment[] = [];
  if (last) out.push({ text: last, weight: LONG_QUERY_TAIL1_WEIGHT });
  if (prev && prev !== last) out.push({ text: prev, weight: LONG_QUERY_TAIL2_WEIGHT });
  return out.length > 0 ? out : null;
}

/**
 * Extracts distinct non-stopword content terms (>= 2 chars) for the
 * OR-only `>= 2` content-term overlap floor.
 */
function extractOrContentTerms(query: string): string[] {
  const rawTerms = extractSnippetTerms(query, 24);
  const out: string[] = [];
  const seen = new Set<string>();
  const addTerm = (candidate: string) => {
    const low = candidate.trim().toLowerCase();
    if (!low || seen.has(low) || isSearchStopword(low)) return;
    const isCjk = OR_CONTENT_CJK_RE.test(low);
    const charLen = [...low].length;
    if (isCjk ? charLen < 2 : charLen < 3) return;
    seen.add(low);
    out.push(low);
  };
  for (const term of rawTerms) {
    if (OR_CONTENT_CJK_RE.test(term)) {
      addTerm(term);
    } else {
      for (const part of term.split(/[^a-zA-Z0-9]+/)) {
        if (part) addTerm(part);
      }
    }
  }
  return out;
}

function countOrContentTermOverlap(
  item: RoFindHit,
  snippetSources: ReadonlyMap<string, string>,
  contentTerms: readonly string[],
  repeatedTokenPhrase?: string | null,
): number {
  const rawSnippet = snippetSources.get(`${item.kind}:${item.id}`) ?? item.snippet ?? '';
  const hay = `${item.title ?? ''}\n${rawSnippet}\n${item.id ?? ''}`.toLowerCase();
  if (!hay.trim()) return 0;
  let matched = 0;
  for (const term of contentTerms) {
    if (OR_CONTENT_CJK_RE.test(term)) {
      if (hay.includes(term)) {
        matched += 1;
        if (matched >= MIN_OR_ONLY_CONTENT_OVERLAP) return matched;
      }
    } else if (hay.includes(term)) {
      matched += 1;
      if (matched >= MIN_OR_ONLY_CONTENT_OVERLAP) return matched;
    } else if (term.length >= 5) {
      // Allow basic English Porter stem overlap (e.g. "caching" vs "cache", "optimizing" vs "optimization")
      const stem = term.slice(0, Math.max(4, term.length - 2));
      if (hay.includes(stem)) {
        matched += 1;
        if (matched >= MIN_OR_ONLY_CONTENT_OVERLAP) return matched;
      }
    }
  }
  if (repeatedTokenPhrase) {
    const normHay = hay.slice(0, 2048).replace(/[^a-z0-9]+/g, ' ');
    if (normHay.includes(repeatedTokenPhrase)) {
      return MIN_OR_ONLY_CONTENT_OVERLAP;
    }
  }
  return matched;
}

function detectRepeatedShortTokenPhrase(query: string): string | null {
  const sample = query.length > 2048 ? query.slice(0, 2048) : query;
  const parts = sample.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  let runLen = 0;
  let prev = '';
  for (const p of parts) {
    if (p.length <= 2 && p === prev) {
      runLen += 1;
      if (runLen >= 4) return `${p} ${p} ${p} ${p}`;
    } else {
      prev = p;
      runLen = 1;
    }
  }
  return null;
}

/**
 * When a query has ZERO strong hits (no Pass-1, Pass-2 broadened, entity_id,
 * docs, or dense/semantic hits) — i.e., every candidate came strictly from Pass-3 `:or`
 * fallback — require `>= 2` distinct non-stopword query content terms to overlap the
 * candidate's title/body so negative samples and single-word incidental hits are dropped.
 */
export function filterWeakOrOnlyCandidateLists(
  lists: readonly RrfCandidateList<RoFindHit>[],
  effectiveQuery: string,
  snippetSources: ReadonlyMap<string, string>,
): RrfCandidateList<RoFindHit>[] {
  if (lists.length === 0) return [];
  const hasNonOrHit = lists.some((l) => !l.source.endsWith(':or') && l.items.length > 0);
  if (hasNonOrHit) return [...lists];

  const contentTerms = extractOrContentTerms(effectiveQuery);
  if (contentTerms.length < MIN_OR_ONLY_CONTENT_OVERLAP) return [...lists];
  const repeatedPhrase = detectRepeatedShortTokenPhrase(effectiveQuery);

  const filtered: RrfCandidateList<RoFindHit>[] = [];
  for (const list of lists) {
    const kept = list.items.filter(
      (item) =>
        countOrContentTermOverlap(item, snippetSources, contentTerms, repeatedPhrase) >=
        MIN_OR_ONLY_CONTENT_OVERLAP,
    );
    if (kept.length > 0) {
      filtered.push({ ...list, items: kept });
    }
  }
  return filtered;
}

export function queryDbSearchScopes(
  ctx: ReadOnlyStoreContext,
  stmts: PreparedSearchStatements,
  trimmed: string,
  scopes: ReadonlySet<string>,
  candidateLimit: number,
  opts: SearchQueryOptions,
  preResolvedActorScope?: ActorVisibilityScope | null,
  rawFixedQuery?: string,
  deferFixedDeliverableDiskCheck = false,
): DbScopeSearchOutput {
  const fixedMode = Boolean(opts.fixed);
  const effectiveRawQuery = fixedMode ? (rawFixedQuery ?? trimmed).trim() : trimmed;
  const normalized = normalizeSearchQuery(effectiveRawQuery);
  const tailSegments = !fixedMode ? extractTailSegmentsForLongQuery(effectiveRawQuery) : null;
  const fullEntityIds: readonly DetectedEntityId[] = tailSegments
    ? (() => {
        const seen = new Set<string>();
        const out: DetectedEntityId[] = [];
        const addFrom = (text: string) => {
          for (const ent of extractExplicitEntityIds(text)) {
            const key = `${ent.kind}:${ent.id}`;
            if (!seen.has(key)) {
              seen.add(key);
              out.push(ent);
            }
          }
        };
        if (effectiveRawQuery.length > LONG_QUERY_SCAN_CAP_CHARS * 2) {
          addFrom(effectiveRawQuery.slice(0, LONG_QUERY_SCAN_CAP_CHARS));
          addFrom(effectiveRawQuery.slice(-LONG_QUERY_SCAN_CAP_CHARS));
        } else {
          addFrom(effectiveRawQuery);
        }
        return out;
      })()
    : [];
  const singlePlan = tailSegments ? null : buildLexicalFtsQueryPlan(effectiveRawQuery, { fixed: fixedMode });
  const effectiveEntityIds = tailSegments ? fullEntityIds : singlePlan!.entityIds;
  const effectiveQuery = tailSegments ? tailSegments.map((s) => s.text).join('\n') : normalized;
  const snippetQuery = tailSegments ? tailSegments[0]!.text : trimmed;
  const fixedNeedleLower = fixedMode ? effectiveRawQuery.toLowerCase() : '';
  const fixedNeedleCaseInvariant = fixedMode && fixedNeedleLower === effectiveRawQuery.toUpperCase();
  const matchesFixedText = (text: string | null | undefined, start = 0): boolean => {
    if (!fixedMode) return true;
    if (!text || text.length < fixedNeedleLower.length) return false;
    return fixedNeedleCaseInvariant
      ? text.includes(fixedNeedleLower, start)
      : text.toLowerCase().includes(fixedNeedleLower, start);
  };
  const matchesFixedIssueRow = fixedMode
    ? (r: RawIssueProjectionRow): boolean => {
        if (matchesFixedText(r.id) || matchesFixedText(r.title) || matchesFixedText(r.body)) {
          return true;
        }
        const closeStmt = getCachedPreparedStatement(
          ctx.db,
          `SELECT summary FROM issue_close_events WHERE issue_id = ? AND summary != ''`,
        );
        if (closeStmt) {
          try {
            const closeRows = closeStmt.all(r.id) as Array<{ summary?: string | null }>;
            for (const cr of closeRows) {
              if (matchesFixedText(cr.summary)) return true;
            }
          } catch {
            // ignore on legacy DBs without issue_close_events
          }
        }
        return false;
      }
    : undefined;
  const matchesFixedInboxRow = fixedMode
    ? (ib: RawInboxSearchRow): boolean => {
        const text = extractFeedText(safeParseJsonOrEmpty(ib.payload));
        if (matchesFixedText(text)) return true;
        if (matchesFixedText(ib.ref_id) || matchesFixedText(ib.sender_id) || matchesFixedText(ib.target_actor_id) || matchesFixedText(ib.kind)) {
          return true;
        }
        return !text && matchesFixedText(ib.payload);
      }
    : undefined;
  const matchesFixedMessageRow = fixedMode
    ? (m: RawMessageSearchRow): boolean => {
        if (
          matchesFixedText(m.id) ||
          matchesFixedText(m.summary) ||
          matchesFixedText(extractMessageDisplayText(m)) ||
          matchesFixedText(m.actor_id)
        ) {
          return true;
        }
        if (m.kind !== 'note' && matchesFixedText(m.kind)) return true;
        const meta = safeParseJsonOrEmpty(m.meta) as Record<string, unknown>;
        return typeof meta.topic === 'string' && matchesFixedText(meta.topic);
      }
    : undefined;
  let cachedDelivRoots: string[] | undefined;
  const deferredFixedDeliverablePending =
    fixedMode && deferFixedDeliverableDiskCheck ? new Map<string, string>() : null;
  const matchesDeliverableMetadata = (d: RawDeliverableSearchRow) =>
    matchesFixedText(d.title) || matchesFixedText(d.file_name) || matchesFixedText(d.file_path) ||
    matchesFixedText(d.source_id) || matchesFixedText(d.from_actor);
  let fixedExcerpts = new Map<RawDeliverableSearchRow, string | null>();
  const matchesFixedDeliverableRow = fixedMode
    ? (d: RawDeliverableSearchRow): boolean => {
        if (matchesDeliverableMetadata(d) || matchesFixedText(fixedExcerpts.get(d))) return true;
        if (deferredFixedDeliverablePending) {
          const hitKey = `deliverable:${d.source_kind}:${d.source_id}:${d.file_n}`;
          deferredFixedDeliverablePending.set(hitKey, d.file_path);
          return true;
        }
        if (cachedDelivRoots === undefined) {
          cachedDelivRoots = collectDeliverableWorkspaceRoots(ctx.db, {
            extraRoots: opts.extraRoots,
            env: opts.env,
          });
        }
        const diskBody = readBoundedDeliverableSnippetBody(d.file_path, {
          workspaceRoots: cachedDelivRoots,
        });
        return matchesFixedText(diskBody);
      }
    : undefined;

  const buildQueryCtx = (rawSeg: string, segPlan: LexicalFtsQueryPlan) => {
    const segNormalized = normalizeSearchQuery(rawSeg);
    const dedupedTokens: string[] = [];
    const seenTokens = new Set<string>();
    for (const tok of segNormalized.split(/\s+/)) {
      if (!tok || seenTokens.has(tok)) continue;
      seenTokens.add(tok);
      dedupedTokens.push(tok);
      if (dedupedTokens.length >= MAX_SEARCH_TOKENS) break;
    }
    return {
      plan: segPlan,
      trimmed: segNormalized,
      tokens: dedupedTokens,
      candidateLimit,
      fixed: fixedMode,
    };
  };
  const rootId = ctx.getRootActorId();
  const actorScope =
    preResolvedActorScope !== undefined
      ? preResolvedActorScope
      : opts.actorId !== undefined
        ? resolveActorVisibilityScope(ctx.db, opts.actorId)
        : null;
  if (actorScope?.denied) {
    return {
      lists: [],
      anyScopeTruncated: false,
      snippetSources: new Map(),
      entityIds: effectiveEntityIds,
      actorScope,
      isScoped: true,
      canReadWorkspaceKnowledge: false,
      effectiveQuery,
      snippetQuery,
    };
  }
  const isScoped = Boolean(actorScope && !actorScope.unrestricted);
  // All registered workspace actors have consistent read-only visibility across
  // workspace issues, deliverables, notes (including active systemPin decisions), memories,
  // messages, and inbox history; blank/unknown `actorId` values still fail closed
  // (`actorExists === false`, `visibleActorIds` empty).
  const canReadWorkspaceKnowledge = !isScoped || actorScope!.actorExists;
  const visibleIds =
    isScoped && actorScope!.visibleActorIds !== null ? [...actorScope!.visibleActorIds] : null;
  const ph = visibleIds && visibleIds.length > 0 ? sqlPlaceholders(visibleIds.length) : '';
  const inboxWhere = opts.consoleFeed ? FEED_INBOX_WHERE : INBOX_BASE_WHERE;
  const scopedInboxWhere = visibleIds
    ? `${inboxWhere} AND (target_actor_id IN (${ph}) OR sender_id IN (${ph}))`
    : inboxWhere;
  const canReadNoteRow = (m: { actor_id: string; kind: string; meta: string }): boolean =>
    !isScoped || canActorReadSystemPinNoteMeta(m, actorScope);
  // Resolve the same keys once for lexical, direct-ID and graph hits. Inbox
  // membership comes from the claim ledger, never from text or timestamps.
  const selfTurnKeys = new Set<string>();
  const turn = opts.excludeSelfTurnId?.trim();
  if (turn && opts.actorId) {
    const inputs = getCachedPreparedStatement(ctx.db, `
      SELECT id FROM messages_meta WHERE actor_id = ? AND turn_id = ?
        AND (role IN ('user', 'assistant') OR kind IN ('input', 'say', 'user', 'draft'))
        AND kind NOT IN ('note', 'compact')`);
    for (const row of inputs?.iterate(opts.actorId, turn) ?? []) selfTurnKeys.add(`message:${row.id}`);
    // Imported databases may lack the claim tables.
    const claimed = getCachedPreparedStatement(ctx.db, `
      SELECT tai.inbox_seq FROM turn_attempt_inbox tai
      JOIN turn_attempts ta ON ta.actor_id = tai.actor_id AND ta.attempt_id = tai.attempt_id
      WHERE ta.actor_id = ? AND ta.turn_id = ?`);
    for (const row of claimed?.iterate(opts.actorId, turn) ?? []) selfTurnKeys.add(`inbox:inbox:${row.inbox_seq}`);
  }
  const keepMessage = (row: RawMessageSearchRow) => !selfTurnKeys.has(`message:${row.id}`);
  const keepInbox = (row: RawInboxSearchRow) => !selfTurnKeys.has(`inbox:inbox:${row.seq}`);
  const nowMs = Date.now();
  const lists: RrfCandidateList<RoFindHit>[] = [];
  const snippetSources = new Map<string, string>();
  let anyScopeTruncated = false;

  const deferSnippet = createDeferredSnippet(snippetSources, true);

  const mapIssueRow = (r: RawIssueProjectionRow): RoFindHit =>
    mapIssueSearchHit(r, rootId, deferSnippet);

  const mapInboxRow = (ib: RawInboxSearchRow): RoFindHit =>
    mapInboxSearchHit(ib, rootId, deferSnippet);

  const mapMessageRow = (m: RawMessageSearchRow): RoFindHit =>
    mapMessageSearchHit(m, rootId, deferSnippet);

  const pushScope = <T>(
    source: keyof typeof SCOPE_WEIGHTS,
    res: { primary: T[]; broadened: T[]; fallback: T[]; truncated: boolean },
    mapRow: (row: T) => RoFindHit,
    weightScale = 1.0,
    sourcePrefix = '',
  ) => {
    if (res.truncated) anyScopeTruncated = true;
    const weight = SCOPE_WEIGHTS[source] * weightScale;
    const baseSource = sourcePrefix ? `${sourcePrefix}${source}` : source;
    if (res.primary.length > 0) {
      lists.push({ source: baseSource, weight: weight * EXACT_PASS_WEIGHT_FACTOR, items: res.primary.map(mapRow) });
    }
    if (res.broadened.length > 0) {
      lists.push({
        source: `${baseSource}:broadened`,
        weight: weight * BROADENED_PASS_WEIGHT_FACTOR,
        items: res.broadened.map(mapRow),
      });
    }
    if (res.fallback.length > 0) {
      lists.push({
        source: `${baseSource}:or`,
        weight: weight * OR_PASS_WEIGHT_FACTOR,
        items: res.fallback.map(mapRow),
      });
    }
  };

  // Direct entity lookup, including standalone numeric issue shortcuts:
  // - `issues` and workspace `notes` (`kind = 'note'`) are open to all registered workspace actors.
  // - non-note `messages_meta` rows (e.g. `compact`) and `inbox` remain strictly scoped to `visibleIds`.
  if (effectiveEntityIds.length > 0) {
    const directHits: RoFindHit[] = [];
    for (const ent of effectiveEntityIds) {
      if (ent.kind === 'issue' && scopes.has('issues') && canReadWorkspaceKnowledge) {
        const stmt = getCachedPreparedStatement(
          ctx.db,
          `SELECT ${ISSUE_COLS} FROM issues WHERE id = ? LIMIT 1`,
        );
        const row = stmt?.get(ent.id) as RawIssueProjectionRow | undefined;
        if (row) directHits.push(mapIssueRow(row));
      } else if (ent.kind === 'note' && scopes.has('messages')) {
        if (!isScoped || visibleIds === null) {
          const stmt = getCachedPreparedStatement(
            ctx.db,
            `SELECT ${MSG_COLS} FROM messages_meta WHERE id = ? AND ${MSG_BASE_WHERE} LIMIT 1`,
          );
          const row = stmt?.get(ent.id) as RawMessageSearchRow | undefined;
          if (row && canReadNoteRow(row) && keepMessage(row)) {
            directHits.push(mapMessageRow(row));
          }
        } else if (canReadWorkspaceKnowledge || visibleIds.length > 0) {
          const visClauses: string[] = [];
          const visParams: (string | number)[] = [];
          if (canReadWorkspaceKnowledge) {
            visClauses.push(`kind = 'note'`);
          }
          if (visibleIds.length > 0) {
            visClauses.push(`actor_id IN (${ph})`);
            visParams.push(...visibleIds);
          }
          const stmt = getCachedPreparedStatement(
            ctx.db,
            `SELECT ${MSG_COLS} FROM messages_meta WHERE id = ? AND ${MSG_BASE_WHERE} AND (${visClauses.join(' OR ')}) LIMIT 1`,
          );
          const row = stmt?.get(ent.id, ...visParams) as RawMessageSearchRow | undefined;
          if (row && canReadNoteRow(row) && keepMessage(row)) {
            directHits.push(mapMessageRow(row));
          }
        }
      } else if (ent.kind === 'note' && scopes.has('memories') && canReadWorkspaceKnowledge) {
        const stmt = getCachedPreparedStatement(
          ctx.db,
          `SELECT ${MSG_COLS} FROM messages_meta WHERE id = ? AND ${MSG_BASE_WHERE} AND kind = 'note' LIMIT 1`,
        );
        const row = stmt?.get(ent.id) as RawMessageSearchRow | undefined;
        if (
          row &&
          isSystemPinMemoryNoteRow(row, opts, nowMs) &&
          canReadNoteRow(row) && keepMessage(row)
        ) {
          directHits.push(mapMessageRow(row));
        }
      } else if (ent.kind === 'inbox' && scopes.has('inbox') && (visibleIds === null || visibleIds.length > 0)) {
        const sql = `SELECT ${INBOX_COLS} FROM inbox WHERE seq = ? AND ${scopedInboxWhere} LIMIT 1`;
        const stmt = getCachedPreparedStatement(ctx.db, sql);
        const row = (
          visibleIds ? stmt?.get(ent.num, ...visibleIds, ...visibleIds) : stmt?.get(ent.num)
        ) as RawInboxSearchRow | undefined;
        if (row && keepInbox(row)) directHits.push(mapInboxRow(row));
      }
    }
    if (directHits.length > 0) {
      lists.push({ source: 'entity_id', weight: ENTITY_ID_DIRECT_WEIGHT, items: directHits });
    }
  }

  const executeScopesForPass = (
    qCtx: ReturnType<typeof buildQueryCtx>,
    weightScale: number,
    sourcePrefix: string,
  ) => {
    const makeMessageFixedCjkSupplement = (
      whereSql: string,
      extraParams: readonly (string | number)[] = [],
    ) => ({
      query: (limit: number) =>
        prepareInboxQuery(
          ctx.db,
          `SELECT ${MSG_COLS} FROM messages_meta INDEXED BY idx_messages_fts_tail
           WHERE ${MESSAGES_META_FTS_TAIL_WHERE}
             AND (instr(summary, ?) > 0 OR instr(meta, ?) > 0)
             AND ${whereSql}
           ORDER BY created_at DESC LIMIT ?`,
        ).iterate(
          qCtx.trimmed,
          qCtx.trimmed,
          ...extraParams,
          limit,
        ) as unknown as Iterable<RawMessageSearchRow>,
      matches: (m: RawMessageSearchRow) => {
        const { summaryText, contentText } = messageMetaFtsSourceTexts(m.summary, m.meta);
        const needleLen = effectiveRawQuery.length;
        // Include phrases that straddle the FTS prefix cut as well as those entirely past it.
        return (
          (summaryText.length > MESSAGES_META_FTS_SUMMARY_MAX_CHARS &&
            matchesFixedText(
              summaryText,
              Math.max(0, MESSAGES_META_FTS_SUMMARY_MAX_CHARS + 1 - needleLen),
            )) ||
          (contentText.length > MESSAGES_META_FTS_CONTENT_MAX_CHARS &&
            matchesFixedText(
              contentText,
              Math.max(0, MESSAGES_META_FTS_CONTENT_MAX_CHARS + 1 - needleLen),
            ))
        );
      },
    });
    let searchTitlePrefix: (() => void) | undefined;
    if (scopes.has('issues') && canReadWorkspaceKnowledge) {
      // Match loadBitemporalStatesForHits before FTS or LIKE applies LIMIT.
      // Older databases and issues without a temporal row use creation time.
      let issueFts = stmts.stmtSearchIssuesFtsV2;
      let validAtWhere: string | undefined;
      if (opts.asOfTs !== undefined) {
        const temporal = getCachedPreparedStatement(ctx.db, 'SELECT valid_at FROM search_temporal LIMIT 0');
        validAtWhere = temporal
          ? `COALESCE((SELECT valid_at FROM search_temporal WHERE entity_kind = 'issue' AND entity_id = i.id), i.created_at) <= ?`
          : 'i.created_at <= ?';
        if (issueFts) {
          issueFts = getCachedPreparedStatement(
            ctx.db,
            buildBoundedFtsSql({
              ftsTable: 'issues_fts_v2',
              bm25Weights: '10.0, 5.0, 1.0',
              projectedCols: ISSUE_ALIASED,
              candidateJoinSql: 'JOIN issues i_candidate ON i_candidate.rowid = issues_fts_v2.rowid',
              candidateWhereSql: validAtWhere!.replaceAll('i.', 'i_candidate.'),
              resultJoinSql: 'JOIN issues i ON i.rowid = f.__search_rowid',
            }),
          );
        }
      }
      const queryIssues = (query: typeof qCtx) => querySearchEntity<RawIssueProjectionRow>(ctx.db, query, {
        ftsV2: issueFts,
        extraWhereSql: validAtWhere,
        extraParams: opts.asOfTs === undefined ? [] : [opts.asOfTs],
        like: stmts.stmtSearchIssuesLike,
        table: 'issues i',
        selectCols: ISSUE_COLS,
        likeCols: ['id', 'title', 'body'],
        includeCloseSummaries: fixedMode && Boolean(
          getCachedPreparedStatement(ctx.db, 'SELECT issue_id, summary FROM issue_close_events LIMIT 0'),
        ),
        orderCol: 'updated_at',
        getRowKey: (r) => r.id,
        ...(matchesFixedIssueRow ? { rowFilter: matchesFixedIssueRow } : {}),
      });
      pushScope('issues', queryIssues(qCtx), mapIssueRow, weightScale, sourcePrefix);

      // Only an unquoted word may implicitly expand to a title prefix. Defer
      // this until every DB scope has had a chance to find the actual word.
      const { plan, trimmed } = qCtx;
      if (
        lists.length === 0 && issueFts && !fixedMode && !opts.word && !tailSegments &&
        !plan.entityIds.length && /^[\p{L}\p{N}]+$/u.test(trimmed) &&
        plan.exactQuery === `"${trimmed.toLowerCase()}"`
      ) {
        searchTitlePrefix = () => {
          const prefixPlan = {
            ...plan,
            exactQuery: `title : ${plan.exactQuery}*`,
            broadenedQuery: null,
            zeroHitBroadenedQuery: null,
            orQuery: null,
          };
          const res = queryIssues({ ...qCtx, plan: prefixPlan });
          pushScope('issues', { ...res, primary: [], broadened: res.primary }, mapIssueRow);
        };
      }
    }

    if (scopes.has('inbox') && (visibleIds === null || visibleIds.length > 0)) {
      // Apply visibility before the candidate cap. A derived table keeps the feed
      // predicate unambiguous against the identically named contentless FTS columns.
      let inboxFtsV2 = stmts.stmtSearchInboxFtsV2;
      if (inboxFtsV2 && (visibleIds || opts.consoleFeed)) {
        const source = opts.consoleFeed ? `(SELECT ${INBOX_COLS} FROM inbox WHERE ${FEED_INBOX_WHERE})` : 'inbox';
        const inboxBaseCandidateWhere = opts.consoleFeed
          ? null
          : inboxBaseWhereSql('ib_candidate');
        inboxFtsV2 = getCachedPreparedStatement(
          ctx.db,
          buildBoundedFtsSql({
            ftsTable: 'inbox_fts_v2',
            bm25Weights: '1.0, 1.0, 6.0, 1.0, 2.0',
            projectedCols: INBOX_ALIASED,
            candidateJoinSql: `JOIN ${source} ib_candidate ON ib_candidate.seq = inbox_fts_v2.rowid`,
            candidateWhereSql: [
              inboxBaseCandidateWhere,
              visibleIds
                ? `(ib_candidate.target_actor_id IN (${ph}) OR ib_candidate.sender_id IN (${ph}))`
                : null,
            ]
              .filter(Boolean)
              .join(' AND ') || null,
            resultJoinSql: 'JOIN inbox ib ON ib.seq = f.__search_rowid',
          }),
        );
      }
      const inboxParams = visibleIds ? [...visibleIds, ...visibleIds] : [];
      const res = querySearchEntity<RawInboxSearchRow>(ctx.db, qCtx, {
        ftsV2: inboxFtsV2,
        like: visibleIds || opts.consoleFeed ? null : stmts.stmtSearchInboxLike,
        table: 'inbox',
        selectCols: INBOX_COLS,
        likeCols: ['payload', 'ref_id', 'sender_id'],
        fixedCols: ['target_actor_id', 'kind'],
        fixedCjkSupplement: {
          query: (limit) => prepareInboxQuery(ctx.db,
            `SELECT ${INBOX_COLS} FROM inbox INDEXED BY idx_inbox_fts_tail
             WHERE ${INBOX_FTS_TAIL_WHERE} AND instr(payload, ?) > 0 AND ${scopedInboxWhere}
             ORDER BY created_at DESC, seq DESC LIMIT ?`,
          ).iterate(qCtx.trimmed, ...inboxParams, limit) as unknown as Iterable<RawInboxSearchRow>,
          matches: (ib) => {
            const text = inboxFtsSourceText(ib.kind, ib.payload);
            // Include phrases that straddle the cut as well as those entirely past it.
            return text.length > INBOX_FTS_MAX_CHARS &&
              matchesFixedText(text, Math.max(0, INBOX_FTS_MAX_CHARS + 1 - effectiveRawQuery.length));
          },
        },
        jsonColumn: 'payload',
        orderCol: 'created_at',
        extraWhereSql: scopedInboxWhere,
        getRowKey: (ib) => String(ib.seq),
        extraParams: inboxParams,
        rowFilter: combineRowFilters(matchesFixedInboxRow, selfTurnKeys.size ? keepInbox : undefined),
      });
      pushScope('inbox', res, mapInboxRow, weightScale, sourcePrefix);
    }

    if (scopes.has('memories') && canReadWorkspaceKnowledge) {
      // Query `messages_meta` systemPin memory notes (active by default; unpinned/historical
      // notes included according to `unpinnedAt`, `--include-invalidated`, and `--as-of` semantics).
      const includeHistoricalPins = Boolean(opts.includeInvalidated || opts.asOfTs !== undefined);
      const buildPinFilter = (col: string) =>
        includeHistoricalPins
          ? `json_valid(${col}) = 1 AND (json_extract(${col}, '$.systemPin') = 1 OR (json_extract(${col}, '$.systemPin') = 0 AND json_extract(${col}, '$.unpinnedAt') IS NOT NULL))`
          : `json_valid(${col}) = 1 AND json_extract(${col}, '$.systemPin') = 1 AND json_extract(${col}, '$.unpinnedAt') IS NULL`;
      const pinSqlFilter = buildPinFilter('meta');
      const pinAliasedFilter = buildPinFilter('m.meta');
      const pinFtsV2 = stmts.stmtSearchNotesFtsV2
        ? getCachedPreparedStatement(
            ctx.db,
            buildBoundedFtsSql({
              ftsTable: 'messages_meta_fts_v2',
              bm25Weights: '15.0, 0.0, 1.0, 2.0',
              projectedCols: MSG_ALIASED,
              candidateJoinSql: 'JOIN messages_meta m_candidate ON m_candidate.rowid = messages_meta_fts_v2.rowid',
              candidateWhereSql: `m_candidate.role != 'tool' AND m_candidate.kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files') AND m_candidate.kind = 'note' AND ${pinAliasedFilter.replaceAll('m.', 'm_candidate.')}`,
              resultJoinSql: 'JOIN messages_meta m ON m.rowid = f.__search_rowid',
            }),
          )
        : null;
      const pinLike = getCachedPreparedStatement(
        ctx.db,
        `SELECT ${MSG_COLS} FROM messages_meta WHERE ${MSG_BASE_WHERE} AND kind = 'note' AND ${pinSqlFilter} AND (id LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR actor_id LIKE ? ESCAPE '\\' OR meta LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ?`,
      );
      if (pinFtsV2 || pinLike) {
        const pinRowFilter = combineRowFilters(
          (m: RawMessageSearchRow) =>
            isSystemPinMemoryNoteRow(m, opts, nowMs) &&
            canReadNoteRow(m),
          matchesFixedMessageRow,
        );
        const pinExtraWhere = `${MSG_BASE_WHERE} AND kind = 'note' AND ${pinSqlFilter}`;
        const pinNotesRes = querySearchEntity<RawMessageSearchRow>(ctx.db, qCtx, {
          ftsV2: pinFtsV2,
          ftsMatchWrap: wrapSystemPinNoteFtsMatchQuery,
          like: pinLike,
          table: 'messages_meta',
          selectCols: MSG_COLS,
          likeCols: ['id', 'summary', 'actor_id', 'meta'],
          fixedCjkSupplement: makeMessageFixedCjkSupplement(pinExtraWhere),
          jsonColumn: 'meta',
          orderCol: 'created_at',
          extraWhereSql: pinExtraWhere,
          getRowKey: (m) => m.id,
          rowFilter: pinRowFilter,
        });
        pushScope('memories', pinNotesRes, mapMessageRow, weightScale, sourcePrefix);
      }
    }

    if (scopes.has('deliverables') && stmts.stmtSearchDeliverablesLike && canReadWorkspaceKnowledge) {
      // Workspace deliverables are open knowledge for all registered actors, so `deliverables_fts_v3`
      // queries the canonical `file_path` body directly with path deduplication (`dedupePass: true`).
      // Default live search excludes soft-retired rows (`removed_from_source = 1`) to prevent 404s
      // on removed/archived drafts while preserving explicit `includeInvalidated` / `--as-of` lookup.
      const includeRemoved = Boolean(opts.includeInvalidated || opts.asOfTs !== undefined);
      const res = querySearchEntity<RawDeliverableSearchRow>(ctx.db, qCtx, {
        ftsV2: includeRemoved
          ? (stmts.stmtSearchDeliverablesFtsV3All ?? stmts.stmtSearchDeliverablesFtsV3)
          : stmts.stmtSearchDeliverablesFtsV3,
        like: includeRemoved
          ? (stmts.stmtSearchDeliverablesLikeAll ?? stmts.stmtSearchDeliverablesLike)
          : stmts.stmtSearchDeliverablesLike,
        table: 'deliverables',
        selectCols: DELIV_COLS,
        likeCols: ['title', 'file_name', 'file_path', 'source_id', 'from_actor'],
        fixedCols: fixedMode && getCachedPreparedStatement(ctx.db, 'SELECT content_excerpt FROM deliverables LIMIT 0')
          ? ['content_excerpt'] : [],
        orderCol: 'at',
        extraWhereSql:
          !includeRemoved && stmts.deliverablesHasRemovedColumn ? 'removed_from_source = 0' : null,
        getRowKey: (d) => d.file_path || `${d.source_kind}:${d.source_id}:${d.file_n}`,
        dedupePass: true,
        ...(matchesFixedDeliverableRow ? {
          prepareBatch: (rows: readonly RawDeliverableSearchRow[]) => {
            fixedExcerpts = loadDeliverableExcerpts(ctx.db, rows.filter(d => !matchesDeliverableMetadata(d)));
          },
          rowFilter: matchesFixedDeliverableRow,
        } : {}),
      });
      pushScope('deliverables', res, (d) => mapDeliverableSearchHit(d, rootId, deferSnippet), weightScale, sourcePrefix);
    }

    if (scopes.has('messages')) {
      // 1. Dedicated notes & compact handoffs bucket (`kind IN ('note', 'compact')`) — open workspace
      //    knowledge for all registered actors, with id-weighted BM25 and FTS5 `kind` pushdown +
      //    a separate result budget from ordinary messages.
      if (canReadWorkspaceKnowledge) {
        const noteRowFilter = combineRowFilters(
          isScoped
            ? (m: RawMessageSearchRow) =>
                m.kind === 'compact'
                  ? visibleIds === null || visibleIds.includes(m.actor_id)
                  : canReadNoteRow(m)
            : undefined,
          matchesFixedMessageRow,
        );
        const notesExtraWhere = `${MSG_BASE_WHERE} AND kind IN ('note', 'compact')`;
        const notesRes = querySearchEntity<RawMessageSearchRow>(ctx.db, qCtx, {
          ftsV2: stmts.stmtSearchNotesFtsV2,
          ftsMatchWrap: wrapNotesFtsMatchQuery,
          like: stmts.stmtSearchNotesLike,
          table: 'messages_meta',
          selectCols: MSG_COLS,
          likeCols: ['id', 'summary', 'actor_id', 'meta'],
          fixedCols: ["CASE WHEN kind != 'note' THEN kind END"],
          fixedCjkSupplement: makeMessageFixedCjkSupplement(notesExtraWhere),
          jsonColumn: 'meta',
          orderCol: 'created_at',
          extraWhereSql: notesExtraWhere,
          getRowKey: (m) => m.id,
          ...(noteRowFilter ? { rowFilter: noteRowFilter } : {}),
        });
        pushScope('notes', notesRes, mapMessageRow, weightScale, sourcePrefix);
      }

      // 2. Non-note/non-compact chatter messages excluding `id LIKE 'inbox:%'` mirror rows
      //    (eliminating inbox duplicates), strictly scoped to the caller's visible actor subtree.
      if (visibleIds === null || visibleIds.length > 0) {
        const msgFtsV2 = visibleIds
          ? stmts.stmtSearchMessagesFtsV2
            ? getCachedPreparedStatement(
                ctx.db,
                buildBoundedFtsSql({
                  ftsTable: 'messages_meta_fts_v2',
                  bm25Weights: '15.0, 0.0, 1.0, 2.0',
                  projectedCols: MSG_ALIASED,
                  candidateJoinSql: 'JOIN messages_meta m_candidate ON m_candidate.rowid = messages_meta_fts_v2.rowid',
                  candidateWhereSql: `m_candidate.role != 'tool' AND m_candidate.kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files') AND m_candidate.kind NOT IN ('note', 'compact') AND m_candidate.id NOT LIKE 'inbox:%' AND m_candidate.actor_id IN (${ph})`,
                  resultJoinSql: 'JOIN messages_meta m ON m.rowid = f.__search_rowid',
                }),
              )
            : null
          : stmts.stmtSearchMessagesFtsV2;
        const msgExtraWhere = visibleIds
          ? `${MSG_BASE_WHERE} AND kind NOT IN ('note', 'compact') AND id NOT LIKE 'inbox:%' AND actor_id IN (${ph})`
          : `${MSG_BASE_WHERE} AND kind NOT IN ('note', 'compact') AND id NOT LIKE 'inbox:%'`;
        const msgRes = querySearchEntity<RawMessageSearchRow>(ctx.db, qCtx, {
          ftsV2: msgFtsV2,
          ftsMatchWrap: wrapMessagesFtsMatchQuery,
          like: visibleIds ? null : stmts.stmtSearchMessagesLike,
          table: 'messages_meta',
          selectCols: MSG_COLS,
          likeCols: ['summary', 'kind', 'actor_id', 'meta'],
          fixedCols: ['id'],
          fixedCjkSupplement: makeMessageFixedCjkSupplement(msgExtraWhere, visibleIds ?? []),
          jsonColumn: 'meta',
          orderCol: 'created_at',
          extraWhereSql: msgExtraWhere,
          getRowKey: (m) => m.id,
          extraParams: visibleIds ?? [],
          rowFilter: combineRowFilters(matchesFixedMessageRow, selfTurnKeys.size ? keepMessage : undefined),
        });
        pushScope('messages', msgRes, mapMessageRow, weightScale, sourcePrefix);
      }
    }
    if (lists.length === 0) searchTitlePrefix?.();
  };

  if (tailSegments) {
    for (let i = 0; i < tailSegments.length; i += 1) {
      const seg = tailSegments[i]!;
      const segPlan = buildLexicalFtsQueryPlan(seg.text, { fixed: false });
      executeScopesForPass(buildQueryCtx(seg.text, segPlan), seg.weight, `seg${i}:`);
    }
  } else {
    executeScopesForPass(buildQueryCtx(effectiveRawQuery, singlePlan!), 1.0, '');
  }

  return {
    lists,
    selfTurnKeys,
    anyScopeTruncated,
    snippetSources,
    entityIds: effectiveEntityIds,
    actorScope,
    isScoped,
    canReadWorkspaceKnowledge,
    effectiveQuery,
    snippetQuery,
    ...(deferredFixedDeliverablePending && deferredFixedDeliverablePending.size > 0
      ? {
          deferredFixedDeliverables: {
            fixedNeedleLower,
            fixedNeedleCaseInvariant,
            pendingByKey: deferredFixedDeliverablePending,
          },
        }
      : {}),
  };
}
