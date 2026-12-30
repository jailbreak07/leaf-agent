import type { DatabaseSync } from 'node:sqlite';
import { getCachedPreparedStatement } from '../db.ts';
import type {
  BatchedActorFirstInput,
  BatchedActorKidsStats,
  BatchedActorLastMsg,
  BatchedActorMsgStats,
} from './types.ts';

export interface FingerprintSnapshot {
  tailId: string;
  cnt: number;
  minTs: number | null;
  maxTs: number | null;
  maxRowid: number | null;
}

export interface CachedActorMsgBundle {
  snapshot: FingerprintSnapshot;
  stats: BatchedActorMsgStats;
  firstInput?: BatchedActorFirstInput;
  lastMsg?: BatchedActorLastMsg;
  validatedVersion?: string;
}

export interface DbActorMsgCacheState {
  sv: number;
  hasFastCoverIndexes: boolean | null;
  globalMaxRowid: number;
  globalCount: number;
  globalTailId: string;
  globalVersion: string;
  kidsVersion: string;
  kidsCache: Map<string, BatchedActorKidsStats | null>;
  bundles: Map<string, CachedActorMsgBundle>;
}

export const ID_CHUNK_SIZE = 500;
export const PAIR_CHUNK_SIZE = 100;
export const MAX_ACTOR_MSG_CACHE_ENTRIES = 2048;
export const MAX_ACTOR_APPEND_ROWS = 512;

/**
 * Short-circuits JSON parsing so `json_valid(meta)` / `json_extract(meta, ...)` are ONLY
 * evaluated on rows that can carry failure/retry markers (`role = 'assistant'` or
 * `kind IN ('assistant', 'delegate', 'error')`), avoiding `meta` overflow page reads
 * on `input`/`say`/`note`/`message` rows even on cold cache misses.
 * Must stay in sync with partial index `idx_messages_actor_reqs` in `packages/kernel/src/store/migrations.ts`.
 */
export const NON_FAILED_RETRY_META_GUARD_SQL =
  `COALESCE(json_valid(meta), 0) = 1 AND (json_extract(meta, '$.turnRetry') IS NOT NULL OR COALESCE(json_type(meta, '$.failed'), '') = 'true')`;

export const NON_FAILED_RETRY_MSG_SQL =
  `kind != 'turn_interrupted' AND NOT ((role = 'assistant' OR kind IN ('assistant', 'delegate', 'error')) AND ${NON_FAILED_RETRY_META_GUARD_SQL})`;

export const VALID_ASSISTANT_REQ_WHERE_SQL =
  `role = 'assistant' AND kind != 'turn_interrupted' AND (CASE WHEN ${NON_FAILED_RETRY_META_GUARD_SQL} THEN 1 ELSE 0 END) = 0`;

const actorMsgStateByDb = new WeakMap<DatabaseSync, DbActorMsgCacheState>();

export function buildAgentMessagesFingerprintSql(placeholders: string): string {
  // Separate aggregates let SQLite seek to each end of the actor's indexes.
  // Only COUNT(*) walks the actor's history. The tail join skips empty actors.
  const values = placeholders.replaceAll('?', '(?)');
  return `SELECT tail.actor_id,
            (SELECT COUNT(*) FROM messages_meta WHERE actor_id = tail.actor_id) AS cnt,
            (SELECT MIN(created_at) FROM messages_meta WHERE actor_id = tail.actor_id) AS min_ts,
            (SELECT MAX(created_at) FROM messages_meta WHERE actor_id = tail.actor_id) AS max_ts,
            tail.rowid AS max_rowid, tail.id AS tail_id
          FROM (VALUES ${values}) AS ids
          JOIN messages_meta tail ON tail.rowid = (
            SELECT MAX(rowid) FROM messages_meta WHERE actor_id = ids.column1
          )`;
}

export function buildColdCoverMissSql(placeholders: string): string {
  const values = placeholders.replaceAll('?', '(?)');
  return `SELECT
            tail.actor_id,
            (SELECT COUNT(*) FROM messages_meta WHERE actor_id = tail.actor_id) AS total,
            (SELECT COUNT(*) FROM messages_meta INDEXED BY idx_messages_actor_reqs WHERE actor_id = tail.actor_id AND ${VALID_ASSISTANT_REQ_WHERE_SQL}) AS reqs,
            (SELECT COUNT(*) FROM messages_meta WHERE actor_id = tail.actor_id AND kind = 'message') AS sent,
            (SELECT MIN(created_at) FROM messages_meta WHERE actor_id = tail.actor_id) AS started,
            (SELECT MAX(created_at) FROM messages_meta WHERE actor_id = tail.actor_id) AS max_ts,
            tail.rowid AS max_rowid,
            tail.id AS tail_id,
            (SELECT rowid FROM messages_meta WHERE actor_id = tail.actor_id AND kind = 'input' ORDER BY created_at ASC, rowid ASC LIMIT 1) AS in_rowid,
            (SELECT rowid FROM messages_meta WHERE actor_id = tail.actor_id AND kind = 'say' ORDER BY created_at ASC, rowid ASC LIMIT 1) AS say_rowid,
            (SELECT rowid FROM messages_meta INDEXED BY idx_messages_actor_created WHERE actor_id = tail.actor_id AND ${NON_FAILED_RETRY_MSG_SQL} ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_rowid
          FROM (VALUES ${values}) AS ids
          JOIN messages_meta tail ON tail.rowid = (
            SELECT MAX(rowid) FROM messages_meta WHERE actor_id = ids.column1
          )`;
}

export function getDbActorMsgState(db: DatabaseSync, sv: number): DbActorMsgCacheState {
  let state = actorMsgStateByDb.get(db);
  if (!state) {
    state = {
      sv: -1,
      hasFastCoverIndexes: null,
      globalMaxRowid: -1,
      globalCount: -1,
      globalTailId: '',
      globalVersion: '',
      kidsVersion: '',
      kidsCache: new Map(),
      bundles: new Map(),
    };
    actorMsgStateByDb.set(db, state);
  }
  if (state.sv !== sv) {
    state.sv = sv;
    state.hasFastCoverIndexes = null;
    state.kidsVersion = '';
    state.kidsCache.clear();
  }
  return state;
}

export function setBoundedCacheEntry(
  cache: Map<string, CachedActorMsgBundle>,
  actorId: string,
  entry: CachedActorMsgBundle,
): void {
  if (cache.has(actorId)) {
    cache.delete(actorId);
  } else if (cache.size >= MAX_ACTOR_MSG_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(actorId, entry);
}

// Rowids are shared by all actors. Seek within this actor even when ANALYZE
// ran before other actors started writing. Verify the old tail against rowid reuse.
function buildAppendMessagesSql(indexed: boolean): string {
  return `SELECT id, kind, role, created_at,
      CASE WHEN kind IN ('input', 'say') THEN summary END AS summary,
      CASE WHEN kind IN ('input', 'say') THEN meta END AS meta,
      CASE WHEN ${NON_FAILED_RETRY_MSG_SQL} THEN 1 ELSE 0 END AS valid
    FROM messages_meta${indexed ? ' INDEXED BY idx_messages_actor_rowid' : ''}
    WHERE actor_id = ? AND rowid > ? AND rowid <= ?
      AND (SELECT id FROM messages_meta WHERE rowid = ? AND actor_id = ?) = ?
    ORDER BY rowid LIMIT ?`;
}

export function extendMessageStats(
  db: DatabaseSync,
  actorId: string,
  cached: CachedActorMsgBundle,
  next: FingerprintSnapshot,
): CachedActorMsgBundle | undefined {
  const prev = cached.snapshot;
  const delta = next.cnt - prev.cnt;
  if (prev.maxRowid === null || next.maxRowid === null || prev.maxTs === null ||
      delta <= 0 || delta > MAX_ACTOR_APPEND_ROWS ||
      next.minTs !== prev.minTs || next.maxRowid <= prev.maxRowid) return;

  // Readers can open an older DB before the kernel creates the index.
  const stmt = getCachedPreparedStatement(db, buildAppendMessagesSql(true))
    ?? db.prepare(buildAppendMessagesSql(false));
  // One extra row detects deletions hidden by the net count increase.
  const rows = stmt.iterate(actorId, prev.maxRowid, next.maxRowid, prev.maxRowid, actorId, prev.tailId, delta + 1);

  const stats = { ...cached.stats };
  let { firstInput, lastMsg } = cached;
  let ts = prev.maxTs;
  let tailId = prev.tailId;
  for (const row of rows) {
    if (Number(row.created_at) < ts) return;
    stats.total++;
    tailId = String(row.id);
    ts = Number(row.created_at);
    if (row.kind === 'message') stats.sent++;
    if (!firstInput && (row.kind === 'input' || row.kind === 'say')) {
      firstInput = { summary: String(row.summary), meta: String(row.meta) };
    }
    if (row.valid) {
      if (row.role === 'assistant') stats.reqs++;
      lastMsg = { id: tailId, kind: String(row.kind), created_at: ts };
    }
  }
  if (stats.total !== next.cnt || tailId !== next.tailId || ts !== next.maxTs) return;
  return { snapshot: next, stats, firstInput, lastMsg };
}

export function resolveGlobalDirtyActors(
  db: DatabaseSync,
  state: DbActorMsgCacheState,
  versionKey: string,
): { mode: 'unchanged' } | { mode: 'append'; dirtyActors: Set<string> } | { mode: 'full' } {
  const wmStmt =
    getCachedPreparedStatement(db, `SELECT COALESCE(MAX(rowid), 0) AS max_rowid, COUNT(*) AS cnt FROM messages_meta`) ??
    db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS max_rowid, COUNT(*) AS cnt FROM messages_meta`);
  const wm = wmStmt.get() as { max_rowid?: number; cnt?: number } | undefined;
  const maxRowid = Number(wm?.max_rowid ?? 0);
  const cnt = Number(wm?.cnt ?? 0);
  const idByRowidSql = `SELECT id FROM messages_meta WHERE rowid = ?`;
  const stmtIdByRowid = getCachedPreparedStatement(db, idByRowidSql) ?? db.prepare(idByRowidSql);
  const tailId = maxRowid > 0 ? String((stmtIdByRowid.get(maxRowid) as { id?: string } | undefined)?.id ?? '') : '';

  const prevMax = state.globalMaxRowid;
  const prevCnt = state.globalCount;
  const prevTail = state.globalTailId;

  const updateGlobal = () => {
    state.globalMaxRowid = maxRowid;
    state.globalCount = cnt;
    state.globalTailId = tailId;
    state.globalVersion = versionKey;
  };

  if (prevMax < 0 || prevCnt < 0) {
    updateGlobal();
    return { mode: 'full' };
  }

  if (maxRowid === prevMax && cnt === prevCnt && tailId === prevTail) {
    updateGlobal();
    return { mode: 'unchanged' };
  }

  const netAdded = cnt - prevCnt;
  if (
    prevMax > 0 &&
    maxRowid > prevMax &&
    netAdded > 0 &&
    netAdded <= MAX_ACTOR_APPEND_ROWS
  ) {
    const prevRow = stmtIdByRowid.get(prevMax) as { id?: string } | undefined;
    if (prevRow && String(prevRow.id) === prevTail) {
      const rangeSql = `SELECT actor_id, COUNT(*) AS added FROM messages_meta WHERE rowid BETWEEN ? AND ? GROUP BY actor_id`;
      const stmtRange = getCachedPreparedStatement(db, rangeSql) ?? db.prepare(rangeSql);
      const rows = stmtRange.all(prevMax + 1, maxRowid) as unknown as Array<{ actor_id: string; added: number }>;
      let rangeSum = 0;
      const dirtyActors = new Set<string>();
      for (const r of rows) {
        rangeSum += Number(r.added);
        dirtyActors.add(r.actor_id);
      }
      if (rangeSum === netAdded) {
        updateGlobal();
        return { mode: 'append', dirtyActors };
      }
    }
  }

  updateGlobal();
  return { mode: 'full' };
}

export function applyCachedBundleToMaps(
  actorId: string,
  cached: CachedActorMsgBundle,
  msgStatsMap: Map<string, BatchedActorMsgStats>,
  firstInputMap: Map<string, BatchedActorFirstInput>,
  lastMsgMap: Map<string, BatchedActorLastMsg>,
): void {
  msgStatsMap.set(actorId, { ...cached.stats });
  if (cached.firstInput) firstInputMap.set(actorId, { ...cached.firstInput });
  if (cached.lastMsg) lastMsgMap.set(actorId, { ...cached.lastMsg });
}
