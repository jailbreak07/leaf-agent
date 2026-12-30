import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { escapeLikePattern } from '../../platform/src/index.ts';
import {
  InvalidCursorError,
  encodeActorCursor,
  parseActorCursor,
} from './actor-queries.ts';
import { queryActorObservationsBatch } from './actor-observation.ts';
import {
  forEachChunk,
  getCachedPreparedStatement,
  getTableIndexes,
  hasTable,
  hasTableColumn,
  prepareInboxQuery,
  readDbVersionSnapshot,
  sqlPlaceholders,
  withPinnedDbSchema,
} from './db.ts';
import { AgentRoundsReadOnlyQueries } from './gateway-rounds-ro.ts';
import { extractImChannel, PENDING_CHAT_INPUT_SQL } from './owner-inbox.ts';
import { CLOSED_ISSUE_SQL } from './issue-status.ts';
import {
  TERMINAL_ACTOR_STATUSES,
  firstLineTitle,
  mapRawSyncAction,
  safeParseJsonOrEmpty,
  type DecodedSyncAction,
  type RawSyncActionRow,
} from './record-helpers.ts';
import type { ReadOnlyStoreContext, RoActorRow } from './watermarks.ts';

function escapeLikeLiteral(raw: string): string {
  return raw.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export function buildLatestInboundByPrefixParams(
  channel: string,
  beforeSeq: number | null = null,
): [string, string, number | null, number | null] {
  const escaped = escapeLikeLiteral(channel.trim().toLowerCase());
  return [`im:${escaped}:%`, `im:%:${escaped}:%`, beforeSeq, beforeSeq];
}

/**
 * Single Source of Truth SQL for `AgentsReadOnlyQueries.getLatestInboundConversation`.
 * Seeks the `im:` ASCII prefix range (`'im:'` .. `'im;'`) via `idx_inbox_sender_created_seq_desc`
 * and matches both legacy 3-segment (`im:<channel>:%`) and connector-scoped 4-segment
 * (`im:<instance>:<channel>:%`) sender IDs safely with `ESCAPE '\'` (avoiding full-table `SCAN inbox`).
 */
export function buildLatestInboundByPrefixSql(hasSenderCreatedIndex = true): string {
  return `SELECT seq, sender_id, payload
FROM inbox${hasSenderCreatedIndex ? ' INDEXED BY idx_inbox_sender_created_seq_desc' : ''}
WHERE sender_id >= 'im:' AND sender_id < 'im;'
  AND (
    sender_id LIKE ? ESCAPE '\\'
    OR sender_id LIKE ? ESCAPE '\\'
  )
  AND (? IS NULL OR seq < ?)
ORDER BY seq DESC
LIMIT 16`;
}

export interface RoAgentListFilter {
  names?: string[];
  q?: string;
  status?: string;
  activeOnly?: boolean;
  excludeStatuses?: readonly string[];
  minUpdatedAt?: number;
  kind?: string;
  project?: string;
  after?: number;
  cursor?: string;
  limit?: number;
}

export interface RoPendingUserInboxRow {
  seq: number;
  targetActorId: string;
  senderId: string;
  kind: string;
  refId: string | null;
  payload: Record<string, unknown>;
  readUrgency: string;
  deliverAt: number;
  dedupKey: string | null;
  createdAt: number;
  ownerRequestResolvedAt?: number | null;
  ownerRequestResolvedReason?: string | null;
}

export interface RoUserInboxMetrics {
  pendingUserInboxCount: number;
  oldestPendingUserMsgAgeMs: number;
}

export interface RoLatestInboundRoute {
  channel: string;
  conversationId: string | null;
  seq: number;
}

export interface RoSyncPayload {
  seq: number;
  hasMore: boolean;
  actions: DecodedSyncAction[];
}

interface BatchedActorMsgStats {
  total: number;
  reqs: number;
  sent: number;
  started: number | null;
}

interface BatchedActorFirstInput {
  summary: string;
  meta: string;
}

interface BatchedActorLastMsg {
  id: string;
  kind: string;
  created_at: number;
}

interface BatchedActorKidsStats {
  kids: number;
  ended: number;
}

interface BatchedAgentsStats {
  msgStatsMap: Map<string, BatchedActorMsgStats>;
  firstInputMap: Map<string, BatchedActorFirstInput>;
  lastMsgMap: Map<string, BatchedActorLastMsg>;
  kidsStatsMap: Map<string, BatchedActorKidsStats>;
}

interface CachedActorMsgBundle {
  snapshot: FingerprintSnapshot;
  stats: BatchedActorMsgStats;
  firstInput?: BatchedActorFirstInput;
  lastMsg?: BatchedActorLastMsg;
  validatedVersion?: string;
}

interface FingerprintSnapshot {
  tailId: string;
  cnt: number;
  minTs: number | null;
  maxTs: number | null;
  maxRowid: number | null;
}

interface DbActorMsgCacheState {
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

const ID_CHUNK_SIZE = 500;
const PAIR_CHUNK_SIZE = 100;
const MAX_ACTOR_MSG_CACHE_ENTRIES = 2048;
const MAX_ACTOR_APPEND_ROWS = 512;

/**
 * Short-circuits JSON parsing so `json_valid(meta)` / `json_extract(meta, ...)` are ONLY
 * evaluated on rows that can carry failure/retry markers (`role = 'assistant'` or
 * `kind IN ('assistant', 'delegate', 'error')`), avoiding `meta` overflow page reads
 * on `input`/`say`/`note`/`message` rows even on cold cache misses.
 * Must stay in sync with partial index `idx_messages_actor_reqs` in `packages/kernel/src/store/migrations.ts`.
 */
const NON_FAILED_RETRY_META_GUARD_SQL =
  `COALESCE(json_valid(meta), 0) = 1 AND (json_extract(meta, '$.turnRetry') IS NOT NULL OR COALESCE(json_type(meta, '$.failed'), '') = 'true')`;

const NON_FAILED_RETRY_MSG_SQL =
  `kind != 'turn_interrupted' AND NOT ((role = 'assistant' OR kind IN ('assistant', 'delegate', 'error')) AND ${NON_FAILED_RETRY_META_GUARD_SQL})`;

const VALID_ASSISTANT_REQ_WHERE_SQL =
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

function buildColdCoverMissSql(placeholders: string): string {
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

function getDbActorMsgState(db: DatabaseSync, sv: number): DbActorMsgCacheState {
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

function setBoundedCacheEntry(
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

function extendMessageStats(
  db: DatabaseSync, actorId: string, cached: CachedActorMsgBundle, next: FingerprintSnapshot,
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

function resolveGlobalDirtyActors(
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

function applyCachedBundleToMaps(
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

/**
 * Batch-loads message stats, first input, last message, and child actor counts
 * for a page of actor IDs.
 */
export function batchLoadAgentStats(
  db: DatabaseSync,
  actorIds: readonly string[],
): BatchedAgentsStats {
  const msgStatsMap = new Map<string, BatchedActorMsgStats>();
  const firstInputMap = new Map<string, BatchedActorFirstInput>();
  const lastMsgMap = new Map<string, BatchedActorLastMsg>();
  const kidsStatsMap = new Map<string, BatchedActorKidsStats>();

  if (actorIds.length === 0) {
    return { msgStatsMap, firstInputMap, lastMsgMap, kidsStatsMap };
  }

  const uniqueActorIds = [...new Set(actorIds)];
  const requestedActorIds = new Set(uniqueActorIds);
  const inTx = Boolean((db as unknown as { isTransaction?: boolean }).isTransaction);
  const snap = !inTx ? readDbVersionSnapshot(db) : null;
  const versionKey = snap ? `${snap.dataVersion}:${snap.schemaVersion}:${snap.totalChanges}` : '';
  const state = getDbActorMsgState(db, snap?.schemaVersion ?? -1);
  const cache = state.bundles;

  // 1. Child actor counts (reused at identical DB snapshot version)
  const kidsMissIds: string[] = [];
  if (versionKey && state.kidsVersion === versionKey) {
    for (const id of uniqueActorIds) {
      if (state.kidsCache.has(id)) {
        const k = state.kidsCache.get(id);
        if (k) kidsStatsMap.set(id, { ...k });
      } else {
        kidsMissIds.push(id);
      }
    }
  } else {
    if (versionKey) {
      state.kidsCache.clear();
      state.kidsVersion = versionKey;
    }
    kidsMissIds.push(...uniqueActorIds);
  }

  forEachChunk(kidsMissIds, ID_CHUNK_SIZE, (chunk) => {
    const ph = sqlPlaceholders(chunk.length);
    const sql = `SELECT
                   parent_id,
                   COUNT(*) AS kids,
                   COALESCE(SUM(CASE WHEN status IN ('exited', 'closed', 'killed', 'stopped', 'done') THEN 1 ELSE 0 END), 0) AS ended
                 FROM actors
                 WHERE parent_id IN (${ph})
                 GROUP BY parent_id`;
    const stmt = getCachedPreparedStatement(db, sql) ?? db.prepare(sql);
    const kidsRows = stmt.all(...chunk) as unknown as Array<{
      parent_id: string;
      kids: number;
      ended: number;
    }>;
    const seenParents = new Set<string>();
    for (const r of kidsRows) {
      seenParents.add(r.parent_id);
      const val = { kids: Number(r.kids), ended: Number(r.ended) };
      kidsStatsMap.set(r.parent_id, val);
      if (versionKey && state.kidsCache.size < MAX_ACTOR_MSG_CACHE_ENTRIES) {
        state.kidsCache.set(r.parent_id, val);
      }
    }
    if (versionKey) {
      for (const id of chunk) {
        if (!seenParents.has(id) && state.kidsCache.size < MAX_ACTOR_MSG_CACHE_ENTRIES) {
          state.kidsCache.set(id, null);
        }
      }
    }
  });

  // 2. Partition requested actors into already-cached vs cold-miss (never run fingerprint SQL on cold misses!)
  const cachedCandidates: string[] = [];
  const missActorIds: string[] = [];
  for (const id of uniqueActorIds) {
    const entry = cache.get(id);
    if (!entry) {
      missActorIds.push(id);
    } else if (versionKey && entry.validatedVersion === versionKey) {
      applyCachedBundleToMaps(id, entry, msgStatsMap, firstInputMap, lastMsgMap);
    } else {
      cachedCandidates.push(id);
    }
  }

  let toFingerprintVerify = cachedCandidates;
  if (versionKey && cachedCandidates.length > 16) {
    const globalDelta = resolveGlobalDirtyActors(db, state, versionKey);
    if (globalDelta.mode === 'unchanged') {
      for (const id of cachedCandidates) {
        const entry = cache.get(id)!;
        entry.validatedVersion = versionKey;
        applyCachedBundleToMaps(id, entry, msgStatsMap, firstInputMap, lastMsgMap);
      }
      toFingerprintVerify = [];
    } else if (globalDelta.mode === 'append') {
      const dirty: string[] = [];
      for (const id of cachedCandidates) {
        if (globalDelta.dirtyActors.has(id)) {
          dirty.push(id);
        } else {
          const entry = cache.get(id)!;
          entry.validatedVersion = versionKey;
          applyCachedBundleToMaps(id, entry, msgStatsMap, firstInputMap, lastMsgMap);
        }
      }
      for (const actorId of globalDelta.dirtyActors) {
        if (!requestedActorIds.has(actorId)) cache.delete(actorId);
      }
      toFingerprintVerify = dirty;
    } else {
      for (const actorId of cache.keys()) {
        if (!requestedActorIds.has(actorId)) cache.delete(actorId);
      }
    }
  }

  const missSnapshots = new Map<string, FingerprintSnapshot>();
  forEachChunk(toFingerprintVerify, ID_CHUNK_SIZE, (chunk) => {
    const ph = sqlPlaceholders(chunk.length);
    const sql = buildAgentMessagesFingerprintSql(ph);
    const stmt = getCachedPreparedStatement(db, sql) ?? db.prepare(sql);
    const fpRows = stmt.all(...chunk) as unknown as Array<{
      actor_id: string;
      cnt: number;
      tail_id: string;
      min_ts: number | null;
      max_ts: number | null;
      max_rowid: number | null;
    }>;

    const seenInDb = new Set<string>();
    for (const r of fpRows) {
      seenInDb.add(r.actor_id);
      const cnt = Number(r.cnt);
      const minTs = r.min_ts !== null && r.min_ts !== undefined ? Number(r.min_ts) : null;
      const maxTs = r.max_ts !== null && r.max_ts !== undefined ? Number(r.max_ts) : null;
      const maxRowid = r.max_rowid !== null && r.max_rowid !== undefined ? Number(r.max_rowid) : null;
      const snapshot: FingerprintSnapshot = { cnt, minTs, maxTs, maxRowid, tailId: r.tail_id };
      let cached = cache.get(r.actor_id);
      const prev = cached?.snapshot;
      if (
        cached &&
        prev &&
        (prev.cnt !== cnt ||
          prev.minTs !== minTs ||
          prev.maxTs !== maxTs ||
          prev.maxRowid !== maxRowid ||
          prev.tailId !== snapshot.tailId)
      ) {
        cached = extendMessageStats(db, r.actor_id, cached, snapshot);
      }
      if (cached) {
        if (versionKey) cached.validatedVersion = versionKey;
        setBoundedCacheEntry(cache, r.actor_id, cached);
        applyCachedBundleToMaps(r.actor_id, cached, msgStatsMap, firstInputMap, lastMsgMap);
      } else {
        missActorIds.push(r.actor_id);
        missSnapshots.set(r.actor_id, snapshot);
      }
    }

    for (const actorId of chunk) {
      if (!seenInDb.has(actorId) && cache.has(actorId)) {
        cache.delete(actorId);
      }
    }
  });

  if (missActorIds.length === 0) {
    return { msgStatsMap, firstInputMap, lastMsgMap, kidsStatsMap };
  }

  if (state.hasFastCoverIndexes === null) {
    const idxSet = getTableIndexes(db, 'messages_meta');
    state.hasFastCoverIndexes =
      idxSet.has('idx_messages_actor_rowid') &&
      idxSet.has('idx_messages_actor_created') &&
      idxSet.has('idx_messages_actor_kind_created') &&
      idxSet.has('idx_messages_actor_reqs');
  }

  // 3A. Fast covering-index + edge-seek path (zero full-history messages_meta table page scans!)
  if (state.hasFastCoverIndexes) {
    try {
      interface ColdCoverRow {
        actor_id: string;
        total: number;
        reqs: number;
        sent: number;
        started: number | null;
        max_ts: number | null;
        max_rowid: number;
        tail_id: string;
        in_rowid: number | null;
        say_rowid: number | null;
        last_rowid: number | null;
      }
      const allCoverRows: ColdCoverRow[] = [];
      const firstRowids: number[] = [];
      const lastRowids: number[] = [];

      forEachChunk(missActorIds, ID_CHUNK_SIZE, (chunk) => {
        const sql = buildColdCoverMissSql(sqlPlaceholders(chunk.length));
        const stmt = getCachedPreparedStatement(db, sql) ?? db.prepare(sql);
        const rows = stmt.all(...chunk) as unknown as ColdCoverRow[];
        for (const r of rows) {
          allCoverRows.push(r);
          const inR = r.in_rowid !== null && r.in_rowid !== undefined ? Number(r.in_rowid) : null;
          const sayR = r.say_rowid !== null && r.say_rowid !== undefined ? Number(r.say_rowid) : null;
          if (inR !== null) firstRowids.push(inR);
          if (sayR !== null && sayR !== inR) firstRowids.push(sayR);
          if (r.last_rowid !== null && r.last_rowid !== undefined) {
            lastRowids.push(Number(r.last_rowid));
          }
        }
      });

      const firstRowByRowid = new Map<number, { created_at: number; summary: string; meta: string }>();
      forEachChunk(firstRowids, ID_CHUNK_SIZE, (chunk) => {
        const sql = `SELECT rowid, created_at, summary, meta FROM messages_meta WHERE rowid IN (${sqlPlaceholders(chunk.length)})`;
        const stmt = getCachedPreparedStatement(db, sql) ?? db.prepare(sql);
        const rows = stmt.all(...chunk) as unknown as Array<{
          rowid: number;
          created_at: number;
          summary: string;
          meta: string;
        }>;
        for (const r of rows) {
          firstRowByRowid.set(Number(r.rowid), {
            created_at: Number(r.created_at),
            summary: r.summary,
            meta: r.meta,
          });
        }
      });

      const lastRowByRowid = new Map<number, BatchedActorLastMsg>();
      forEachChunk(lastRowids, ID_CHUNK_SIZE, (chunk) => {
        const sql = `SELECT rowid, id, kind, created_at FROM messages_meta WHERE rowid IN (${sqlPlaceholders(chunk.length)})`;
        const stmt = getCachedPreparedStatement(db, sql) ?? db.prepare(sql);
        const rows = stmt.all(...chunk) as unknown as Array<{
          rowid: number;
          id: string;
          kind: string;
          created_at: number;
        }>;
        for (const r of rows) {
          lastRowByRowid.set(Number(r.rowid), {
            id: r.id,
            kind: r.kind,
            created_at: Number(r.created_at),
          });
        }
      });

      for (const r of allCoverRows) {
        const total = Number(r.total);
        const started = r.started !== null && r.started !== undefined ? Number(r.started) : null;
        const maxTs = r.max_ts !== null && r.max_ts !== undefined ? Number(r.max_ts) : null;
        const maxRowid = Number(r.max_rowid);
        const stats: BatchedActorMsgStats = {
          total,
          reqs: Number(r.reqs),
          sent: Number(r.sent),
          started,
        };
        msgStatsMap.set(r.actor_id, stats);

        const inR = r.in_rowid !== null && r.in_rowid !== undefined ? Number(r.in_rowid) : null;
        const sayR = r.say_rowid !== null && r.say_rowid !== undefined ? Number(r.say_rowid) : null;
        const inRow = inR !== null ? firstRowByRowid.get(inR) : undefined;
        const sayRow = sayR !== null ? firstRowByRowid.get(sayR) : undefined;
        let chosenFirst: { summary: string; meta: string } | undefined;
        let missingExpectedRow = (inR !== null && !inRow) || (sayR !== null && !sayRow);
        if (inRow && sayRow) {
          const cmp = inRow.created_at - sayRow.created_at || inR! - sayR!;
          const win = cmp <= 0 ? inRow : sayRow;
          chosenFirst = { summary: win.summary, meta: win.meta };
        } else if (inRow) {
          chosenFirst = { summary: inRow.summary, meta: inRow.meta };
        } else if (sayRow) {
          chosenFirst = { summary: sayRow.summary, meta: sayRow.meta };
        }
        if (chosenFirst) firstInputMap.set(r.actor_id, chosenFirst);

        const lastR = r.last_rowid !== null && r.last_rowid !== undefined ? Number(r.last_rowid) : null;
        const chosenLast = lastR !== null ? lastRowByRowid.get(lastR) : undefined;
        if (lastR !== null && !chosenLast) missingExpectedRow = true;
        if (chosenLast) lastMsgMap.set(r.actor_id, chosenLast);

        const prevSnap = missSnapshots.get(r.actor_id);
        if (
          missingExpectedRow ||
          (prevSnap &&
            (prevSnap.cnt !== total ||
              prevSnap.minTs !== started ||
              prevSnap.maxTs !== maxTs ||
              prevSnap.maxRowid !== maxRowid ||
              prevSnap.tailId !== r.tail_id))
        ) {
          continue;
        }
        setBoundedCacheEntry(cache, r.actor_id, {
          snapshot: { cnt: total, minTs: started, maxTs, maxRowid, tailId: r.tail_id },
          stats: { ...stats },
          ...(chosenFirst ? { firstInput: { ...chosenFirst } } : {}),
          ...(chosenLast ? { lastMsg: { ...chosenLast } } : {}),
          ...(versionKey ? { validatedVersion: versionKey } : {}),
        });
      }

      if (versionKey && state.globalMaxRowid < 0) {
        resolveGlobalDirtyActors(db, state, versionKey);
      }
      return { msgStatsMap, firstInputMap, lastMsgMap, kidsStatsMap };
    } catch {
      // Index may have been dropped on a live test handle; fall through to unhinted aggregation.
      state.hasFastCoverIndexes = false;
    }
  }

  // 3B. Fallback path for pre-migration / minimal-fixture schemas lacking covering indexes
  forEachChunk(
    missActorIds.filter((id) => !missSnapshots.has(id)),
    ID_CHUNK_SIZE,
    (chunk) => {
      const fpRows = db
        .prepare(buildAgentMessagesFingerprintSql(sqlPlaceholders(chunk.length)))
        .all(...chunk) as unknown as Array<{
        actor_id: string;
        cnt: number;
        tail_id: string;
        min_ts: number | null;
        max_ts: number | null;
        max_rowid: number | null;
      }>;
      for (const r of fpRows) {
        missSnapshots.set(r.actor_id, {
          cnt: Number(r.cnt),
          minTs: r.min_ts !== null && r.min_ts !== undefined ? Number(r.min_ts) : null,
          maxTs: r.max_ts !== null && r.max_ts !== undefined ? Number(r.max_ts) : null,
          maxRowid: r.max_rowid !== null && r.max_rowid !== undefined ? Number(r.max_rowid) : null,
          tailId: r.tail_id,
        });
      }
    },
  );

  const firstInputPairs: Array<{ actorId: string; ts: number }> = [];
  const lastMsgPairs: Array<{ actorId: string; ts: number }> = [];
  const missObserved = new Map<
    string,
    { cnt: number; minTs: number | null; maxTs: number | null; maxRowid: number | null }
  >();

  for (let i = 0; i < missActorIds.length; i += ID_CHUNK_SIZE) {
    const chunk = missActorIds.slice(i, i + ID_CHUNK_SIZE);
    const ph = sqlPlaceholders(chunk.length);

    const statsRows = db
      .prepare(
        `SELECT
           actor_id,
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN role = 'assistant' AND ${NON_FAILED_RETRY_MSG_SQL} THEN 1 ELSE 0 END), 0) AS reqs,
           COALESCE(SUM(CASE WHEN kind = 'message' THEN 1 ELSE 0 END), 0) AS sent,
           MIN(created_at) AS started,
           MAX(created_at) AS max_ts,
           MAX(rowid) AS max_rowid,
           MAX(CASE WHEN ${NON_FAILED_RETRY_MSG_SQL} THEN created_at END) AS last_ts,
           MIN(CASE WHEN kind IN ('input', 'say') THEN created_at END) AS first_input_ts
         FROM messages_meta
         WHERE actor_id IN (${ph})
         GROUP BY actor_id`,
      )
      .all(...chunk) as unknown as Array<{
      actor_id: string;
      total: number;
      reqs: number;
      sent: number;
      started: number | null;
      max_ts: number | null;
      max_rowid: number | null;
      last_ts: number | null;
      first_input_ts: number | null;
    }>;

    for (const r of statsRows) {
      const total = Number(r.total);
      const started = r.started !== null && r.started !== undefined ? Number(r.started) : null;
      const maxTs = r.max_ts !== null && r.max_ts !== undefined ? Number(r.max_ts) : null;
      const maxRowid = r.max_rowid !== null && r.max_rowid !== undefined ? Number(r.max_rowid) : null;
      missObserved.set(r.actor_id, { cnt: total, minTs: started, maxTs, maxRowid });
      msgStatsMap.set(r.actor_id, {
        total,
        reqs: Number(r.reqs),
        sent: Number(r.sent),
        started,
      });
      if (r.first_input_ts !== null && r.first_input_ts !== undefined) {
        firstInputPairs.push({ actorId: r.actor_id, ts: Number(r.first_input_ts) });
      }
      if (r.last_ts !== null && r.last_ts !== undefined) {
        lastMsgPairs.push({ actorId: r.actor_id, ts: Number(r.last_ts) });
      }
    }
  }

  const forEachActorTsChunk = <TRow>(
    pairs: readonly { actorId: string; ts: number }[],
    buildSql: (cond: string) => string,
    onRow: (row: TRow) => void,
  ): void => {
    for (let i = 0; i < pairs.length; i += PAIR_CHUNK_SIZE) {
      const chunk = pairs.slice(i, i + PAIR_CHUNK_SIZE);
      const cond = chunk.map(() => '(actor_id = ? AND created_at = ?)').join(' OR ');
      const params: (string | number)[] = [];
      for (const p of chunk) params.push(p.actorId, p.ts);
      const rows = db.prepare(buildSql(cond)).all(...params) as unknown as TRow[];
      for (const r of rows) onRow(r);
    }
  };

  forEachActorTsChunk<{ actor_id: string; summary: string; meta: string }>(
    firstInputPairs,
    (cond) =>
      `SELECT actor_id, summary, meta
       FROM messages_meta
       WHERE (${cond}) AND kind IN ('input', 'say')
       ORDER BY rowid ASC`,
    (r) => {
      if (!firstInputMap.has(r.actor_id)) {
        firstInputMap.set(r.actor_id, { summary: r.summary, meta: r.meta });
      }
    },
  );

  forEachActorTsChunk<{ actor_id: string; id: string; kind: string; created_at: number }>(
    lastMsgPairs,
    (cond) =>
      `SELECT actor_id, id, kind, created_at
       FROM messages_meta
       WHERE (${cond}) AND ${NON_FAILED_RETRY_MSG_SQL}
       ORDER BY rowid DESC`,
    (r) => {
      if (!lastMsgMap.has(r.actor_id)) {
        lastMsgMap.set(r.actor_id, {
          id: r.id,
          kind: r.kind,
          created_at: Number(r.created_at),
        });
      }
    },
  );

  for (const actorId of missActorIds) {
    const stats = msgStatsMap.get(actorId);
    const snapEntry = missSnapshots.get(actorId);
    const obs = missObserved.get(actorId);
    if (
      !stats ||
      !snapEntry ||
      !obs ||
      obs.cnt !== snapEntry.cnt ||
      obs.minTs !== snapEntry.minTs ||
      obs.maxTs !== snapEntry.maxTs ||
      obs.maxRowid !== snapEntry.maxRowid
    ) {
      continue;
    }
    const firstInput = firstInputMap.get(actorId);
    const lastMsg = lastMsgMap.get(actorId);
    setBoundedCacheEntry(cache, actorId, {
      snapshot: snapEntry,
      stats: { ...stats },
      ...(firstInput ? { firstInput: { ...firstInput } } : {}),
      ...(lastMsg ? { lastMsg: { ...lastMsg } } : {}),
      ...(versionKey ? { validatedVersion: versionKey } : {}),
    });
  }

  return { msgStatsMap, firstInputMap, lastMsgMap, kidsStatsMap };
}

const SUBTREE_ID_CHUNK_SIZE = 400;
const MAX_SUBTREE_EXPAND_NODES = 1000;
const SUBTREE_CACHE_MAX_ENTRIES = 2048;
const FAILED_ACTOR_STATUSES = new Set(['failed', 'error', 'crashed']);

interface ActorSubtreeAggregate {
  spent: number;
  subtreeSpent: number;
  unknown: number;
  subtreeUnknown: number;
  subtreeFailed: number;
}

interface SubtreeTargetActor {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly spent_cents: number;
}

interface SubtreeMetricsDbCache {
  versionKey: string;
  byKey: Map<string, ActorSubtreeAggregate>;
}

const subtreeMetricsCacheByDb = new WeakMap<DatabaseSync, SubtreeMetricsDbCache>();

function getSubtreeMetricsDbCache(
  db: DatabaseSync,
  versionKey: string | null,
): Map<string, ActorSubtreeAggregate> | null {
  if (!versionKey) return null;
  let state = subtreeMetricsCacheByDb.get(db);
  if (!state || state.versionKey !== versionKey) {
    state = { versionKey, byKey: new Map() };
    subtreeMetricsCacheByDb.set(db, state);
  }
  return state.byKey;
}

function loadSubtreeAgentMetrics(
  db: DatabaseSync,
  targetActors: readonly SubtreeTargetActor[],
  opts: { expandRootSubtree?: boolean } = {},
): Map<string, ActorSubtreeAggregate> {
  const result = new Map<string, ActorSubtreeAggregate>();
  if (targetActors.length === 0) return result;

  const expandRootSubtree = opts.expandRootSubtree === true;
  const dbSnap = db.isTransaction ? null : readDbVersionSnapshot(db);
  const versionKey = dbSnap ? `${dbSnap.dataVersion}:${dbSnap.schemaVersion}:${dbSnap.totalChanges}` : null;
  const cache = getSubtreeMetricsDbCache(db, versionKey);

  const missingTargets: SubtreeTargetActor[] = [];
  for (const target of targetActors) {
    const shouldExpand = expandRootSubtree || target.kind !== 'root';
    const cacheKey = `${target.id}\0${shouldExpand ? '1' : '0'}`;
    const cached = cache?.get(cacheKey);
    if (cached) {
      result.set(target.id, cached);
    } else {
      missingTargets.push(target);
    }
  }
  if (missingTargets.length === 0) return result;

  interface MinimalActorNode {
    id: string;
    parent_id: string | null;
    status: string;
    spent_cents: number;
  }

  const nodeById = new Map<string, MinimalActorNode>();
  const childrenByParent = new Map<string, string[]>();
  const reachable = new Set<string>();
  let frontier: string[] = [];

  for (const target of missingTargets) {
    const id = String(target.id);
    if (!nodeById.has(id)) {
      nodeById.set(id, {
        id,
        parent_id: null,
        status: typeof target.status === 'string' ? target.status : '',
        spent_cents: Number.isFinite(Number(target.spent_cents)) ? Number(target.spent_cents) : 0,
      });
    }
    if (!reachable.has(id)) {
      reachable.add(id);
    }
    if (expandRootSubtree || target.kind !== 'root') {
      frontier.push(id);
    }
  }

  // Indexed BFS descendant expansion (`idx_actors_parent`) scoped strictly to non-root
  // actors on the requested page, avoiding loading 5,000+ historical descendants of `root`.
  const expandedParents = new Set<string>();
  while (frontier.length > 0 && reachable.size < MAX_SUBTREE_EXPAND_NODES) {
    const batchParents: string[] = [];
    for (const pid of frontier) {
      if (!expandedParents.has(pid)) {
        expandedParents.add(pid);
        batchParents.push(pid);
      }
    }
    frontier = [];
    if (batchParents.length === 0) break;

    forEachChunk(batchParents, SUBTREE_ID_CHUNK_SIZE, (chunk) => {
      if (reachable.size >= MAX_SUBTREE_EXPAND_NODES) return;
      const ph = sqlPlaceholders(chunk.length);
      const childSql = `SELECT id, parent_id, status, spent_cents FROM actors WHERE parent_id IN (${ph})`;
      const childStmt = getCachedPreparedStatement(db, childSql) ?? db.prepare(childSql);
      const childRows = childStmt.all(...chunk) as unknown as MinimalActorNode[];
      for (const n of childRows) {
        const childId = String(n.id);
        const parentId =
          typeof n.parent_id === 'string' && n.parent_id.trim().length > 0 ? n.parent_id.trim() : null;
        if (parentId) {
          let list = childrenByParent.get(parentId);
          if (!list) {
            list = [];
            childrenByParent.set(parentId, list);
          }
          if (!list.includes(childId)) list.push(childId);
        }
        if (!nodeById.has(childId)) {
          nodeById.set(childId, {
            id: childId,
            parent_id: parentId,
            status: typeof n.status === 'string' ? n.status : '',
            spent_cents: Number.isFinite(Number(n.spent_cents)) ? Number(n.spent_cents) : 0,
          });
        }
        if (!reachable.has(childId)) {
          if (reachable.size >= MAX_SUBTREE_EXPAND_NODES) break;
          reachable.add(childId);
          frontier.push(childId);
        }
      }
    });
  }

  const reachableIds = [...reachable];
  const remainderByActor = new Map<string, number>();
  const unknownByActor = new Map<string, number>();
  const failedAttemptsByActor = new Map<string, number>();

  if (reachableIds.length > 0 && hasTable(db, 'api_spend')) {
    try {
      forEachChunk(reachableIds, SUBTREE_ID_CHUNK_SIZE, (chunk) => {
        const values = chunk.map(() => '(?)').join(', ');
        const remSql = `SELECT a.actor_id, a.remainder
          FROM (VALUES ${values}) AS ids
          JOIN api_spend a ON a.rowid = (
            SELECT MAX(rowid) FROM api_spend WHERE actor_id = ids.column1
          )`;
        const remStmt = getCachedPreparedStatement(db, remSql) ?? db.prepare(remSql);
        const remRows = remStmt.all(...chunk) as Array<{ actor_id: string; remainder: number }>;
        for (const r of remRows) {
          const rem = Number(r.remainder);
          if (Number.isFinite(rem)) {
            remainderByActor.set(String(r.actor_id), Math.trunc(rem));
          }
        }

        const ph = sqlPlaceholders(chunk.length);
        const unkSql = `SELECT actor_id, COUNT(*) AS cnt
          FROM api_spend
          WHERE actor_id IN (${ph})
            AND meta IS NOT NULL
            AND instr(meta, 'pricingUnknown') > 0
            AND json_valid(meta) = 1
            AND json_extract(meta, '$.pricingUnknown') IN (1, 'true')
          GROUP BY actor_id`;
        const unkStmt = getCachedPreparedStatement(db, unkSql) ?? db.prepare(unkSql);
        const unkRows = unkStmt.all(...chunk) as Array<{ actor_id: string; cnt: number }>;
        for (const r of unkRows) {
          unknownByActor.set(String(r.actor_id), Number(r.cnt ?? 0));
        }
      });
    } catch {
      // Older or minimal DB lacking api_spend columns
    }
  }

  if (reachableIds.length > 0 && hasTable(db, 'turn_attempts')) {
    try {
      forEachChunk(reachableIds, SUBTREE_ID_CHUNK_SIZE, (chunk) => {
        const ph = sqlPlaceholders(chunk.length);
        const failSql = `SELECT actor_id, COUNT(*) AS cnt
          FROM turn_attempts
          WHERE actor_id IN (${ph})
            AND status IN ('failed', 'exhausted')
          GROUP BY actor_id`;
        const failStmt = getCachedPreparedStatement(db, failSql) ?? db.prepare(failSql);
        const failRows = failStmt.all(...chunk) as Array<{ actor_id: string; cnt: number }>;
        for (const r of failRows) {
          failedAttemptsByActor.set(String(r.actor_id), Number(r.cnt ?? 0));
        }
      });
    } catch {
      // Older or minimal DB lacking turn_attempts
    }
  }

  interface RawSubtreeTotals {
    ownMicrocents: number;
    subtreeMicrocents: number;
    ownUnknown: number;
    subtreeUnknown: number;
    subtreeFailed: number;
  }

  const memo = new Map<string, RawSubtreeTotals>();
  const visiting = new Set<string>();

  const computeTotals = (actorId: string, includeChildren: boolean): RawSubtreeTotals => {
    const memoKey = `${actorId}\0${includeChildren ? '1' : '0'}`;
    const cached = memo.get(memoKey);
    if (cached) return cached;
    if (visiting.has(actorId)) {
      return { ownMicrocents: 0, subtreeMicrocents: 0, ownUnknown: 0, subtreeUnknown: 0, subtreeFailed: 0 };
    }
    visiting.add(actorId);
    const node = nodeById.get(actorId);
    const baseCents = node ? Math.round(node.spent_cents) : 0;
    const rem = remainderByActor.get(actorId) ?? 0;
    const ownMicrocents = Math.max(0, baseCents * 1_000_000 + rem);
    const ownUnknown = unknownByActor.get(actorId) ?? 0;
    const isFailedStatus = node ? FAILED_ACTOR_STATUSES.has(node.status.trim().toLowerCase()) : false;
    const ownFailed = Math.max(isFailedStatus ? 1 : 0, failedAttemptsByActor.get(actorId) ?? 0);

    let subtreeMicrocents = ownMicrocents;
    let subtreeUnknown = ownUnknown;
    let subtreeFailed = ownFailed;

    if (includeChildren) {
      const kids = childrenByParent.get(actorId);
      if (kids) {
        for (const childId of kids) {
          if (visiting.has(childId)) continue;
          const childTotals = computeTotals(childId, true);
          subtreeMicrocents += childTotals.subtreeMicrocents;
          subtreeUnknown += childTotals.subtreeUnknown;
          subtreeFailed += childTotals.subtreeFailed;
        }
      }
    }

    visiting.delete(actorId);
    const totals: RawSubtreeTotals = {
      ownMicrocents,
      subtreeMicrocents,
      ownUnknown,
      subtreeUnknown,
      subtreeFailed,
    };
    memo.set(memoKey, totals);
    return totals;
  };

  for (const target of missingTargets) {
    const shouldExpand = expandRootSubtree || target.kind !== 'root';
    const totals = computeTotals(target.id, shouldExpand);
    const agg: ActorSubtreeAggregate = {
      spent: totals.ownMicrocents / 1e8,
      subtreeSpent: totals.subtreeMicrocents / 1e8,
      unknown: totals.ownUnknown,
      subtreeUnknown: totals.subtreeUnknown,
      subtreeFailed: totals.subtreeFailed,
    };
    result.set(target.id, agg);
    if (cache) {
      const cacheKey = `${target.id}\0${shouldExpand ? '1' : '0'}`;
      if (cache.size >= SUBTREE_CACHE_MAX_ENTRIES && !cache.has(cacheKey)) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(cacheKey, agg);
    }
  }

  return result;
}

export class AgentsReadOnlyQueries {
  private readonly ctx: ReadOnlyStoreContext;
  private rounds: AgentRoundsReadOnlyQueries | null = null;
  private readonly stmtSyncSince: StatementSync;
  private readonly stmtCountActors: StatementSync;
  private readonly stmtCountOpenIssues: StatementSync;
  private readonly stmtPendingUserInbox: StatementSync;
  private readonly stmtUserInboxMetrics: StatementSync;
  private readonly stmtLatestInboundByPrefix: StatementSync;
  private readonly stmtLatestInboundImGlobal: StatementSync;
  private readonly stmtLatestInboundImByRef: StatementSync;

  constructor(ctx: ReadOnlyStoreContext) {
    this.ctx = ctx;
    this.stmtSyncSince = ctx.db.prepare(
      `SELECT seq, ts, entity_type, entity_id, op, payload
       FROM sync_actions
       WHERE seq > ?
       ORDER BY seq ASC
       LIMIT ?`,
    );
    this.stmtCountActors = ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM actors`);
    this.stmtCountOpenIssues = ctx.db.prepare(
      `SELECT COUNT(*) AS cnt FROM issues WHERE status NOT IN ${CLOSED_ISSUE_SQL}`,
    );
    const hasOwnerRequestsTable = hasTable(ctx.db, 'owner_requests');
    const deliveryReadyClause = ctx.hasInboxDeliveredAt
      ? '(ib.deliver_at <= ib.created_at OR ib.delivered_at IS NOT NULL)'
      : 'ib.deliver_at <= ib.created_at';
    const pendingOutbound = `ib.target_actor_id = 'user' AND ib.drained_at IS NULL AND ib.deliver_at <= ?
      AND ${deliveryReadyClause}`;
    this.stmtPendingUserInbox = ctx.db.prepare(
      hasOwnerRequestsTable
        ? `SELECT ib.seq, ib.target_actor_id, ib.sender_id, ib.kind, ib.ref_id, ib.payload, ib.read_urgency, ib.deliver_at, ib.dedup_key, ib.created_at,
                  r.resolved_at AS owner_request_resolved_at, r.resolved_reason AS owner_request_resolved_reason
           FROM inbox ib
           LEFT JOIN owner_requests r ON r.inbox_seq = ib.seq
           WHERE ${pendingOutbound} AND ib.seq > ?
           ORDER BY ib.seq ASC
           LIMIT ?`
        : `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, created_at,
                  NULL AS owner_request_resolved_at, NULL AS owner_request_resolved_reason
           FROM inbox ib
           WHERE ${pendingOutbound} AND seq > ?
           ORDER BY seq ASC
           LIMIT ?`,
    );
    this.stmtUserInboxMetrics = ctx.db.prepare(
      `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest_created_at
       FROM inbox ib
       WHERE ${pendingOutbound}`,
    );
    const inboxIndexNames = getTableIndexes(ctx.db, 'inbox');
    const hasSenderCreatedIndex = inboxIndexNames.has('idx_inbox_sender_created_seq_desc');
    this.stmtLatestInboundByPrefix = prepareInboxQuery(ctx.db,
      buildLatestInboundByPrefixSql(hasSenderCreatedIndex),
    );
    this.stmtLatestInboundImGlobal = prepareInboxQuery(
      ctx.db,
      `SELECT seq, sender_id, payload
       FROM inbox${hasSenderCreatedIndex ? ' INDEXED BY idx_inbox_sender_created_seq_desc' : ''}
       WHERE sender_id >= 'im:' AND sender_id < 'im;' AND (? IS NULL OR seq <= ?)
       ORDER BY seq DESC
       LIMIT 16`,
    );
    this.stmtLatestInboundImByRef = prepareInboxQuery(
      ctx.db,
      `SELECT seq, sender_id, payload
       FROM inbox
       WHERE ref_id = ? AND sender_id >= 'im:' AND sender_id < 'im;' AND (? IS NULL OR seq <= ?)
       ORDER BY seq DESC
       LIMIT 16`,
    );
  }

  getSync(since = 0, limit = 500): RoSyncPayload {
    const safeSince = Number.isFinite(since) && since >= 0 ? Math.floor(since) : 0;
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 2000));
    const rows = this.stmtSyncSince.all(safeSince, safeLimit + 1) as unknown as RawSyncActionRow[];
    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    const actions = slice.map(mapRawSyncAction);
    // A separate MAX(seq) after an empty page could skip an action committed after the SELECT.
    const seq = actions.at(-1)?.seq ?? safeSince;

    return { seq, hasMore, actions };
  }

  // Desktop quit and panic need a live, stable page even on a cold message cache.
  listActiveActors(filter: RoAgentListFilter = {}) {
    const { rows, ...page } = this.listActorRows<Pick<RoActorRow, 'id' | 'kind' | 'status'> & { hasQueuedInput: number }>(
      { ...filter, activeOnly: true }, 'id, kind, status',
    );
    return { agents: rows.map(({ id, kind, status, hasQueuedInput }) => ({ id, kind, status, hasQueuedInput })), ...page };
  }

  private listActorRows<T>(filter: RoAgentListFilter, columns: string) {
    const rawLimit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) ? Math.floor(filter.limit) : 100;
    const limit = Math.max(1, Math.min(rawLimit, 1000));
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.names && filter.names.length > 0) {
      const ph = sqlPlaceholders(filter.names.length);
      where.push(`(id IN (${ph}) OR name IN (${ph}))`);
      params.push(...filter.names, ...filter.names);
    }
    // Emergency stop must find queued conversations before a runner acquires them.
    // Keep the actual actor status intact so quit/busy counts still exclude idle actors.
    const queued = `EXISTS (SELECT 1 FROM inbox WHERE target_actor_id = actors.id AND ${PENDING_CHAT_INPUT_SQL})`;
    const now = Date.now();
    if (filter.activeOnly) {
      where.push(`(lower(trim(status)) IN ('running', 'busy', 'working', 'thinking', 'in_progress', 'waiting')
        OR (status = 'idle' AND ${queued}))`);
      params.push(now);
    }
    if (filter.status) { where.push(`status = ?`); params.push(filter.status); }
    if (filter.excludeStatuses && filter.excludeStatuses.length > 0) {
      where.push(`status NOT IN (${sqlPlaceholders(filter.excludeStatuses.length)})`);
      params.push(...filter.excludeStatuses);
    }
    if (filter.minUpdatedAt !== undefined && Number.isFinite(filter.minUpdatedAt)) {
      where.push(`updated_at >= ?`);
      params.push(Math.floor(filter.minUpdatedAt));
    }
    if (filter.kind) { where.push(`kind = ?`); params.push(filter.kind); }
    if (filter.project) { where.push(`project_id = ?`); params.push(filter.project); }
    if (filter.q && filter.q.trim()) {
      const pat = escapeLikePattern(filter.q.trim());
      where.push(`(id LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')`);
      params.push(pat, pat);
    }
    const baseWhereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(
      (this.ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM actors ${baseWhereSql}`).get(...params) as { cnt: number })?.cnt ?? 0,
    );
    const parsed = parseActorCursor(filter.cursor);
    if (!parsed.ok) throw new InvalidCursorError();
    const parsedCursor = parsed.value;
    // Active actors can change updated_at between pages. Keep their cursor stable.
    const wantsRowidOrder = filter.activeOnly || filter.status === 'exited' || (filter.after !== undefined && Number.isFinite(filter.after));
    if (parsedCursor && wantsRowidOrder && parsedCursor.updatedAt !== undefined) throw new InvalidCursorError();
    const useRowidOrder = wantsRowidOrder || (parsedCursor !== null && parsedCursor.updatedAt === undefined);
    if (parsedCursor) {
      if (parsedCursor.updatedAt !== undefined) {
        where.push(`(updated_at < ? OR (updated_at = ? AND rowid < ?))`);
        params.push(parsedCursor.updatedAt, parsedCursor.updatedAt, parsedCursor.rowid);
      } else {
        where.push(`rowid < ?`);
        params.push(parsedCursor.rowid);
      }
    } else if (filter.after !== undefined && Number.isFinite(filter.after)) {
      where.push(`rowid < ?`);
      params.push(Math.floor(filter.after));
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const orderSql = useRowidOrder ? 'ORDER BY rowid DESC' : 'ORDER BY updated_at DESC, rowid DESC';
    const queueColumn = filter.activeOnly ? `, ${queued} AS hasQueuedInput` : '';
    const rows = this.ctx.db
      .prepare(`SELECT rowid, ${columns}${queueColumn} FROM actors ${whereSql} ${orderSql} LIMIT ?`)
      .all(...(filter.activeOnly ? [now] : []), ...params, limit + 1) as unknown as Array<T & { rowid: number; updated_at?: number }>;
    const more = rows.length > limit;
    const slice = more ? rows.slice(0, limit) : rows;
    const last = more && slice.length > 0 ? slice[slice.length - 1] : undefined;
    const nextAfter = last && useRowidOrder ? Number(last.rowid) : undefined;
    const nextCursor = last
      ? useRowidOrder
        ? String(Number(last.rowid))
        : encodeActorCursor(Number(last.updated_at), Number(last.rowid))
      : null;
    return { rows: slice, more, ...(nextAfter !== undefined ? { nextAfter } : {}), nextCursor, total };
  }

  private enrichAgentRows(
    slice: Array<RoActorRow & { rowid: number; context_generation?: number; workspace_json?: string | null }>,
  ): Array<RoActorRow & Record<string, unknown>> {
    if (slice.length === 0) return [];
    const rootId = this.ctx.getRootActorId();
    const actorIds = slice.map((r) => r.id);
    const { msgStatsMap, firstInputMap, lastMsgMap, kidsStatsMap } = batchLoadAgentStats(
      this.ctx.db,
      actorIds,
    );
    const subtreeMap = loadSubtreeAgentMetrics(this.ctx.db, slice, { expandRootSubtree: false });
    const obsMap = queryActorObservationsBatch(
      this.ctx.db,
      slice as unknown as Array<Record<string, unknown>>,
      {
        compactAtOpts: { dbPath: this.ctx.dbPath },
        probeGitStatus: false,
      },
    );

    return slice.map((row, idx) => {
      const msgStats = msgStatsMap.get(row.id);
      const firstInput = firstInputMap.get(row.id);
      const lastMsg = lastMsgMap.get(row.id);
      const kidsStats = kidsStatsMap.get(row.id);
      const subtree = subtreeMap.get(row.id);
      const obs = obsMap.get(row.id);

      let fullGoal = '';
      if (firstInput) {
        const meta = safeParseJsonOrEmpty(firstInput.meta) as Record<string, unknown>;
        fullGoal = (
          typeof meta.content === 'string' && meta.content.length > 0
            ? meta.content
            : firstInput.summary
        ).trim();
      }
      if (!fullGoal) fullGoal = row.name;
      const goalCut = fullGoal.length > 320;
      const goal = goalCut ? `${fullGoal.slice(0, 319)}…` : fullGoal;
      const title = firstLineTitle(fullGoal, 48) || row.name;
      const spent = subtree ? subtree.spent : Number(row.spent_cents) / 100;
      const updatedAt = Number(row.updated_at);
      const started =
        msgStats?.started !== null && msgStats?.started !== undefined
          ? Number(msgStats.started)
          : updatedAt;
      const isTerminal = TERMINAL_ACTOR_STATUSES.has(row.status);
      const idNumMatch = /(\d+)$/.exec(row.id);
      const n = idNumMatch ? Number.parseInt(idNumMatch[1]!, 10) : idx + 1;
      const seq = Number(row.rowid);

      const {
        rowid: _rowid,
        context_generation: _contextGen,
        workspace_json: _workspaceJson,
        ...baseActor
      } = row;
      return {
        ...baseActor,
        issueId: row.issue_id ?? null,
        parent: row.parent_id ?? null,
        mode: row.kind === 'root' ? 'root' : 'spawn',
        hidden: false,
        spent,
        subtreeSpent: subtree ? subtree.subtreeSpent : spent,
        unknown: subtree ? subtree.unknown : 0,
        subtreeUnknown: subtree ? subtree.subtreeUnknown : 0,
        subtreeFailed: subtree ? subtree.subtreeFailed : 0,
        requests: Number(msgStats?.reqs ?? 0),
        since: updatedAt,
        started,
        sent: Number(msgStats?.sent ?? 0),
        stoppedBy: isTerminal ? (row.parent_id ?? rootId) : null,
        goal,
        goalCut,
        title,
        final: {
          name: lastMsg?.id ?? '',
          at: lastMsg ? Number(lastMsg.created_at) : updatedAt,
          kind: lastMsg?.kind ?? 'message',
          end: isTerminal,
        },
        kids: Number(kidsStats?.kids ?? 0),
        ended: Number(kidsStats?.ended ?? 0),
        n,
        seq,
        ...(obs ? { liveness: obs.liveness, context: obs.context } : {}),
      };
    });
  }

  private resolveEnrichedActorSelectCols(): string {
    const baseCols = this.ctx.resolveActorSelectCols();
    const extra: string[] = [];
    if (hasTableColumn(this.ctx.db, 'actors', 'context_generation')) {
      extra.push('context_generation');
    }
    if (hasTableColumn(this.ctx.db, 'actors', 'workspace_json')) {
      extra.push('workspace_json');
    }
    return extra.length > 0 ? `${baseCols}, ${extra.join(', ')}` : baseCols;
  }

  getAgent(id: string): RoActorRow | null {
    return this.ctx.getActorRow(id);
  }

  listAgentRounds(agentId: string, limit: number = 50) {
    this.rounds ??= new AgentRoundsReadOnlyQueries(this.ctx);
    return this.rounds.listAgentRounds(agentId, limit);
  }

  getAgentDetail(actorId: string): (RoActorRow & Record<string, unknown>) | null {
    return withPinnedDbSchema(this.ctx.db, () => {
      const cleanId = typeof actorId === 'string' ? actorId.trim() : '';
      if (!cleanId) return null;
      const cols = this.resolveEnrichedActorSelectCols();
      const row = this.ctx.db
        .prepare(`SELECT rowid, ${cols} FROM actors WHERE id = ?`)
        .get(cleanId) as
        | (RoActorRow & { rowid: number; context_generation?: number; workspace_json?: string | null })
        | undefined;
      if (!row) return null;
      return this.enrichAgentRows([row])[0] ?? null;
    });
  }

  listAgents(filter: RoAgentListFilter = {}): {
    agents: Array<RoActorRow & Record<string, unknown>>;
    more: boolean;
    nextAfter?: number;
    nextCursor: string | null;
    total: number;
  } {
    return withPinnedDbSchema(this.ctx.db, () => {
      const { rows: slice, ...page } = this.listActorRows<
        RoActorRow & { context_generation?: number; workspace_json?: string | null }
      >(filter, this.resolveEnrichedActorSelectCols());
      const agents = this.enrichAgentRows(slice);
      return { agents, ...page };
    });
  }

  listPendingUserInbox(nowMs = Date.now(), limit = 64, afterSeq = 0): RoPendingUserInboxRow[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const safeAfterSeq = Number.isFinite(afterSeq) && afterSeq > 0 ? Math.floor(afterSeq) : 0;
    const rows = this.stmtPendingUserInbox.all(nowMs, safeAfterSeq, safeLimit) as Array<{
      seq: number;
      target_actor_id: string;
      sender_id: string;
      kind: string;
      ref_id: string | null;
      payload: string;
      read_urgency: string;
      deliver_at: number;
      dedup_key: string | null;
      created_at: number;
      owner_request_resolved_at: number | null;
      owner_request_resolved_reason: string | null;
    }>;
    return rows.map((r) => {
      const parsed = safeParseJsonOrEmpty(r.payload);
      const payload =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      const resolvedAt =
        r.owner_request_resolved_at !== null && r.owner_request_resolved_at !== undefined
          ? Number(r.owner_request_resolved_at)
          : null;
      return {
        seq: Number(r.seq),
        targetActorId: r.target_actor_id,
        senderId: r.sender_id,
        kind: r.kind,
        refId: r.ref_id ?? null,
        payload,
        readUrgency: r.read_urgency,
        deliverAt: Number(r.deliver_at),
        dedupKey: r.dedup_key ?? null,
        createdAt: Number(r.created_at),
        ...(resolvedAt !== null ? { ownerRequestResolvedAt: resolvedAt } : {}),
        ...(r.owner_request_resolved_reason ? { ownerRequestResolvedReason: r.owner_request_resolved_reason } : {}),
      };
    });
  }

  getUserInboxMetrics(nowMs = Date.now()): RoUserInboxMetrics {
    const row = this.stmtUserInboxMetrics.get(nowMs) as
      | { cnt: number; oldest_created_at: number | null }
      | undefined;
    const cnt = Number(row?.cnt ?? 0);
    const oldest = row?.oldest_created_at;
    const oldestPendingUserMsgAgeMs =
      cnt > 0 && oldest !== null && oldest !== undefined
        ? Math.max(0, nowMs - Number(oldest))
        : 0;
    return {
      pendingUserInboxCount: cnt,
      oldestPendingUserMsgAgeMs,
    };
  }

  getLatestInboundConversation(channel: string): string | null {
    const cleanChannel = typeof channel === 'string' ? channel.trim().toLowerCase() : '';
    if (!cleanChannel) return null;
    let beforeSeq: number | null = null;
    for (let page = 0; page < 64; page += 1) {
      const rows = this.stmtLatestInboundByPrefix.all(
        ...buildLatestInboundByPrefixParams(cleanChannel, beforeSeq),
      ) as Array<{ seq: number; sender_id: string; payload: string }>;
      if (rows.length === 0) return null;
      for (const row of rows) {
        const parsed = safeParseJsonOrEmpty(row.payload);
        const payload =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
        const payloadChannel =
          typeof payload.channel === 'string' && payload.channel.trim()
            ? payload.channel.trim().toLowerCase()
            : '';
        const rowChannel = payloadChannel || extractImChannel(row.sender_id) || '';
        if (rowChannel !== cleanChannel) continue;
        if (typeof payload.conversationId === 'string' && payload.conversationId.trim()) {
          return payload.conversationId.trim();
        }
        if (typeof payload.chatId === 'string' && payload.chatId.trim()) {
          return payload.chatId.trim();
        }
        if (typeof payload.chat_id === 'string' && payload.chat_id.trim()) {
          return payload.chat_id.trim();
        }
      }
      if (rows.length < 16) return null;
      const lastSeq = Number(rows[rows.length - 1]!.seq);
      if (!Number.isFinite(lastSeq) || (beforeSeq !== null && lastSeq >= beforeSeq)) return null;
      beforeSeq = lastSeq;
    }
    return null;
  }

  getLatestInboundRoute(opts?: {
    refId?: string | null;
    maxSeq?: number | null;
    allowedChannels?: readonly string[] | ReadonlySet<string>;
  }): RoLatestInboundRoute | null {
    const cleanRef = typeof opts?.refId === 'string' && opts.refId.trim() ? opts.refId.trim() : null;
    const maxSeq =
      typeof opts?.maxSeq === 'number' && Number.isFinite(opts.maxSeq) && opts.maxSeq > 0
        ? Math.floor(opts.maxSeq)
        : null;
    const allowed = opts?.allowedChannels
      ? opts.allowedChannels instanceof Set
        ? opts.allowedChannels
        : new Set(opts.allowedChannels)
      : null;

    const rows = (
      cleanRef
        ? this.stmtLatestInboundImByRef.all(cleanRef, maxSeq, maxSeq)
        : this.stmtLatestInboundImGlobal.all(maxSeq, maxSeq)
    ) as Array<{ seq: number; sender_id: string; payload: string }>;

    for (const row of rows) {
      const parsed = safeParseJsonOrEmpty(row.payload);
      const payload =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      let channel = typeof payload.channel === 'string' ? payload.channel.trim() : '';
      if (!channel) {
        channel = extractImChannel(row.sender_id) ?? '';
      }
      if (!channel) continue;
      if (allowed && !allowed.has(channel)) continue;
      const conversationId =
        (typeof payload.conversationId === 'string' && payload.conversationId.trim()) ||
        (typeof payload.chatId === 'string' && payload.chatId.trim()) ||
        (typeof payload.chat_id === 'string' && payload.chat_id.trim()) ||
        null;
      return { channel, conversationId, seq: Number(row.seq) };
    }
    return null;
  }

  getHealth(): {
    ok: true;
    seq: number;
    actorsCount: number;
    openIssuesCount: number;
    pendingUserInboxCount: number;
    oldestPendingUserMsgAgeMs: number;
  } {
    const seq = this.ctx.getLatestSyncSeq();
    const actorsRow = this.stmtCountActors.get() as { cnt: number };
    const issuesRow = this.stmtCountOpenIssues.get() as { cnt: number };
    const userMetrics = this.getUserInboxMetrics();
    return {
      ok: true,
      seq,
      actorsCount: Number(actorsRow.cnt),
      openIssuesCount: Number(issuesRow.cnt),
      pendingUserInboxCount: userMetrics.pendingUserInboxCount,
      oldestPendingUserMsgAgeMs: userMetrics.oldestPendingUserMsgAgeMs,
    };
  }
}
