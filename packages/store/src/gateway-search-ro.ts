import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  OWNER_MSG_HIGH_DENSE_SIM,
  extractQueryCodeAnchors,
  fuseRankedLists,
  isTrustedOwnerSenderId,
  makeSnippet,
  normalizeSearchQuery,
  parseSearchScopes,
  redactSecrets,
  type DetectedEntityId,
  type RrfCandidateList,
} from '../../platform/src/index.ts';
import {
  isDenseSearchEnabled,
  searchContextEmbeddingsReadOnly,
  type DenseSearchOptions,
} from './context-embeddings.ts';
import { getCachedPreparedStatement, readDbVersionSnapshot, tryPrepareStatement, withPinnedDbSchema } from './db.ts';
import {
  DEFAULT_SNIPPET_IO_CONCURRENCY,
  buildDeliverableSnippet,
  buildDeliverableSnippetAsync,
  cleanDeliverableRefs,
  collectDeliverableWorkspaceRoots,
  excerptMatchesQuery,
  readBoundedDeliverableSnippetBody,
  readBoundedDeliverableSnippetBodyAsync,
  runWithBoundedConcurrency,
} from './deliverable-snippet.ts';
import {
  RecordReadOnlyReader,
  type RoNoteView,
  type RoRecordReadView,
} from './gateway-record-ro.ts';
import {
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
  attachConsoleIssueTitles,
  buildBoundedFtsSql,
  filterWeakOrOnlyCandidateLists,
  inboxBaseWhereSql,
  loadDeliverableExcerpts,
  projectConsoleSearchLists,
  queryDbSearchScopes,
  type PreparedSearchStatements,
  type RoFindHit,
  type RoSearchResult,
  type SearchQueryOptions,
  type SearchReadOnlyOptions,
  type SearchSemanticCandidateHook,
} from './gateway-search-scopes.ts';
import { resolveActorVisibilityScope } from './queries.ts';
import {
  collectAuthorizedSearchRoots,
  resolveSearchRoots,
  searchWorkspaceFilesWithRg,
  type RgFileHit,
} from './rg-search.ts';
import {
  PARENT_PROTECTION_BOOST,
  SUPERSEDED_NOTE_WEIGHT,
  expandDeterministicSearchGraph,
  filterCandidateListsForAsOf,
  loadBitemporalStatesForHits,
  type ResolvedTemporalState,
} from './search-graph.ts';
import {
  applyMmrDiversityRanking,
} from './search-ranking.ts';
import type { ReadOnlyStoreContext } from './watermarks.ts';

export interface SearchExecutionDiagnostics {
  readonly usedDense: boolean;
  readonly fallbackReason: string | null;
  readonly filteredInvalidatedCount: number;
  readonly childToParentMap: ReadonlyMap<string, string>;
  readonly parentProtectionKeys: ReadonlySet<string>;
}

export type {
  DenseSearchOptions,
  RoFindHit,
  RoNoteView,
  RoRecordReadView,
  RoSearchResult,
  SearchQueryOptions,
  SearchReadOnlyOptions,
  SearchSemanticCandidateHook,
};

const RRF_K = 60;
export const MAX_SEARCH_OFFSET = 20_000;
const RECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const ACTIVE_ISSUE_DOING_BOOST = 1.24;
const ACTIVE_ISSUE_TODO_BOOST = 1.15;
const DONE_ISSUE_WEIGHT = 0.88;
const CANCELLED_ISSUE_WEIGHT = 0.5;
const COMPACT_HANDOFF_WEIGHT = 0.9;
const NON_NOTE_CHATTER_WEIGHT = 0.45;
const USER_SENDER_BOOST = 1.25;
const EXPLICIT_ENTITY_ID_BOOST = 2.0;
const SEARCH_CACHE_MAX_ENTRIES = 64;
const CONSOLE_SEARCH_CACHE_TTL_MS = 250;

// Normalize only standalone references. Fixed-string searches must retain
// their literal punctuation and ordinary numeric queries keep their tokens.
function normalizeExplicitIssueLookup(query: string): string {
  const trimmed = query.trim();
  const ref = /^＃i?(\d+)$/i.exec(trimmed) ?? /^\[\[\s*i(\d+)\s*(?:\|[^\]]*)?\]\]$/i.exec(trimmed);
  return ref ? `I${ref[1]}` : query;
}

interface SearchExecution {
  readonly result: RoSearchResult;
  readonly diagnostics: SearchExecutionDiagnostics;
}

interface SearchCacheEntry extends SearchExecution {
  readonly createdAt: number;
  readonly watermarkKey: string;
}

interface InFlightSearchEntry {
  promise: Promise<SearchExecution>;
  readonly controller: AbortController;
  activeCallers: number;
}

function makeEmptySearchExecution(): SearchExecution {
  return {
    result: { hits: [], next: null, truncated: false },
    diagnostics: {
      usedDense: false,
      fallbackReason: null,
      filteredInvalidatedCount: 0,
      childToParentMap: new Map(),
      parentProtectionKeys: new Set(),
    },
  };
}

function prepareSearchStatements(db: DatabaseSync): PreparedSearchStatements {
  const buildIssueFts = () =>
    tryPrepareStatement(
      db,
      buildBoundedFtsSql({
        ftsTable: 'issues_fts_v2',
        bm25Weights: '10.0, 5.0, 1.0',
        projectedCols: ISSUE_ALIASED,
        resultJoinSql: 'JOIN issues i ON i.rowid = f.__search_rowid',
      }),
    );
  const buildInboxFts = () =>
    tryPrepareStatement(
      db,
      buildBoundedFtsSql({
        ftsTable: 'inbox_fts_v2',
        bm25Weights: '1.0, 1.0, 6.0, 1.0, 2.0',
        projectedCols: INBOX_ALIASED,
        candidateJoinSql: 'JOIN inbox ib_candidate ON ib_candidate.seq = inbox_fts_v2.rowid',
        candidateWhereSql: inboxBaseWhereSql('ib_candidate'),
        resultJoinSql: 'JOIN inbox ib ON ib.seq = f.__search_rowid',
      }),
    );
  const buildDeliverablesFts = (includeRemoved: boolean) =>
    tryPrepareStatement(
      db,
      buildBoundedFtsSql({
        ftsTable: 'deliverables_fts_v3',
        bm25Weights: '10.0, 5.0, 2.0, 1.0',
        projectedCols: DELIV_ALIASED,
        candidateJoinSql: 'JOIN deliverables d_candidate ON d_candidate.rowid = deliverables_fts_v3.rowid',
        candidateWhereSql: includeRemoved ? null : 'd_candidate.removed_from_source = 0',
        resultJoinSql: 'JOIN deliverables d ON d.rowid = f.__search_rowid',
      }),
    );
  const stmtSearchDeliverablesFtsV3Active = buildDeliverablesFts(false);
  const stmtSearchDeliverablesFtsV3All = buildDeliverablesFts(true);
  const stmtSearchDeliverablesLikeActive = tryPrepareStatement(
    db,
    `SELECT ${DELIV_COLS} FROM deliverables WHERE (title LIKE ? ESCAPE '\\' OR file_name LIKE ? ESCAPE '\\' OR file_path LIKE ? ESCAPE '\\' OR source_id LIKE ? ESCAPE '\\' OR from_actor LIKE ? ESCAPE '\\') AND removed_from_source = 0 ORDER BY at DESC LIMIT ?`,
  );
  const stmtSearchDeliverablesLikeAll = tryPrepareStatement(
    db,
    `SELECT ${DELIV_COLS} FROM deliverables WHERE title LIKE ? ESCAPE '\\' OR file_name LIKE ? ESCAPE '\\' OR file_path LIKE ? ESCAPE '\\' OR source_id LIKE ? ESCAPE '\\' OR from_actor LIKE ? ESCAPE '\\' ORDER BY at DESC LIMIT ?`,
  );
  return {
    stmtSearchIssuesFtsV2: buildIssueFts(),
    stmtSearchIssuesLike: db.prepare(
      `SELECT ${ISSUE_COLS} FROM issues WHERE id LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?`,
    ),
    stmtSearchInboxFtsV2: buildInboxFts(),
    stmtSearchInboxLike: db.prepare(
      `SELECT ${INBOX_COLS} FROM inbox WHERE ${INBOX_BASE_WHERE} AND (payload LIKE ? ESCAPE '\\' OR ref_id LIKE ? ESCAPE '\\' OR sender_id LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ?`,
    ),
    stmtSearchDeliverablesFtsV3: stmtSearchDeliverablesFtsV3Active ?? stmtSearchDeliverablesFtsV3All,
    stmtSearchDeliverablesFtsV3All,
    stmtSearchDeliverablesLike: stmtSearchDeliverablesLikeActive ?? stmtSearchDeliverablesLikeAll,
    stmtSearchDeliverablesLikeAll,
    deliverablesHasRemovedColumn: stmtSearchDeliverablesLikeActive !== null,
    stmtSearchNotesFtsV2: tryPrepareStatement(db, SEARCH_NOTES_FTS_V2_SQL),
    stmtSearchNotesLike: db.prepare(
      `SELECT ${MSG_COLS} FROM messages_meta WHERE ${MSG_BASE_WHERE} AND kind IN ('note', 'compact') AND (id LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR actor_id LIKE ? ESCAPE '\\' OR meta LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ?`,
    ),
    stmtSearchMessagesFtsV2: tryPrepareStatement(db, SEARCH_MESSAGES_FTS_V2_SQL),
    stmtSearchMessagesLike: db.prepare(
      `SELECT ${MSG_COLS} FROM messages_meta WHERE ${MSG_BASE_WHERE} AND kind NOT IN ('note', 'compact') AND id NOT LIKE 'inbox:%' AND (summary LIKE ? ESCAPE '\\' OR kind LIKE ? ESCAPE '\\' OR actor_id LIKE ? ESCAPE '\\' OR meta LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ?`,
    ),
  };
}

function htmlReport(hit: RoFindHit): boolean {
  return (hit.kind === 'docs' || hit.kind === 'deliverable') && /\.html?$/i.test(hit.file_path ?? '');
}

// CLI indexing intentionally includes literals from data scripts. Console
// results must be locatable in the reader, including for old flattened FTS
// excerpts and raw rg matches. Never fall back to either for an HTML snippet.
function consoleHtmlSnippet(body: string | null, query: string): string | null {
  const safeBody = body ? redactSecrets(body) : body;
  return safeBody && excerptMatchesQuery(safeBody, query) ? makeSnippet(safeBody, query) : null;
}

function makeRedactedSnippet(text: string, query: string): string {
  if (!text) return '';
  if (text.length <= 2048 || text.includes('-----BEGIN')) {
    return makeSnippet(redactSecrets(text), query);
  }
  const padded = makeSnippet(text, query, 512);
  const hadPrefix = padded.startsWith('…');
  const hadSuffix = padded.endsWith('…');
  const inner = padded.slice(hadPrefix ? 1 : 0, hadSuffix ? -1 : undefined);
  const clipped = makeSnippet(redactSecrets(inner), query);
  const prefix = hadPrefix && !clipped.startsWith('…') ? '…' : '';
  const suffix = hadSuffix && !clipped.endsWith('…') ? '…' : '';
  return `${prefix}${clipped}${suffix}`;
}

function mapRgHitsToFindHits(rgHits: readonly RgFileHit[], rootId: string): RoFindHit[] {
  return rgHits.map((h) => ({
    kind: 'docs',
    id: `${h.filePath}:${h.lineNumber}`,
    name: h.fileName,
    title: redactSecrets(h.title || path.basename(h.filePath)),
    snippet: redactSecrets(h.snippet),
    file_path: h.filePath,
    file_name: h.fileName,
    file_format: h.fileFormat,
    line_number: h.lineNumber,
    from: rootId,
    at: h.mtimeMs,
    updated_at: h.mtimeMs,
  }));
}

export function parseCursorOffset(cursor?: string | null): number {
  if (!cursor) return 0;
  const m = /^f(\d+)t\d*$/.exec(cursor.trim());
  if (!m) return 0;
  const n = Number.parseInt(m[1]!, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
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

/**
 * Fuses proxy-mode DB hits (already RRF+multiplier scored by `SearchReadOnlyQueries.search`)
 * with local workspace `rg` doc hits using the same RRF (`k = 60`, `SCOPE_WEIGHTS.docs`) and
 * recency decay formula as `fuseScopeLists`, emitting a unified offset cursor (`f<offset>t<ts>`).
 */
function makeOffsetCappedSearchResult(
  offset: number,
  existingWarnings?: readonly string[],
): RoSearchResult {
  const warning = `Search pagination offset ${offset} reached the maximum supported limit (${MAX_SEARCH_OFFSET}); narrow your query or scope to inspect further matches.`;
  const warnings = existingWarnings && existingWarnings.length > 0 ? [...existingWarnings, warning] : [warning];
  return {
    hits: [],
    next: null,
    truncated: true,
    warnings,
  };
}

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

function resolveDeliverableBodySnippet(
  item: RoFindHit,
  trimmedQuery: string,
  excerpt: string | null | undefined,
  deliverableRoots?: readonly string[],
): string | null {
  if (excerpt === undefined || !item.file_path) return null;
  try {
    const snippet = buildDeliverableSnippet(
      excerpt,
      item.file_path,
      trimmedQuery,
      '',
      deliverableRoots !== undefined ? { workspaceRoots: deliverableRoots } : undefined,
    );
    if (snippet) return snippet;
  } catch {
    // ignore on older schemas
  }
  return null;
}

async function resolveDeliverableBodySnippetAsync(
  item: RoFindHit,
  trimmedQuery: string,
  excerpt: string | null | undefined,
  deliverableRoots?: readonly string[],
  signal?: AbortSignal,
  prefetchedDiskBody?: string | null,
): Promise<string | null> {
  if (signal?.aborted) return null;
  if (excerpt === undefined || !item.file_path) return null;
  try {
    const snippet = await buildDeliverableSnippetAsync(
      excerpt,
      item.file_path,
      trimmedQuery,
      '',
      {
        ...(deliverableRoots !== undefined ? { workspaceRoots: deliverableRoots } : {}),
        ...(signal ? { signal } : {}),
        ...(prefetchedDiskBody !== undefined ? { prefetchedDiskBody } : {}),
      },
    );
    if (snippet) return snippet;
  } catch {
    // ignore on older schemas
  }
  return null;
}

function loadIssueCloseSummaries(db: DatabaseSync, page: readonly RoFindHit[]): Map<string, string> {
  const out = new Map<string, string>();
  const ids = page.filter(h => h.kind === 'issue' && (h.status === 'done' || h.status === 'cancelled')).map(h => h.id);
  if (ids.length === 0) return out;
  const stmt = getCachedPreparedStatement(db,
    `SELECT ids.value AS id, (
       SELECT summary FROM issue_close_events
       WHERE issue_id = ids.value AND summary != ''
       ORDER BY created_at DESC, id DESC LIMIT 1
     ) AS summary FROM json_each(?) ids`,
  );
  if (!stmt) return out;
  try {
    for (const row of stmt.iterate(JSON.stringify(ids))) {
      if (typeof row.summary === 'string' && row.summary.trim()) out.set(String(row.id), row.summary.trim());
    }
  } catch {
    // A missing optional summary never hides a matching issue.
  }
  return out;
}

function isPureCommitShaQuery(trimmedQuery: string): boolean {
  const { commits } = extractQueryCodeAnchors(trimmedQuery);
  if (commits.length === 0) return false;
  const commitSet = new Set(commits);
  const tokens = trimmedQuery
    .split(/\s+/)
    .map((t) => t.replace(/^["'`(（\[]+|["'`)）\],.;:!?]+$/g, '').toLowerCase())
    .filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => commitSet.has(t));
}

function buildExplicitEntityKeySet(entityIds?: readonly DetectedEntityId[]): Set<string> {
  const keys = new Set<string>();
  if (!entityIds) return keys;
  for (const ent of entityIds) {
    if (ent.kind === 'issue') keys.add(`issue:${ent.id}`);
    else if (ent.kind === 'note') keys.add(`message:${ent.id}`);
    else if (ent.kind === 'inbox') keys.add(`inbox:${ent.id}`);
  }
  return keys;
}

function computeHitRankingMultiplier(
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

interface FuseScopeExtras {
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

const NON_LEXICAL_RRF_SOURCES = new Set(['dense_int8', 'graph_1hop', 'owner_ref_1hop']);
const GRAPH_1HOP_TOP_LEXICAL_CAP_RATIO = 0.65;

function isLexicalRrfSource(source: string): boolean {
  if (NON_LEXICAL_RRF_SOURCES.has(source)) return false;
  if (source.startsWith('semantic')) return false;
  return true;
}

function fuseScopeLists(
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

export class SearchReadOnlyQueries<TFile = unknown> {
  private readonly ctx: ReadOnlyStoreContext;
  private readonly defaultRoots?: readonly string[];
  private readonly records: RecordReadOnlyReader<TFile>;
  private readonly stmts: PreparedSearchStatements;

  private readonly searchCache = new Map<string, SearchCacheEntry>();
  private readonly searchInFlight = new Map<string, InFlightSearchEntry>();

  constructor(ctx: ReadOnlyStoreContext, opts: SearchReadOnlyOptions<TFile> = {}) {
    this.ctx = ctx;
    this.defaultRoots = opts.defaultRoots;
    this.records = new RecordReadOnlyReader<TFile>(ctx, {
      getIssueSummaryById: opts.getIssueSummaryById,
      extractFileLinks: opts.extractFileLinks,
    });
    this.stmts = prepareSearchStatements(ctx.db);
  }

  getAuthorizedSearchRoots(extraRoots?: readonly string[]): string[] {
    return collectAuthorizedSearchRoots(this.ctx.db, extraRoots ?? this.defaultRoots);
  }

  private computeDbWatermarkKey(): string | null {
    // data_version sees other connections' commits. total_changes() also sees
    // writes on a shared handle, but does not rewind on ROLLBACK. Never publish
    // transaction-local reads to the cache.
    if (this.ctx.db.isTransaction) return null;
    const version = readDbVersionSnapshot(this.ctx.db);
    if (!version) return null;
    const { dataVersion, schemaVersion, totalChanges } = version;
    return `${this.ctx.getDbEpoch() ?? ''}:${dataVersion}:${schemaVersion}:${totalChanges}`;
  }

  private computeSearchScopeWatermarkKey(scopes: ReadonlySet<string>): string | null {
    if (this.ctx.db.isTransaction) return null;

    // Workspace file search and deliverables can change outside the SQLite tails used
    // below. Keep the old full-database revision for those scopes and for unmigrated DBs.
    const supportedScopes = new Set(['issues', 'inbox', 'messages', 'memories']);
    for (const scope of scopes) {
      if (!supportedScopes.has(scope)) return this.computeDbWatermarkKey();
    }
    const version = readDbVersionSnapshot(this.ctx.db);
    if (!version) return this.computeDbWatermarkKey();

    const tail = (sql: string, column: string): number | null => {
      const stmt = getCachedPreparedStatement(this.ctx.db, sql);
      if (!stmt) return null;
      try {
        const row = stmt.get() as Record<string, unknown> | undefined;
        const value = Number(row?.[column] ?? 0);
        return Number.isFinite(value) ? Math.trunc(value) : null;
      } catch {
        return null;
      }
    };

    const parts: string[] = [];
    const addTail = (label: string, sql: string, column: string): boolean => {
      const value = tail(sql, column);
      if (value === null) return false;
      parts.push(`${label}=${value}`);
      return true;
    };
    const addCompositeTail = (label: string, sql: string, columns: readonly string[]): boolean => {
      const stmt = getCachedPreparedStatement(this.ctx.db, sql);
      if (!stmt) return false;
      try {
        const row = stmt.get() as Record<string, unknown> | undefined;
        const values = columns.map((column) => Number(row?.[column] ?? 0));
        if (values.some((value) => !Number.isFinite(value))) return false;
        parts.push(`${label}=${values.map((value) => Math.trunc(value)).join(':')}`);
        return true;
      } catch {
        return false;
      }
    };

    // Actor visibility and graph/temporal edges affect scoped result membership even
    // when the lexical hit table itself is unchanged.
    if (!addTail('actors', 'SELECT COALESCE(MAX(rowid), 0) AS tail FROM actors', 'tail')) {
      return this.computeDbWatermarkKey();
    }
    if (!addTail('actor_sync', "SELECT COALESCE(MAX(seq), 0) AS tail FROM sync_actions WHERE entity_type = 'actor'", 'tail')) {
      return this.computeDbWatermarkKey();
    }
    if (!addCompositeTail(
      'edges',
      'SELECT COALESCE(MAX(updated_at), 0) AS updated, COUNT(*) AS count FROM search_edges',
      ['updated', 'count'],
    )) {
      return this.computeDbWatermarkKey();
    }
    if (!addCompositeTail(
      'temporal',
      'SELECT COALESCE(MAX(updated_at), 0) AS updated, COUNT(*) AS count FROM search_temporal',
      ['updated', 'count'],
    )) {
      return this.computeDbWatermarkKey();
    }

    const needsMessages = scopes.has('messages') || scopes.has('memories');
    if (needsMessages) {
      if (!addTail('messages', 'SELECT COALESCE(MAX(rowid), 0) AS tail FROM messages_meta', 'tail')) {
        return this.computeDbWatermarkKey();
      }
      if (!addTail('message_sync', "SELECT COALESCE(MAX(seq), 0) AS tail FROM sync_actions WHERE entity_type = 'message'", 'tail')) {
        return this.computeDbWatermarkKey();
      }
    }
    if (scopes.has('issues')) {
      if (!addTail('issues', 'SELECT COALESCE(MAX(rowid), 0) AS tail FROM issues', 'tail')) {
        return this.computeDbWatermarkKey();
      }
      if (!addTail('issue_sync', "SELECT COALESCE(MAX(seq), 0) AS tail FROM sync_actions WHERE entity_type = 'issue'", 'tail')) {
        return this.computeDbWatermarkKey();
      }
    }
    if (scopes.has('inbox')) {
      if (!addTail('inbox', 'SELECT COALESCE(MAX(seq), 0) AS tail FROM inbox', 'tail')) {
        return this.computeDbWatermarkKey();
      }
      if (!addTail('inbox_sync', "SELECT COALESCE(MAX(seq), 0) AS tail FROM sync_actions WHERE entity_type = 'inbox'", 'tail')) {
        return this.computeDbWatermarkKey();
      }
    }

    return `${this.ctx.getDbEpoch() ?? ''}:${version.schemaVersion}:${parts.join('|')}`;
  }

  private observeSearchWatermark(scopes: ReadonlySet<string>): string | null {
    return this.computeSearchScopeWatermarkKey(scopes);
  }

  private buildSearchCacheKey(
    parsed: Exclude<NonNullable<ReturnType<SearchReadOnlyQueries<TFile>['parseSearchInputs']>>, { offsetCapped: true }>,
    opts: SearchQueryOptions,
    mode: 'sync' | 'async',
  ): string {
    const {
      rawFixedQuery,
      trimmed,
      safeLimit,
      offset,
      scopes,
    } = parsed;
    return JSON.stringify([
      safeLimit,
      offset,
      [...scopes].sort(),
      mode === 'async' && scopes.has('docs'),
      Boolean(opts.consoleFeed),
      Boolean(opts.fixed),
      Boolean(opts.word),
      Boolean(opts.ignoreCase),
      opts.globs ?? [],
      opts.paths ?? [],
      Boolean(opts.allWorkspaces),
      opts.cwd ?? null,
      Boolean(opts.allowCwdFallback),
      opts.allowedRoots ?? [],
      opts.extraRoots ?? [],
      opts.context ?? null,
      opts.rgBin ?? null,
      opts.timeoutMs ?? null,
      opts.actorId ?? null,
      opts.excludeSelfTurnId ?? null,
      opts.asOfTs ?? null,
      Boolean(opts.includeInvalidated),
      Boolean(opts.excludeCancelledIssues),
      Boolean(opts.enableMmr),
      opts.mmrLambda ?? null,
      Boolean(opts.disableGraph),
      rawFixedQuery ?? trimmed,
    ]);
  }

  private canCacheSearch(
    parsed: Exclude<NonNullable<ReturnType<SearchReadOnlyQueries<TFile>['parseSearchInputs']>>, { offsetCapped: true }>,
    opts: SearchQueryOptions,
  ): boolean {
    if (opts.semanticRetriever || isDenseSearchEnabled(opts.dense, opts.env)) return false;
    if (opts.env && opts.env !== process.env) return false;
    // Console search may include live workspace files. Its short TTL is intentional
    // because scheduled inbox rows can become visible as time advances without a DB
    // commit. Non-console searches with a docs scope remain uncached because files
    // have no SQLite freshness token.
    return opts.consoleFeed || !parsed.scopes.has('docs');
  }

  private readSearchCache(
    cacheKey: string,
    now: number,
    consoleFeed: boolean,
    watermarkKey: string,
  ): SearchCacheEntry | null {
    const entry = this.searchCache.get(cacheKey);
    if (!entry) return null;
    if (entry.watermarkKey !== watermarkKey) {
      this.searchCache.delete(cacheKey);
      return null;
    }
    if (consoleFeed && now - entry.createdAt >= CONSOLE_SEARCH_CACHE_TTL_MS) {
      this.searchCache.delete(cacheKey);
      return null;
    }
    return entry;
  }

  private writeSearchCache(cacheKey: string, execution: SearchExecution, now: number, watermarkKey: string): void {
    if (this.searchCache.size >= SEARCH_CACHE_MAX_ENTRIES && !this.searchCache.has(cacheKey)) {
      const oldest = this.searchCache.keys().next().value;
      if (oldest !== undefined) this.searchCache.delete(oldest);
    }
    this.searchCache.delete(cacheKey);
    this.searchCache.set(cacheKey, { ...execution, createdAt: now, watermarkKey });
  }

  private parseSearchInputs(
    query: string,
    limit: number,
    scope: string | null | undefined,
    opts: SearchQueryOptions,
  ): {
    rawFixedQuery: string | undefined;
    trimmed: string;
    safeLimit: number;
    offset: number;
    scopes: Set<string>;
    candidateLimit: number;
    effectiveScopeOpts: SearchQueryOptions;
  } | { offsetCapped: true; offset: number } | null {
    const lookupQuery = opts.fixed ? query : normalizeExplicitIssueLookup(query);
    const rawFixedQuery = opts.fixed ? lookupQuery.trim() : undefined;
    const trimmed = normalizeSearchQuery(lookupQuery);
    if (!trimmed || (opts.fixed && rawFixedQuery!.includes('\0'))) return null;
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const offset = parseCursorOffset(opts.cursor);
    if (offset >= MAX_SEARCH_OFFSET) return { offsetCapped: true, offset };
    const scopes = parseSearchScopes(scope);
    const candidateLimit = Math.max(safeLimit + offset + 1, 30);
    const effectiveScopeOpts =
      opts.extraRoots === undefined && this.defaultRoots !== undefined
        ? { ...opts, extraRoots: this.defaultRoots }
        : opts;
    return { rawFixedQuery, trimmed, safeLimit, offset, scopes, candidateLimit, effectiveScopeOpts };
  }

  private finalizeSearchPipeline(params: {
    lists: RrfCandidateList<RoFindHit>[];
    trimmed: string;
    effectiveQuery: string;
    snippetQuery: string;
    scopes: ReadonlySet<string>;
    safeLimit: number;
    offset: number;
    candidateLimit: number;
    anyTruncated: boolean;
    snippetSources: Map<string, string>;
    entityIds: ReturnType<typeof queryDbSearchScopes>['entityIds'];
    selfTurnKeys?: ReadonlySet<string>;
    actorScope: ReturnType<typeof queryDbSearchScopes>['actorScope'];
    isScoped: boolean;
    canReadWorkspaceKnowledge: boolean;
    opts: SearchQueryOptions;
    warnings?: string[];
    denseScores?: ReadonlyMap<string, number>;
    usedDense?: boolean;
    fallbackReason?: string | null;
    deferDeliverableBodySnippets?: boolean;
    htmlSnippets?: Map<string, string | null>;
    deliverableRoots?: readonly string[];
  }): SearchExecution {
    const {
      lists,
      trimmed,
      effectiveQuery,
      snippetQuery,
      scopes,
      safeLimit,
      offset,
      candidateLimit,
      anyTruncated,
      snippetSources,
      entityIds,
      actorScope,
      isScoped,
      canReadWorkspaceKnowledge,
      opts,
      warnings,
      denseScores,
    } = params;

    const asOfFilteredLists =
      opts.asOfTs !== undefined
        ? filterCandidateListsForAsOf(this.ctx.db, lists, opts.asOfTs)
        : lists;
    let baseLists = opts.fixed
      ? asOfFilteredLists
      : filterWeakOrOnlyCandidateLists(asOfFilteredLists, effectiveQuery, snippetSources);

    const deliverableRoots =
      params.deliverableRoots ??
      collectDeliverableWorkspaceRoots(this.ctx.db, {
        extraRoots: opts.extraRoots ?? this.defaultRoots,
        env: opts.env,
      });
    const verified = params.htmlSnippets ?? new Map<string, string | null>();
    const visibleHit = (hit: RoFindHit) => {
      if (!htmlReport(hit)) return true;
      const file = hit.file_path!;
      if (!verified.has(file) && !params.htmlSnippets) {
        const body = readBoundedDeliverableSnippetBody(file, { workspaceRoots: deliverableRoots, visibleHtmlOnly: true });
        verified.set(file, consoleHtmlSnippet(body, snippetQuery));
      }
      const snippet = verified.get(file);
      if (!snippet && !excerptMatchesQuery([file, hit.title, hit.source_id].join(' '), snippetQuery)) return false;
      snippetSources.set(`${hit.kind}:${hit.id}`, snippet || hit.title || file);
      return true;
    };
    // Drop script-only seeds before expanding their parent issues. Technical
    // symbols can also bring the same report back as a graph neighbor.
    if (opts.consoleFeed) baseLists = baseLists.map(list => ({ ...list, items: list.items.filter(visibleHit) }));

    let parentProtectionKeys: ReadonlySet<string> = new Set();
    let protectedOwnerMsgKeys: ReadonlySet<string> | undefined;
    let childToParentMap: ReadonlyMap<string, string> = new Map();
    if (!opts.fixed && !opts.disableGraph && canReadWorkspaceKnowledge) {
      const lexicalHitKeys = new Set<string>();
      for (const list of baseLists) {
        if (!isLexicalRrfSource(list.source)) continue;
        for (const item of list.items) lexicalHitKeys.add(`${item.kind}:${item.id}`);
      }
      const graphRes = expandDeterministicSearchGraph(
        this.ctx,
        trimmed,
        baseLists,
        scopes,
        candidateLimit,
        snippetSources,
        {
          canReadWorkspaceKnowledge,
          actorScope,
          isScoped,
          asOfTs: opts.asOfTs,
          includeInvalidated: opts.includeInvalidated,
          ...(denseScores ? { denseScores } : {}),
          lexicalHitKeys,
        },
      );
      if (graphRes.list) baseLists.push(opts.consoleFeed
        ? { ...graphRes.list, items: graphRes.list.items.filter(visibleHit) }
        : graphRes.list);
      if (graphRes.ownerRefList) baseLists.push(graphRes.ownerRefList);
      parentProtectionKeys = graphRes.parentProtectionKeys;
      protectedOwnerMsgKeys = graphRes.protectedOwnerMsgKeys;
      childToParentMap = graphRes.childToParentMap;
    }

    let filteredInvalidatedCount = 0;
    // Graph expansion and dense recall may reintroduce lexical exclusions.
    const { selfTurnKeys } = params;
    const listsForFusion = selfTurnKeys?.size
      ? baseLists.map((list) => ({
          ...list,
          items: list.items.filter((hit) => !selfTurnKeys.has(`${hit.kind}:${hit.id}`)),
        }))
      : baseLists;
    const result = fuseScopeLists(
      this.ctx.db,
      opts.consoleFeed ? projectConsoleSearchLists(this.ctx, listsForFusion) : listsForFusion,
      safeLimit,
      offset,
      anyTruncated,
      trimmed,
      snippetSources,
      warnings,
      entityIds,
      opts.asOfTs,
      {
        consoleFeed: opts.consoleFeed,
        includeInvalidated: opts.includeInvalidated,
        excludeCancelledIssues: opts.excludeCancelledIssues,
        parentProtectionKeys,
        protectedOwnerMsgKeys,
        childToParentMap,
        ...(denseScores ? { denseScores } : {}),
        enableMmr: opts.enableMmr,
        mmrLambda: opts.mmrLambda,
        deliverableRoots,
        snippetQuery,
        deferDeliverableBodySnippets: params.deferDeliverableBodySnippets,
        onFilteredInvalidated: (cnt) => {
          filteredInvalidatedCount = cnt;
        },
      },
    );

    if (opts.consoleFeed && canReadWorkspaceKnowledge && scopes.has('issues')) {
      attachConsoleIssueTitles(this.ctx.db, result.hits);
      for (const hit of result.hits) {
        if (typeof hit.issue_title === 'string') {
          hit.issue_title = redactSecrets(hit.issue_title);
        }
      }
    }
    return {
      result,
      diagnostics: {
        usedDense: params.usedDense ?? false,
        fallbackReason: params.fallbackReason ?? null,
        filteredInvalidatedCount,
        parentProtectionKeys,
        childToParentMap,
      },
    };
  }

  /**
   * Synchronous DB-only search across SQLite scopes (`issues`, `inbox`, `memories`,
   * `deliverables`, `messages`) + deterministic `A4+` 1-hop entity graph and bitemporal
   * `[valid_at, invalid_at)` protection, fused via RRF (`k = 60`).
   * Use `searchAsync` to include live streaming `rg --json` workspace file/doc search
   * and optional `B3+` 384d Int8 semantic vector retrieval.
   */
  search(
    query: string,
    limit = 20,
    scope?: string | null,
    opts: SearchQueryOptions = {},
  ): RoSearchResult {
    return withPinnedDbSchema(this.ctx.db, () => {
      const parsed = this.parseSearchInputs(query, limit, scope, opts);
      if (!parsed) return { hits: [], next: null, truncated: false };
      if ('offsetCapped' in parsed) return makeOffsetCappedSearchResult(parsed.offset);
      const { rawFixedQuery, trimmed, safeLimit, offset, scopes, candidateLimit, effectiveScopeOpts } = parsed;

      const watermarkKey = this.canCacheSearch(parsed, opts) ? this.observeSearchWatermark(parsed.scopes) : null;
      const cacheable = watermarkKey !== null;
      const cacheKey = cacheable ? this.buildSearchCacheKey(parsed, opts, 'sync') : null;
      if (cacheKey) {
        const hit = this.readSearchCache(cacheKey, Date.now(), Boolean(opts.consoleFeed), watermarkKey!);
        if (hit) return hit.result;
      }

      const scopeRes = queryDbSearchScopes(
        this.ctx,
        this.stmts,
        trimmed,
        scopes,
        candidateLimit,
        effectiveScopeOpts,
        undefined,
        rawFixedQuery,
      );

      const execution = this.finalizeSearchPipeline({
        ...scopeRes,
        trimmed,
        scopes,
        safeLimit,
        offset,
        candidateLimit,
        anyTruncated: scopeRes.anyScopeTruncated,
        opts,
      });

      if (cacheKey) this.writeSearchCache(cacheKey, execution, Date.now(), watermarkKey!);
      return execution.result;
    });
  }

  /**
   * Full unified search: runs SQLite FTS5 v2 DB scopes + live streaming `rg --json`
   * workspace file/doc search (when `docs` scope is active) + `A4+` deterministic
   * 1-hop entity graph & valid-time protection (plus optional `semanticRetriever` hook),
   * fused via RRF (`k = 60`).
   */
  async searchAsync(
    query: string,
    limit = 20,
    scope?: string | null,
    opts: SearchQueryOptions = {},
    onDiagnostics?: (diag: SearchExecutionDiagnostics) => void,
  ): Promise<RoSearchResult> {
    const parsed = this.parseSearchInputs(query, limit, scope, opts);
    if (!parsed) return { hits: [], next: null, truncated: false };
    if ('offsetCapped' in parsed) return makeOffsetCappedSearchResult(parsed.offset);
    // Callbacks belong to individual callers, including cache hits and joiners.
    // A throwing callback must not reject the shared task for other callers.
    const execution = await this.getSearchExecution(parsed, opts);
    onDiagnostics?.(execution.diagnostics);
    return execution.result;
  }

  private getSearchExecution(
    parsed: Exclude<NonNullable<ReturnType<SearchReadOnlyQueries<TFile>['parseSearchInputs']>>, { offsetCapped: true }>,
    opts: SearchQueryOptions,
  ): Promise<SearchExecution> {
    if (opts.signal?.aborted) return Promise.resolve(makeEmptySearchExecution());
    const wmKey = this.canCacheSearch(parsed, opts) ? this.observeSearchWatermark(parsed.scopes) : null;
    if (wmKey === null) return this.executeSearchAsync(parsed, opts);
    const cacheKey = this.buildSearchCacheKey(parsed, opts, 'async');
    const hit = this.readSearchCache(cacheKey, Date.now(), Boolean(opts.consoleFeed), wmKey);
    if (hit) return Promise.resolve(hit);

    // A write during an async search must start a new revision-specific task.
    // Ref-count callers so aborting all waiters immediately terminates `rg` & async snippet I/O,
    // while aborting one waiter does not cancel other live callers sharing the same query.
    const inFlightKey = `${wmKey}|${cacheKey}`;
    let entry = this.searchInFlight.get(inFlightKey);
    if (entry) {
      entry.activeCallers += 1;
    } else {
      const controller = new AbortController();
      const created: InFlightSearchEntry = {
        promise: Promise.resolve(makeEmptySearchExecution()),
        controller,
        activeCallers: 1,
      };
      const task = this.executeSearchAsync(parsed, { ...opts, signal: controller.signal })
        .then((execution) => {
          if (!controller.signal.aborted && this.computeSearchScopeWatermarkKey(parsed.scopes) === wmKey) {
            this.writeSearchCache(cacheKey, execution, Date.now(), wmKey);
          }
          return execution;
        })
        .finally(() => {
          if (this.searchInFlight.get(inFlightKey) === created) {
            this.searchInFlight.delete(inFlightKey);
          }
        });
      created.promise = task;
      this.searchInFlight.set(inFlightKey, created);
      entry = created;
    }

    const callerSignal = opts.signal;
    if (!callerSignal) return entry.promise;
    const boundEntry = entry;
    return new Promise<SearchExecution>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        boundEntry.activeCallers -= 1;
        if (boundEntry.activeCallers <= 0) {
          if (this.searchInFlight.get(inFlightKey) === boundEntry) {
            this.searchInFlight.delete(inFlightKey);
          }
          boundEntry.controller.abort();
        }
        resolve(makeEmptySearchExecution());
      };
      if (callerSignal.aborted) {
        onAbort();
        return;
      }
      callerSignal.addEventListener('abort', onAbort, { once: true });
      boundEntry.promise.then(
        (res) => {
          if (settled) return;
          settled = true;
          callerSignal.removeEventListener('abort', onAbort);
          resolve(res);
        },
        (err) => {
          if (settled) return;
          settled = true;
          callerSignal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private async executeSearchAsync(
    parsed: Exclude<NonNullable<ReturnType<SearchReadOnlyQueries<TFile>['parseSearchInputs']>>, { offsetCapped: true }>,
    opts: SearchQueryOptions,
  ): Promise<SearchExecution> {
    // Let same-tick HTTP requests register the shared in-flight promise before any
    // synchronous SQLite work begins. This is the event-loop coalescing boundary.
    await Promise.resolve();
    if (opts.signal?.aborted) return makeEmptySearchExecution();
    const { rawFixedQuery, trimmed, safeLimit, offset, scopes, candidateLimit, effectiveScopeOpts } = parsed;

    // Enforce fail-closed actorScope before spawning workspace `rg` file search (`docs` scope)
    // so blank/unauthorized (`denied`) and unknown/unregistered (`!unrestricted && !actorExists`)
    // actorId values never execute workspace file search and return empty results.
    const preResolvedActorScope =
      opts.actorId !== undefined ? resolveActorVisibilityScope(this.ctx.db, opts.actorId) : null;
    if (preResolvedActorScope?.denied) {
      return makeEmptySearchExecution();
    }

    const canReadWorkspaceDocs =
      !preResolvedActorScope || preResolvedActorScope.unrestricted || preResolvedActorScope.actorExists;
    const shouldRunRg = scopes.has('docs') && !preResolvedActorScope?.denied && canReadWorkspaceDocs;
    const rgPromise = shouldRunRg
      ? (() => {
          const roots = resolveSearchRoots(this.ctx.db, {
            paths: opts.paths,
            allWorkspaces: opts.allWorkspaces,
            cwd: opts.cwd,
            allowCwdFallback: opts.allowCwdFallback,
            allowedRoots: opts.allowedRoots,
            actorId: opts.actorId,
            extraRoots: opts.extraRoots ?? this.defaultRoots,
            env: opts.env,
          });
          return searchWorkspaceFilesWithRg(trimmed, {
            roots,
            word: opts.word,
            fixed: opts.fixed,
            ignoreCase: opts.ignoreCase,
            globs: opts.globs,
            context: opts.context,
            maxFiles: candidateLimit,
            rgBin: opts.rgBin,
            timeoutMs: opts.timeoutMs,
            signal: opts.signal,
          });
        })()
      : null;

    const scopeRes = withPinnedDbSchema(this.ctx.db, () => queryDbSearchScopes(
      this.ctx,
      this.stmts,
      trimmed,
      scopes,
      candidateLimit,
      effectiveScopeOpts,
      preResolvedActorScope,
      rawFixedQuery,
      true,
    ));
    const { lists, snippetSources, actorScope, canReadWorkspaceKnowledge } = scopeRes;

    const deliverableRoots = collectDeliverableWorkspaceRoots(this.ctx.db, {
      extraRoots: opts.extraRoots ?? this.defaultRoots,
      env: opts.env,
    });
    const prefetchedDiskBodies = new Map<string, string | null>();
    if (scopeRes.deferredFixedDeliverables && scopeRes.deferredFixedDeliverables.pendingByKey.size > 0) {
      const { fixedNeedleLower, fixedNeedleCaseInvariant, pendingByKey } = scopeRes.deferredFixedDeliverables;
      const uniquePaths = [...new Set(pendingByKey.values())];
      await runWithBoundedConcurrency(
        uniquePaths,
        DEFAULT_SNIPPET_IO_CONCURRENCY,
        async (fp) => {
          const body = await readBoundedDeliverableSnippetBodyAsync(fp, {
            workspaceRoots: deliverableRoots,
            signal: opts.signal,
          });
          prefetchedDiskBodies.set(fp, body);
        },
        opts.signal,
      );
      if (opts.signal?.aborted) {
        if (rgPromise) await rgPromise.catch(() => {});
        return makeEmptySearchExecution();
      }
      const matchesFixed = (body: string | null | undefined): boolean => {
        if (!body || body.length < fixedNeedleLower.length) return false;
        return fixedNeedleCaseInvariant
          ? body.includes(fixedNeedleLower)
          : body.toLowerCase().includes(fixedNeedleLower);
      };
      for (let i = lists.length - 1; i >= 0; i -= 1) {
        const list = lists[i]!;
        let droppedAny = false;
        const kept = list.items.filter((item) => {
          const key = `${item.kind}:${item.id}`;
          const pendingPath = pendingByKey.get(key);
          if (pendingPath === undefined) return true;
          const ok = matchesFixed(prefetchedDiskBodies.get(pendingPath));
          if (!ok) droppedAny = true;
          return ok;
        });
        if (droppedAny) {
          if (kept.length > 0) {
            lists[i] = { ...list, items: kept };
          } else {
            lists.splice(i, 1);
          }
        }
      }
    }

    const semanticPromise =
      !opts.fixed && !actorScope?.denied && opts.semanticRetriever
        ? opts.semanticRetriever
            .retrieve({
              query: trimmed,
              scopes,
              limit: candidateLimit,
              actorId: opts.actorId,
              asOfTs: opts.asOfTs,
            })
            .catch(() => null)
        : null;

    const densePromise =
      !opts.fixed && !actorScope?.denied && isDenseSearchEnabled(opts.dense, opts.env)
        ? searchContextEmbeddingsReadOnly(this.ctx, {
            query: trimmed,
            scopes,
            limit: candidateLimit,
            actorId: opts.actorId,
            actorScope,
            asOfTs: opts.asOfTs,
            includeInvalidated: opts.includeInvalidated,
            dense: opts.dense,
            env: opts.env,
            snippetSources,
          }).catch(() => ({
            list: null,
            denseScores: new Map<string, number>(),
            usedDense: false,
            fallbackReason: 'dense_unexpected_error',
          }))
        : null;

    let rgTruncated = false;
    const warnings: string[] = [];
    if (rgPromise && !actorScope?.denied && canReadWorkspaceKnowledge) {
      const rgRes = await rgPromise;
      if (opts.signal?.aborted) return makeEmptySearchExecution();
      rgTruncated = rgRes.truncated;
      if (rgRes.warnings.length > 0) warnings.push(...rgRes.warnings);
      const filteredRgHits =
        opts.asOfTs !== undefined
          ? rgRes.hits.filter((h) => h.mtimeMs <= opts.asOfTs!)
          : rgRes.hits;
      if (filteredRgHits.length > 0) {
        const docItems = mapRgHitsToFindHits(filteredRgHits, this.ctx.getRootActorId());
        lists.push({ source: 'docs', weight: SCOPE_WEIGHTS.docs, items: docItems });
      }
    }

    if (semanticPromise) {
      const semList = await semanticPromise;
      if (opts.signal?.aborted) return makeEmptySearchExecution();
      if (semList && semList.items.length > 0) {
        lists.push(semList);
      }
    }

    let denseScores: ReadonlyMap<string, number> | undefined;
    let usedDense = false;
    let fallbackReason: string | null = null;
    if (densePromise) {
      const denseOutcome = await densePromise;
      if (opts.signal?.aborted) return makeEmptySearchExecution();
      usedDense = denseOutcome.usedDense;
      fallbackReason = denseOutcome.fallbackReason;
      if (denseOutcome.list && denseOutcome.list.items.length > 0) {
        lists.push(denseOutcome.list);
      }
      if (denseOutcome.denseScores.size > 0) {
        denseScores = denseOutcome.denseScores;
      }
    }

    if (opts.signal?.aborted) return makeEmptySearchExecution();
    const htmlSnippets = new Map<string, string | null>();
    if (opts.consoleFeed) {
      const paths = new Set(lists.flatMap(list => list.items.filter(htmlReport).map(h => h.file_path!)));
      await runWithBoundedConcurrency([...paths], DEFAULT_SNIPPET_IO_CONCURRENCY, async file => {
        const body = await readBoundedDeliverableSnippetBodyAsync(file, {
          workspaceRoots: deliverableRoots, visibleHtmlOnly: true, signal: opts.signal,
        });
        htmlSnippets.set(file, consoleHtmlSnippet(body, scopeRes.snippetQuery));
      }, opts.signal);
      if (opts.signal?.aborted) return makeEmptySearchExecution();
    }
    const execution = withPinnedDbSchema(this.ctx.db, () => this.finalizeSearchPipeline({
      ...scopeRes,
      trimmed,
      scopes,
      safeLimit,
      offset,
      candidateLimit,
      anyTruncated: scopeRes.anyScopeTruncated || rgTruncated,
      opts,
      warnings,
      denseScores,
      usedDense,
      fallbackReason,
      deferDeliverableBodySnippets: true,
      htmlSnippets,
      deliverableRoots,
    }));

    const deliverableHits = execution.result.hits.filter(
      (h) => h.kind === 'deliverable' && h.source_kind && h.source_id && h.file_path && !(opts.consoleFeed && htmlReport(h)),
    );
    if (deliverableHits.length > 0 && !opts.signal?.aborted) {
      const excerpts = loadDeliverableExcerpts(this.ctx.db, deliverableHits);
      await runWithBoundedConcurrency(
        deliverableHits,
        DEFAULT_SNIPPET_IO_CONCURRENCY,
        async (hit) => {
          const prefetched =
            hit.file_path && prefetchedDiskBodies.has(hit.file_path)
              ? prefetchedDiskBodies.get(hit.file_path)
              : undefined;
          const bodySnippet = await resolveDeliverableBodySnippetAsync(
            hit,
            scopeRes.snippetQuery,
            excerpts.get(hit),
            deliverableRoots,
            opts.signal,
            prefetched,
          );
          if (bodySnippet && !opts.signal?.aborted) {
            hit.snippet = redactSecrets(opts.consoleFeed ? cleanDeliverableRefs(bodySnippet) : bodySnippet);
          }
        },
        opts.signal,
      );
    }

    if (opts.signal?.aborted) return makeEmptySearchExecution();
    return execution;
  }

  readRecord(name: string, opts: { from?: number; lines?: string; now?: number; quote?: boolean } = {}): RoRecordReadView<TFile> | null {
    return this.records.readRecord(name, opts);
  }

  listNotes(opts: Parameters<RecordReadOnlyReader<TFile>['listNotes']>[0] = {}) {
    return this.records.listNotes(opts);
  }

  getNoteById(id: string): RoNoteView | null {
    return this.records.getNoteById(id);
  }
}
