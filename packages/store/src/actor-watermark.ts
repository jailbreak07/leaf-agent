import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_COMPACT_AT_TOKENS,
  readLiveActorContextTelemetry,
  resolveCompactThresholds,
  resolveRuntimeCompactAtTokens,
  type CompactThresholds,
  type ResolveCompactAtTokensOptions,
} from '../../platform/src/index.ts';
import {
  getCachedPreparedStatement,
  hasTableColumn,
  readDbVersionSnapshot,
  resolveSqliteDbFilePath,
  SQL_TRIM_CHARS,
} from './db.ts';
import { listPinnedNotesForActor, type PinnedNoteRecord } from './pinned-notes.ts';

export {
  DEFAULT_COMPACT_AT_TOKENS,
  resolveCompactThresholds,
  resolveRuntimeCompactAtTokens,
  type CompactThresholds,
  type ResolveCompactAtTokensOptions,
};

const CLOSED_SQL = "('done', 'cancelled', 'closed', 'not_planned')";

export interface ActorPinnedNotesSummary {
  count: number;
  tokens: number;
  items: Array<{
    id: string;
    scope: string;
    topic: string;
    pinnedBy: string | null;
    tokens: number;
    source: 'note';
  }>;
}

export interface ActorContextWatermark {
  activeEntries: number;
  activeTokens: number;
  viewTokens: number;
  pinnedNotes: ActorPinnedNotesSummary;
  compactCount: number;
  completedCompacts: number;
  contextWindowTokens: number | null;
  compactAtTokens: number;
  configuredCompactAtTokens?: number;
  modelContextWindowTokens?: number | null;
  contextUtilizationPct: number | null;
  isFreshPostCompactSession: boolean;
  latestPostCompactSessionId: string | null;
}

export interface ActorStatusSnapshot extends ActorContextWatermark {
  actorId: string;
  actor: Record<string, unknown> | null;
  dreamEvery: number;
  nextDreamIn: number | null;
  nextDreamInCompacts: number | null;
  inboxReady: number;
  inboxScheduled: number;
  openIssues: number;
  waitingCount: number;
}

export function formatTokenCount(n: number): string {
  const safe = Number.isFinite(n) ? Math.trunc(n) : 0;
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatActorContextSummary(
  snap: Pick<
    ActorContextWatermark,
    | 'contextWindowTokens'
    | 'compactAtTokens'
    | 'activeEntries'
    | 'activeTokens'
    | 'isFreshPostCompactSession'
  > & {
    pinnedTokens?: number;
    pinnedNotes?: { tokens: number };
  },
): string {
  const thresholdStr = formatTokenCount(snap.compactAtTokens);
  if (snap.contextWindowTokens !== null && snap.contextWindowTokens > 0) {
    const pctStr =
      snap.compactAtTokens > 0
        ? `${((snap.contextWindowTokens / snap.compactAtTokens) * 100).toFixed(1)}%`
        : '0.0%';
    const entryWord = snap.activeEntries === 1 ? 'entry' : 'entries';
    return `${formatTokenCount(snap.contextWindowTokens)} / ${thresholdStr} tokens (${pctStr}, ${snap.activeEntries} active ${entryWord})`;
  }

  const pinnedTok = snap.pinnedTokens ?? snap.pinnedNotes?.tokens ?? 0;
  if (snap.isFreshPostCompactSession) {
    return `fresh session (handoff ${formatTokenCount(snap.activeTokens)}t + pinned ~${formatTokenCount(pinnedTok)}t; live window measured after turn 1, threshold ${thresholdStr})`;
  }
  const entryWord = snap.activeEntries === 1 ? 'entry' : 'entries';
  return `fresh session (${snap.activeEntries} active ${entryWord} ${formatTokenCount(snap.activeTokens)}t + pinned ~${formatTokenCount(pinnedTok)}t; live window measured after turn 1, threshold ${thresholdStr})`;
}

const POST_COMPACT_CTX_TOKENS_SQL_EXPR = `CASE
  WHEN json_type(m.meta, '$.contextTokens') IN ('integer', 'real')
   AND CAST(json_extract(m.meta, '$.contextTokens') AS INTEGER) > 0
    THEN CAST(json_extract(m.meta, '$.contextTokens') AS INTEGER)
  WHEN json_type(m.meta, '$.usage.contextTokens') IN ('integer', 'real')
   AND CAST(json_extract(m.meta, '$.usage.contextTokens') AS INTEGER) > 0
    THEN CAST(json_extract(m.meta, '$.usage.contextTokens') AS INTEGER)
  ELSE NULL
END`;

const POST_COMPACT_MODEL_WINDOW_SQL_EXPR = `CASE
  WHEN json_type(m.meta, '$.contextWindowTokens') IN ('integer', 'real')
   AND CAST(json_extract(m.meta, '$.contextWindowTokens') AS INTEGER) > 0
    THEN CAST(json_extract(m.meta, '$.contextWindowTokens') AS INTEGER)
  ELSE NULL
END`;

// Only these IDs can be passed to CLI resume. The API's internal sessionId
// still participates in the pre-compact reuse guard for successful steps.
const cliSessionIdSql = (alias: string): string =>
  `COALESCE(${['agySessionId', 'externalSessionId', 'conversationId'].map(key =>
    `CASE WHEN json_type(${alias}.meta, '$.${key}') = 'text'
          THEN NULLIF(trim(json_extract(${alias}.meta, '$.${key}'), ${SQL_TRIM_CHARS}), '') END`,
  ).join(', ')})`;

const extSessionIdSql = (alias: string): string =>
  `COALESCE(${cliSessionIdSql(alias)}, NULLIF(json_extract(${alias}.meta, '$.sessionId'), ''))`;

// A preempted CLI turn can advance the session despite having no final
// reply or assistant view entry. Its persisted ID and measured usage are the
// evidence for resume, independent of the interrupt's error-code spelling.
export const POST_COMPACT_ASSISTANT_WHERE = `m.actor_id = ?
  AND m.role = 'assistant'
  AND m.kind NOT IN ('compact', 'note', 'note-files', 'tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'turn_interrupted', 'error')
  AND json_valid(m.meta)
  AND COALESCE(json_type(m.meta, '$.compactedInTurn'), '') != 'true'
  AND COALESCE(json_extract(m.meta, '$.compactedInTurn'), 0) NOT IN (1, 'true')
  AND COALESCE(json_extract(m.meta, '$.compactConflict'), 0) NOT IN (1, 'true')
  AND COALESCE(json_extract(m.meta, '$.staleContextConflict'), 0) NOT IN (1, 'true')
  AND COALESCE(json_type(m.meta, '$.failed'), '') != 'true'
  AND COALESCE(json_extract(m.meta, '$.failed'), 0) NOT IN (1, 'true')
  AND (
    COALESCE(json_extract(m.meta, '$.aborted'), 0) NOT IN (1, 'true')
    OR (m.kind IN ('assistant', 'delegate')
        AND (${cliSessionIdSql('m')}) IS NOT NULL)
  )
  AND COALESCE(json_type(m.meta, '$.timedOut'), '') != 'true'
  AND COALESCE(json_extract(m.meta, '$.timedOut'), 0) NOT IN (1, 'true')
  AND COALESCE(json_type(m.meta, '$.turnRetry'), 'null') = 'null'
  AND COALESCE(json_type(m.meta, '$.accountFatal'), 'null') = 'null'`;

interface LatestCompactBoundary {
  id: string;
  seq: number;
  created_at: number;
  active_view_pos: number | null;
  token_count: number;
}

export interface ActorPostCompactLightMetrics {
  compactCount: number;
  latestCompactBoundaryId: string;
  compactBaselineTokens?: number | null;
  contextWindowTokens: number | null;
  modelContextWindowTokens: number | null;
  latestCommittedTurnId: string | null;
  latestCommittedCreatedAt: number | null;
  latestPostCompactSessionId: string | null;
}

/**
 * Single Source of Truth SQL builders for `actor-watermark.ts`.
 * Replaces O(N²) correlated `NOT EXISTS` subqueries over `view_entries` and pre-compact
 * `messages_meta` with direct indexed lookups and single-pass reverse streaming.
 */
export function buildLatestCompactBoundarySql(): string {
  return `SELECT m.id, m.rowid AS seq, m.created_at, m.token_count
FROM messages_meta m
WHERE m.actor_id = ? AND m.kind = 'compact'
ORDER BY m.created_at DESC, m.rowid DESC
LIMIT 1`;
}

export function buildActiveViewPosByEntrySql(): string {
  return `SELECT MAX(position) AS max_pos, MAX(token_count) AS entry_tokens
FROM view_entries
WHERE entry_id = ? AND +actor_id = ? AND active = 1`;
}

export function buildInactiveViewEntriesForActorSql(): string {
  return `SELECT entry_id
FROM view_entries
WHERE actor_id = ? AND active = 0`;
}

export function buildPreCompactSessionIdsForActorSql(): string {
  const preSid = extSessionIdSql('pre');
  return `SELECT DISTINCT (${preSid}) AS sid
FROM messages_meta pre
WHERE pre.actor_id = ?
  AND +pre.rowid < ?
  AND (
    instr(pre.meta, 'essionId') > 0
    OR instr(pre.meta, 'conversationId') > 0
    OR instr(pre.meta, '\\u') > 0
  )
  AND json_valid(pre.meta)
  AND (${preSid}) IS NOT NULL`;
}

export function buildPostCompactCandidatesSql(hasCompact: boolean): string {
  const mSid = extSessionIdSql('m');
  const afterCompact = hasCompact ? `AND m.rowid > ?
  AND m.created_at >= ?
  AND COALESCE(json_extract(m.meta, '$.compactBoundaryId'), '') != ?` : '';
  return `SELECT m.id,
       ${POST_COMPACT_CTX_TOKENS_SQL_EXPR} AS ctx_tokens,
       ${POST_COMPACT_MODEL_WINDOW_SQL_EXPR} AS model_window_tokens,
       COALESCE(NULLIF(m.turn_id, ''), NULLIF(json_extract(m.meta, '$.turnId'), '')) AS turn_id,
       m.created_at,
       json_extract(m.meta, '$.sessionCompactBoundary') AS session_boundary,
       json_extract(m.meta, '$.sessionCompactSeq') AS session_seq,
       (${mSid}) AS sid
FROM messages_meta m
WHERE ${POST_COMPACT_ASSISTANT_WHERE}
  ${afterCompact}
  AND (
    (${POST_COMPACT_CTX_TOKENS_SQL_EXPR}) IS NOT NULL
    OR (${POST_COMPACT_MODEL_WINDOW_SQL_EXPR}) IS NOT NULL
    OR (${mSid}) IS NOT NULL
  )
ORDER BY m.created_at DESC, m.rowid DESC`;
}

interface ActorWatermarkDbCache {
  dv: number;
  sv: number;
  tc: number;
  readonly inactiveEntriesByActor: Map<string, Set<string>>;
  readonly preCompactSidsByActor: Map<string, { compactSeq: number; sids: Set<string> }>;
}

const MAX_CACHED_ACTORS_PER_DB = 128;
const watermarkCacheByDb = new WeakMap<DatabaseSync, ActorWatermarkDbCache>();

function getFreshWatermarkDbCache(db: DatabaseSync): ActorWatermarkDbCache | null {
  let cache = watermarkCacheByDb.get(db);
  if (!cache) {
    cache = {
      dv: -1,
      sv: -1,
      tc: -1,
      inactiveEntriesByActor: new Map(),
      preCompactSidsByActor: new Map(),
    };
    watermarkCacheByDb.set(db, cache);
  }
  const snap = readDbVersionSnapshot(db);
  if (!snap) {
    cache.inactiveEntriesByActor.clear();
    cache.preCompactSidsByActor.clear();
    cache.dv = -1;
    cache.sv = -1;
    cache.tc = -1;
    return null;
  }
  if (cache.dv !== snap.dataVersion || cache.sv !== snap.schemaVersion || cache.tc !== snap.totalChanges) {
    cache.inactiveEntriesByActor.clear();
    cache.preCompactSidsByActor.clear();
    cache.dv = snap.dataVersion;
    cache.sv = snap.schemaVersion;
    cache.tc = snap.totalChanges;
  }
  return cache;
}

function loadInactiveViewEntriesForActor(
  db: DatabaseSync,
  actorId: string,
  cache: ActorWatermarkDbCache | null,
): Set<string> {
  const cached = cache?.inactiveEntriesByActor.get(actorId);
  if (cached) return cached;
  const stmt = getCachedPreparedStatement(db, buildInactiveViewEntriesForActorSql());
  const rows = (stmt ? stmt.all(actorId) : []) as Array<{ entry_id: string }>;
  const set = new Set<string>();
  for (const r of rows) {
    if (typeof r.entry_id === 'string') set.add(r.entry_id);
  }
  if (cache) {
    if (cache.inactiveEntriesByActor.size >= MAX_CACHED_ACTORS_PER_DB) {
      const oldest = cache.inactiveEntriesByActor.keys().next().value;
      if (oldest !== undefined) cache.inactiveEntriesByActor.delete(oldest);
    }
    cache.inactiveEntriesByActor.set(actorId, set);
  }
  return set;
}

function loadPreCompactSessionIdsForActor(
  db: DatabaseSync,
  actorId: string,
  compactSeq: number,
  cache: ActorWatermarkDbCache | null,
): Set<string> {
  const cached = cache?.preCompactSidsByActor.get(actorId);
  if (cached && cached.compactSeq === compactSeq) return cached.sids;
  const stmt = getCachedPreparedStatement(db, buildPreCompactSessionIdsForActorSql());
  const rows = (stmt ? stmt.all(actorId, compactSeq) : []) as Array<{ sid: string | null }>;
  const set = new Set<string>();
  for (const r of rows) {
    if (typeof r.sid === 'string' && r.sid.length > 0) set.add(r.sid);
  }
  if (cache) {
    if (cache.preCompactSidsByActor.size >= MAX_CACHED_ACTORS_PER_DB) {
      const oldest = cache.preCompactSidsByActor.keys().next().value;
      if (oldest !== undefined) cache.preCompactSidsByActor.delete(oldest);
    }
    cache.preCompactSidsByActor.set(actorId, { compactSeq, sids: set });
  }
  return set;
}

function queryLatestCompactBoundary(
  db: DatabaseSync,
  actorId: string,
): LatestCompactBoundary | undefined {
  const compactStmt = getCachedPreparedStatement(db, buildLatestCompactBoundarySql());
  const row = compactStmt?.get(actorId) as { id: string; seq: number; created_at: number; token_count?: number } | undefined;
  if (!row) return undefined;
  const activePosStmt = getCachedPreparedStatement(db, buildActiveViewPosByEntrySql());
  const posRow = activePosStmt?.get(row.id, actorId) as { max_pos: number | null; entry_tokens?: number | null } | undefined;
  const activePos =
    posRow && posRow.max_pos !== null && posRow.max_pos !== undefined ? Number(posRow.max_pos) : null;
  const msgTokens = Number(row.token_count ?? 0);
  const viewTokens = Number(posRow?.entry_tokens ?? 0);
  const tokenCount =
    Number.isFinite(msgTokens) && msgTokens > 0
      ? Math.trunc(msgTokens)
      : Number.isFinite(viewTokens) && viewTokens > 0
        ? Math.trunc(viewTokens)
        : 0;
  return {
    id: row.id,
    seq: Number(row.seq),
    created_at: Number(row.created_at),
    active_view_pos: activePos !== null && Number.isFinite(activePos) ? activePos : null,
    token_count: tokenCount,
  };
}

export function queryLatestCompactBoundaryId(db: DatabaseSync, actorId: string): string {
  try {
    const compactStmt = getCachedPreparedStatement(db, buildLatestCompactBoundarySql());
    const row = compactStmt?.get(actorId) as { id?: string } | undefined;
    return typeof row?.id === 'string' && row.id.trim().length > 0 ? row.id.trim() : 'genesis';
  } catch {
    return 'genesis';
  }
}

interface PostCompactCandidateRow {
  id: string;
  ctx_tokens: number | null;
  model_window_tokens: number | null;
  turn_id: string | null;
  created_at: number | null;
  session_boundary: string | null;
  session_seq: number | null;
  sid: string | null;
}

const MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS = 20;

interface VerifiedResumeSession {
  id: string;
  /** The runner has already ruled out reuse of a pre-compact ID at this boundary. */
  compactBoundary: string;
}

function scanPostCompactMetricsSinglePass(
  db: DatabaseSync,
  actorId: string,
  latestCompact: LatestCompactBoundary | undefined,
  compactCount: number,
  hasActiveEntries: boolean,
  needCtxTokens: boolean,
  resume?: VerifiedResumeSession,
): {
  contextWindowTokens: number | null;
  modelContextWindowTokens: number | null;
  latestCommittedTurnId: string | null;
  latestCommittedCreatedAt: number | null;
  latestPostCompactSessionId: string | null;
} {
  const stmt = getCachedPreparedStatement(db, buildPostCompactCandidatesSql(Boolean(latestCompact)));
  if (!stmt || (resume && resume.compactBoundary !== (latestCompact?.id ?? 'genesis'))) {
    return {
      contextWindowTokens: null,
      modelContextWindowTokens: null,
      latestCommittedTurnId: null,
      latestCommittedCreatedAt: null,
      latestPostCompactSessionId: null,
    };
  }

  const activePosStmt = getCachedPreparedStatement(db, buildActiveViewPosByEntrySql());
  const needsViewCheck = latestCompact ? latestCompact.active_view_pos !== null : hasActiveEntries;
  const cache = getFreshWatermarkDbCache(db);
  let inactiveEntries: Set<string> | null = null;
  let preCompactSids: Set<string> | null = null;

  let contextWindowTokens: number | null = null;
  let modelContextWindowTokens: number | null = null;
  let latestCommittedTurnId: string | null = null;
  let latestCommittedCreatedAt: number | null = null;
  let latestPostCompactSessionId: string | null = null;
  let scannedValidRows = 0;

  const iter = latestCompact
    ? stmt.iterate(actorId, latestCompact.seq, latestCompact.created_at, latestCompact.id)
    : stmt.iterate(actorId);

  for (const rawRow of iter) {
    const row = rawRow as unknown as PostCompactCandidateRow;
    const rawSid = typeof row.sid === 'string' ? row.sid.trim() || null : null;
    if (resume && rawSid !== resume.id) continue;
    if (rawSid) {
      const boundary = typeof row.session_boundary === 'string' ? row.session_boundary.trim() : '';
      if (boundary && boundary !== (latestCompact?.id ?? 'genesis')) continue;
      if (typeof row.session_seq === 'number' && Math.floor(row.session_seq) !== compactCount) continue;
    }
    const rawCtx =
      typeof row.ctx_tokens === 'number' && Number.isFinite(row.ctx_tokens) && row.ctx_tokens > 0
        ? Math.floor(row.ctx_tokens)
        : null;
    const rawModelWindow =
      typeof row.model_window_tokens === 'number' &&
      Number.isFinite(row.model_window_tokens) &&
      row.model_window_tokens > 0
        ? Math.floor(row.model_window_tokens)
        : null;
    // A missing measurement can only fall back within the selected session.
    const wantsCtx = needCtxTokens && contextWindowTokens === null && rawCtx !== null &&
      (latestPostCompactSessionId === null || rawSid === latestPostCompactSessionId);
    const wantsModelWindow = needCtxTokens && modelContextWindowTokens === null && rawModelWindow !== null;
    const wantsSid = latestPostCompactSessionId === null && rawSid !== null;
    if (!wantsCtx && !wantsModelWindow && !wantsSid) continue;

    if (needsViewCheck) {
      const posRow = activePosStmt?.get(row.id, actorId) as { max_pos: number | null } | undefined;
      const maxPos =
        posRow && posRow.max_pos !== null && posRow.max_pos !== undefined ? Number(posRow.max_pos) : null;
      if (maxPos !== null && Number.isFinite(maxPos)) {
        if (latestCompact && latestCompact.active_view_pos !== null && maxPos <= latestCompact.active_view_pos) {
          continue;
        }
      } else {
        if (inactiveEntries === null) {
          inactiveEntries = loadInactiveViewEntriesForActor(db, actorId, cache);
        }
        if (inactiveEntries.has(row.id)) {
          continue;
        }
      }
    }

    // The runner already checked this exact ID using its incremental pre-compact
    // cache. Don't rescan every previous compact generation on each resume.
    if (latestCompact && rawSid !== null && !resume) {
      if (preCompactSids === null) {
        preCompactSids = loadPreCompactSessionIdsForActor(db, actorId, latestCompact.seq, cache);
      }
      if (preCompactSids.has(rawSid)) {
        continue;
      }
    }

    scannedValidRows += 1;

    if (wantsCtx) {
      contextWindowTokens = rawCtx;
      latestCommittedTurnId =
        typeof row.turn_id === 'string' && row.turn_id.trim().length > 0 ? row.turn_id.trim() : null;
      latestCommittedCreatedAt =
        typeof row.created_at === 'number' && Number.isFinite(row.created_at) ? row.created_at : null;
    }
    if (wantsModelWindow) {
      modelContextWindowTokens = rawModelWindow;
    }
    if (wantsSid) latestPostCompactSessionId = rawSid;

    // Resume resolves the model window separately, accounting for model changes.
    if (resume && contextWindowTokens !== null) break;
    const doneModelWindow = !needCtxTokens || modelContextWindowTokens !== null || scannedValidRows >= MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS;
    if ((!needCtxTokens || contextWindowTokens !== null) && latestPostCompactSessionId !== null && doneModelWindow) {
      break;
    }
  }

  return {
    contextWindowTokens,
    modelContextWindowTokens,
    latestCommittedTurnId,
    latestCommittedCreatedAt,
    latestPostCompactSessionId,
  };
}

/**
 * Lightweight post-compact watermark + sessionId query sharing the exact pre-compact session
 * reuse guard and `view_entries` active check (without pinned-notes or settings overhead).
 */
const COMPACT_COUNT_SQL = `SELECT COUNT(*) AS c FROM messages_meta WHERE actor_id = ? AND kind = 'compact'`;
const ACTIVE_VIEW_ENTRIES_COUNT_SQL = `SELECT COUNT(*) AS c FROM view_entries WHERE actor_id = ? AND active = 1`;

function queryActorCount(db: DatabaseSync, sql: string, actorId: string): number {
  return Number(
    (getCachedPreparedStatement(db, sql)?.get(actorId) as { c: number } | undefined)?.c ?? 0,
  );
}

export function queryActorPostCompactMetricsLight(
  db: DatabaseSync,
  actorId: string,
  preloaded?: { compactCount?: number; activeEntries?: number; verifiedResumeSession?: VerifiedResumeSession },
): ActorPostCompactLightMetrics {
  let compactCount = preloaded?.compactCount ?? 0;
  let latestCompactBoundaryId = 'genesis';
  let compactBaselineTokens: number | null = null;
  let contextWindowTokens: number | null = null;
  let modelContextWindowTokens: number | null = null;
  let latestCommittedTurnId: string | null = null;
  let latestCommittedCreatedAt: number | null = null;
  let latestPostCompactSessionId: string | null = null;
  try {
    if (preloaded?.compactCount === undefined) {
      compactCount = queryActorCount(db, COMPACT_COUNT_SQL, actorId);
    }
    const activeEntries =
      preloaded?.activeEntries !== undefined
        ? preloaded.activeEntries
        : queryActorCount(db, ACTIVE_VIEW_ENTRIES_COUNT_SQL, actorId);
    const hasActiveEntries = activeEntries > 0;
    const latestCompact = compactCount > 0 ? queryLatestCompactBoundary(db, actorId) : undefined;
    latestCompactBoundaryId = latestCompact?.id ?? 'genesis';
    compactBaselineTokens = latestCompact && latestCompact.token_count > 0 ? latestCompact.token_count : null;
    const metrics = scanPostCompactMetricsSinglePass(
      db, actorId, latestCompact, compactCount, hasActiveEntries, true, preloaded?.verifiedResumeSession,
    );
    contextWindowTokens = metrics.contextWindowTokens;
    modelContextWindowTokens = metrics.modelContextWindowTokens;
    latestCommittedTurnId = metrics.latestCommittedTurnId;
    latestCommittedCreatedAt = metrics.latestCommittedCreatedAt;
    latestPostCompactSessionId = metrics.latestPostCompactSessionId;
  } catch {
    // ignore if older schema
  }
  return {
    compactCount,
    latestCompactBoundaryId,
    compactBaselineTokens,
    contextWindowTokens,
    modelContextWindowTokens,
    latestCommittedTurnId,
    latestCommittedCreatedAt,
    latestPostCompactSessionId,
  };
}

export interface ResolvedEffectiveActorContext {
  usedTokens: number | null;
  /** Retained post-compact handoff baseline tokens before the first post-compact turn settles. */
  compactBaselineTokens: number | null;
  modelContextWindowTokens: number | null;
  configuredCompactAtTokens: number;
  effectiveCompactAtTokens: number;
  contextUtilizationPct: number | null;
  isFreshPostCompactSession: boolean;
  fromLiveTelemetry: boolean;
}

/**
 * Merges fresh `live-context-telemetry` (when matching the current compact boundary and not
 * superseded by a committed turn) with committed post-compact metrics, and applies the
 * canonical model-window-clamped `resolveCompactThresholds` (`T100`) ceiling.
 */
export function resolveEffectiveActorContextMetrics(
  db: DatabaseSync,
  actorId: string,
  light: ActorPostCompactLightMetrics,
  opts?: number | ResolveCompactAtTokensOptions,
  extra?: {
    nowMs?: number;
    skipLiveTelemetry?: boolean;
  },
): ResolvedEffectiveActorContext {
  const env = typeof opts === 'object' && opts !== null ? opts.env : undefined;
  const explicitDbPath = typeof opts === 'object' && opts !== null ? opts.dbPath : undefined;
  const effectiveDbPath = explicitDbPath ?? resolveSqliteDbFilePath(db);
  const resolvedCompactAtOpts: number | ResolveCompactAtTokensOptions | undefined =
    typeof opts === 'number'
      ? opts
      : opts !== undefined
        ? effectiveDbPath && !opts.dbPath
          ? { ...opts, dbPath: effectiveDbPath }
          : opts
        : effectiveDbPath
          ? { dbPath: effectiveDbPath }
          : undefined;
  const configuredCompactAtTokens = resolveRuntimeCompactAtTokens(resolvedCompactAtOpts);

  let usedTokens = light.contextWindowTokens;
  let modelContextWindowTokens = light.modelContextWindowTokens;
  let fromLiveTelemetry = false;

  if (!extra?.skipLiveTelemetry) {
    const live = readLiveActorContextTelemetry(actorId, effectiveDbPath, {
      db,
      nowMs: extra?.nowMs,
      env,
    });
    const validLive = live && live.compactBoundary === light.latestCompactBoundaryId ? live : null;
    if (validLive) {
      let useLive = false;
      if (light.contextWindowTokens === null) {
        useLive = true;
      } else {
        const sameTurnAlreadyCommitted = Boolean(
          validLive.turnId &&
            light.latestCommittedTurnId &&
            validLive.turnId === light.latestCommittedTurnId,
        );
        const committedStrictlyNewer = Boolean(
          light.latestCommittedCreatedAt !== null &&
            light.latestCommittedCreatedAt > validLive.updatedAt,
        );
        if (!sameTurnAlreadyCommitted && !committedStrictlyNewer) {
          useLive = true;
        }
      }
      if (useLive) {
        usedTokens = validLive.contextTokens;
        fromLiveTelemetry = true;
      }
      modelContextWindowTokens =
        (useLive ? validLive.contextWindowTokens : undefined) ??
        light.modelContextWindowTokens ??
        validLive.contextWindowTokens ??
        null;
    }
  }

  const effectiveCompactAtTokens = resolveCompactThresholds({
    contextWindowTokens: modelContextWindowTokens,
    compactAtTokens: configuredCompactAtTokens,
  }).auto100Tokens;

  const contextUtilizationPct =
    usedTokens !== null && effectiveCompactAtTokens > 0
      ? Math.round((usedTokens / effectiveCompactAtTokens) * 1000) / 10
      : null;
  const isFreshPostCompactSession = light.compactCount > 0 && usedTokens === null;
  const compactBaselineTokens =
    isFreshPostCompactSession &&
    light.latestPostCompactSessionId === null &&
    typeof light.compactBaselineTokens === 'number' &&
    Number.isFinite(light.compactBaselineTokens) &&
    light.compactBaselineTokens > 0
      ? Math.trunc(light.compactBaselineTokens)
      : null;

  return {
    usedTokens,
    compactBaselineTokens,
    modelContextWindowTokens,
    configuredCompactAtTokens,
    effectiveCompactAtTokens,
    contextUtilizationPct,
    isFreshPostCompactSession,
    fromLiveTelemetry,
  };
}

/**
 * Unified store truth for an actor's post-compact live context window watermark,
 * active view entry stats, pinned system-prompt footprint, and effective compact threshold.
 */
export function queryActorContextWatermark(
  db: DatabaseSync,
  actorId: string,
  opts?: number | ResolveCompactAtTokensOptions,
  preloadedActor?: Record<string, unknown> | null,
): ActorContextWatermark {
  const actor =
    preloadedActor !== undefined
      ? preloadedActor
      : ((db
          .prepare(`SELECT id, kind, parent_id, project_id FROM actors WHERE id = ?`)
          .get(actorId) as Record<string, unknown> | undefined) ?? null);

  const viewStats = db
    .prepare(
      `SELECT COUNT(*) AS active_entries, COALESCE(SUM(token_count), 0) AS active_tokens
       FROM view_entries WHERE actor_id = ? AND active = 1`,
    )
    .get(actorId) as { active_entries: number; active_tokens: number };
  const activeEntries = Number(viewStats.active_entries);
  const activeTokens = Number(viewStats.active_tokens);

  let pinnedItems: PinnedNoteRecord[] = [];
  try {
    pinnedItems = listPinnedNotesForActor(
      db,
      actor
        ? {
            id: String(actor.id),
            kind: String(actor.kind),
            parentId: (actor.parent_id as string | null) ?? null,
            projectId: (actor.project_id as string | null) ?? null,
          }
        : { id: actorId, kind: actorId === 'root' ? 'root' : 'worker' },
    );
  } catch {
    // ignore if older schema
  }
  const pinnedTokens = pinnedItems.reduce((acc, item) => acc + item.tokens, 0);

  const light = queryActorPostCompactMetricsLight(db, actorId, { activeEntries });
  const effective = resolveEffectiveActorContextMetrics(db, actorId, light, opts);

  return {
    activeEntries,
    activeTokens,
    viewTokens: activeTokens,
    pinnedNotes: {
      count: pinnedItems.length,
      tokens: pinnedTokens,
      items: pinnedItems.map((n) => ({
        id: n.id,
        scope: n.scope,
        topic: n.topic,
        pinnedBy: n.pinnedBy,
        tokens: n.tokens,
        source: n.source,
      })),
    },
    compactCount: light.compactCount,
    completedCompacts: light.compactCount,
    contextWindowTokens: effective.usedTokens,
    compactAtTokens: effective.effectiveCompactAtTokens,
    configuredCompactAtTokens: effective.configuredCompactAtTokens,
    modelContextWindowTokens: effective.modelContextWindowTokens,
    contextUtilizationPct: effective.contextUtilizationPct,
    isFreshPostCompactSession: effective.isFreshPostCompactSession,
    latestPostCompactSessionId: light.latestPostCompactSessionId,
  };
}

export function queryActorStatusSnapshot(
  db: DatabaseSync,
  actorId: string,
  nowMs: number,
  dreamEvery: number,
  opts?: number | ResolveCompactAtTokensOptions,
): ActorStatusSnapshot {
  const contextGenSelect = hasTableColumn(db, 'actors', 'context_generation')
    ? 'context_generation'
    : '0 AS context_generation';
  const workspaceJsonSelect = hasTableColumn(db, 'actors', 'workspace_json')
    ? 'workspace_json'
    : 'NULL AS workspace_json';
  const actor = db
    .prepare(
      `SELECT id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, ${contextGenSelect}, ${workspaceJsonSelect}, updated_at
       FROM actors WHERE id = ?`,
    )
    .get(actorId) as Record<string, unknown> | undefined;

  const watermark = queryActorContextWatermark(db, actorId, opts, actor ?? null);

  const inboxReady = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM inbox
           WHERE target_actor_id = ? AND drained_at IS NULL AND deliver_at <= ?`,
        )
        .get(actorId, nowMs) as { c: number }
    ).c,
  );
  const inboxScheduled = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM inbox
           WHERE target_actor_id = ? AND drained_at IS NULL AND deliver_at > ?`,
        )
        .get(actorId, nowMs) as { c: number }
    ).c,
  );

  const openIssues = Number(
    (
      db
        .prepare(`SELECT COUNT(*) AS c FROM issues WHERE status NOT IN ${CLOSED_SQL}`)
        .get() as { c: number }
    ).c,
  );

  let waitingCount = 0;
  try {
    waitingCount = Number(
      (
        db
          .prepare(`SELECT COUNT(*) AS c FROM actor_waits WHERE actor_id = ? AND status = 'waiting'`)
          .get(actorId) as { c: number }
      ).c,
    );
  } catch {
    // ignore if older schema
  }

  const actorKind = actor ? String(actor.kind) : actorId === 'root' ? 'root' : 'worker';
  const dreamEligible =
    actorKind === 'root' && !actorId.startsWith('dream-');
  const nextDreamIn =
    dreamEligible && dreamEvery > 0 ? dreamEvery - (watermark.compactCount % dreamEvery) : null;

  return {
    actorId,
    actor: actor ?? null,
    ...watermark,
    dreamEvery,
    nextDreamIn,
    nextDreamInCompacts: nextDreamIn,
    inboxReady,
    inboxScheduled,
    openIssues,
    waitingCount,
  };
}
