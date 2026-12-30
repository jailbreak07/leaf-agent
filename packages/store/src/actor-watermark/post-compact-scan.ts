import type { DatabaseSync } from 'node:sqlite';
import { getCachedPreparedStatement, readDbVersionSnapshot } from '../db.ts';
import {
  ACTIVE_VIEW_ENTRIES_COUNT_SQL,
  COMPACT_COUNT_SQL,
  buildActiveViewPosByEntrySql,
  buildInactiveViewEntriesForActorSql,
  buildLatestCompactBoundarySql,
  buildPostCompactCandidatesSql,
  buildPreCompactSessionIdsForActorSql,
} from './sql.ts';
import type {
  ActorPostCompactLightMetrics,
  LatestCompactBoundary,
  PostCompactCandidateRow,
  VerifiedResumeSession,
} from './types.ts';

interface ActorWatermarkDbCache {
  dv: number;
  sv: number;
  tc: number;
  readonly inactiveEntriesByActor: Map<string, Set<string>>;
  readonly preCompactSidsByActor: Map<string, { compactSeq: number; sids: Set<string> }>;
}

const MAX_CACHED_ACTORS_PER_DB = 128;
const MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS = 20;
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

function queryActorCount(db: DatabaseSync, sql: string, actorId: string): number {
  return Number(
    (getCachedPreparedStatement(db, sql)?.get(actorId) as { c: number } | undefined)?.c ?? 0,
  );
}

/**
 * Lightweight post-compact watermark + sessionId query sharing the exact pre-compact session
 * reuse guard and `view_entries` active check (without pinned-notes or settings overhead).
 */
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
