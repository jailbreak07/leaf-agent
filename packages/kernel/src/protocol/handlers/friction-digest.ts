// Deterministic read-only SQL & step friction digest for system diagnostics.
// Guarantees: 0 LLM calls, 0 DB writes, 0 schema/table changes, bounded tail scan (LIMIT 2000), <15ms warm.

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { RELEASE_CANARY_ACTOR_ID } from '../../../../platform/src/index.ts';
import { readTraceBlob, SHA256_HEX_RE } from '../../../../store/src/index.ts';
import {
  createWriteDeltaState,
  SUBTREE_CTE,
  fetchFrictionMetaByRowIds,
  syncMessagesMetaRowCache,
  type MessageMetaHeaderTuple,
  type MessagesMetaSyncHint,
  type MessagesMetaWriteDeltaState,
} from './diagnostics-invariants-cache.ts';
import {
  EMPTY_STEP_FRICTION_RECORD,
  extractStepFrictionRecord,
  hasFastStepFrictionSignal,
  isStepFrictionRecord,
  type StepFrictionRecord,
} from './step-friction.ts';

export { extractStepFrictionRecord, isStepFrictionRecord, type StepFrictionRecord };

const DAY_MS = 86_400_000, DIGEST_WINDOW_MS = 7 * DAY_MS, RECENT_WINDOW_MS = 2 * DAY_MS;
const TAIL_SCAN_LIMIT = 2_000, MIN_CLUSTER_COUNT = 3, MAX_ITEMS = 5;
const LARGE_VIEW_TOKENS = 100_000, LARGE_META_BYTES = 100 * 1024, HIGH_COMPACT_COUNT = 4;

// Excludes idle worker actors bound to completed/cancelled issues with zero pending inbox/waits.
export const IDLE_COMPLETED_WORKER_EXCLUDE_SQL = `AND NOT (
  a.kind = 'worker'
  AND a.status = 'idle'
  AND a.issue_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM issues ci WHERE ci.id = a.issue_id AND ci.status IN ('done', 'cancelled'))
  AND NOT EXISTS (SELECT 1 FROM inbox ib WHERE ib.target_actor_id = a.id AND ib.drained_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM actor_waits aw WHERE aw.actor_id = a.id AND aw.status = 'waiting')
)`;
const MAX_CACHED_ROWS = 4_096;
const DEFAULT_MAX_CAS_HYDRATIONS_PER_CALL = 256;

export interface FrictionScope { actorId: string; actorKind: string; projectId?: string | null; }
export interface FrictionDigestOptions {
  tracesDir?: string | null;
  maxCasHydrationsPerCall?: number;
  preloadedGlobalHeaders?: readonly MessageMetaHeaderTuple[] | null;
  syncHint?: MessagesMetaSyncHint | null;
  allowReadOnlySnapshotTx?: boolean;
  onCasHydrated?: (sha256: string, record: StepFrictionRecord) => void;
}
export interface FrictionErrorCluster {
  key: string; target: string; signature: string;
  count: number; recent48h: number; distinctTurns: number; distinctActors: number;
}
export interface SqlTableHotspot { table: string; count: number; distinctTurns: number; distinctActors: number; }
export interface CtxSqlWorkaroundSummary {
  totalCalls: number; errorCalls: number; burstCount: number; maxBurstLen: number;
  schemaDiscoveryCount: number; topTables: SqlTableHotspot[];
}
export interface ContextBloatSummary {
  highCompacts: Array<{ actorId: string; count7d: number; count48h: number }>;
  largeActiveViews: Array<{ actorId: string; entryCount: number; maxTokens: number; totalTokens: number }>;
  oversizedMeta: Array<{ actorId: string; kind: string; rowCount: number; maxBytes: number }>;
}
export interface FrictionDigestReport {
  scopeLabel: string; generatedAt: number; scannedRows: number;
  ctxErrorClusters: FrictionErrorCluster[]; ctxSql: CtxSqlWorkaroundSummary;
  toolErrorClusters: FrictionErrorCluster[]; contextBloat: ContextBloatSummary;
}

interface ClusterAcc {
  target: string; signature: string; count: number; recent48h: number;
  turns: Set<string>; actors: Set<string>;
}
interface TableAcc { count: number; turns: Set<string>; actors: Set<string>; }
interface OversizedAcc { actorId: string; kind: string; rowCount: number; maxBytes: number; }
interface CachedFrictionEntry {
  readonly id: string;
  readonly kind: string;
  readonly metaBytes: number;
  readonly friction: StepFrictionRecord;
}

interface FrictionHeaderRow {
  rid: number;
  id: string;
  actorId: string;
  kind: string;
  createdAt: number;
  metaBytes: number;
}

interface FrictionCacheBucket {
  readonly rows: Map<number, CachedFrictionEntry>;
  readonly delta: MessagesMetaWriteDeltaState;
  readonly casBySha: Map<string, StepFrictionRecord>;
}

const rowFrictionCacheByDb = new WeakMap<object, FrictionCacheBucket>();

function getFrictionCacheBucket(db: object): FrictionCacheBucket {
  let bucket = rowFrictionCacheByDb.get(db);
  if (!bucket) {
    bucket = { rows: new Map(), delta: createWriteDeltaState(), casBySha: new Map() };
    rowFrictionCacheByDb.set(db, bucket);
  }
  return bucket;
}

/**
 * Seeds immutable SHA-256 -> `StepFrictionRecord` entries hydrated in an off-thread worker
 * into the main connection's bounded CAS friction cache so in-process callers
 * reuse hydrated blobs with zero redundant disk reads or zstd decompression.
 */
export function seedCasFrictionCache(
  db: object,
  tracesDir: string | null | undefined,
  entries: ReadonlyArray<readonly [sha256: string, record: StepFrictionRecord]>,
): void {
  const dir = typeof tracesDir === 'string' && tracesDir.trim().length > 0 ? tracesDir.trim() : null;
  if (!dir || entries.length === 0) return;
  const casCache = getFrictionCacheBucket(db).casBySha;
  for (const [sha, record] of entries) {
    if (typeof sha === 'string' && SHA256_HEX_RE.test(sha) && isStepFrictionRecord(record)) {
      storeBoundedEntry(casCache, `${dir}:${sha}`, record, MAX_CACHED_ROWS);
    }
  }
}

function storeBoundedEntry<K, V>(cache: Map<K, V>, key: K, entry: V, maxEntries: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    while (cache.size >= maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }
  cache.set(key, entry);
}

function storeCachedRow(
  cache: Map<number, CachedFrictionEntry>,
  rid: number,
  entry: CachedFrictionEntry,
): void {
  storeBoundedEntry(cache, rid, entry, MAX_CACHED_ROWS);
}

function queryFrictionHeaders(
  db: DatabaseSync,
  isGlobal: boolean,
  sql: string,
  actorId: string,
  cutoff7d: number,
  excludedActorId: string,
): FrictionHeaderRow[] {
  const stmt = db.prepare(sql) as StatementSync & { setReturnArrays?: (enabled: boolean) => void };
  const args = isGlobal ? [cutoff7d, excludedActorId] : [actorId, cutoff7d, excludedActorId];
  if (typeof stmt.setReturnArrays === 'function') {
    stmt.setReturnArrays(true);
    const tuples = stmt.all(...args) as unknown as Array<[number, string, string, string, number, number]>;
    return tuples.map((t) => ({
      rid: Number(t[0]),
      id: String(t[1]),
      actorId: String(t[2]),
      kind: String(t[3]),
      createdAt: Number(t[4]),
      metaBytes: Number(t[5] ?? 0),
    }));
  }
  const rows = stmt.all(...args) as Array<{
    rid: number;
    id: string;
    actor_id: string;
    kind: string;
    created_at: number;
    meta_bytes: number;
  }>;
  return rows.map((r) => ({
    rid: Number(r.rid),
    id: String(r.id),
    actorId: String(r.actor_id),
    kind: String(r.kind),
    createdAt: Number(r.created_at),
    metaBytes: Number(r.meta_bytes ?? 0),
  }));
}

function recordOversized(
  map: Map<string, OversizedAcc>,
  actorId: string,
  kind: string,
  bytes: number,
): void {
  const mk = `${actorId}:${kind}`;
  const prev = map.get(mk);
  if (!prev) map.set(mk, { actorId, kind, rowCount: 1, maxBytes: bytes });
  else {
    prev.rowCount += 1;
    if (bytes > prev.maxBytes) prev.maxBytes = bytes;
  }
}

function addCluster(
  map: Map<string, ClusterAcc>, target: string, signature: string,
  turnId: string, actorId: string, isRecent48h: boolean,
): void {
  const key = `${target} :: ${signature}`;
  let acc = map.get(key);
  if (!acc) map.set(key, (acc = { target, signature, count: 0, recent48h: 0, turns: new Set(), actors: new Set() }));
  acc.count += 1;
  if (isRecent48h) acc.recent48h += 1;
  acc.turns.add(turnId);
  acc.actors.add(actorId);
}

function finalizeClusters(map: Map<string, ClusterAcc>): FrictionErrorCluster[] {
  const out: FrictionErrorCluster[] = [];
  for (const [key, acc] of map.entries()) {
    if (acc.count < MIN_CLUSTER_COUNT) continue;
    out.push({
      key, target: acc.target, signature: acc.signature,
      count: acc.count, recent48h: acc.recent48h,
      distinctTurns: acc.turns.size, distinctActors: acc.actors.size,
    });
  }
  out.sort((a, b) => b.count - a.count || b.distinctTurns - a.distinctTurns || a.key.localeCompare(b.key));
  return out.slice(0, MAX_ITEMS);
}

function foldStepFriction(
  rec: StepFrictionRecord,
  rowId: string,
  actorId: string,
  isRecent48h: boolean,
  sqlStats: { totalCalls: number; errorCalls: number; burstCount: number; maxBurstLen: number; schemaDiscoveryCount: number },
  sqlTableMap: Map<string, TableAcc>,
  ctxErrMap: Map<string, ClusterAcc>,
  toolErrMap: Map<string, ClusterAcc>,
): void {
  if (
    rec.sqlCalls === 0 && rec.sqlErrors === 0 && rec.schemaDiscovery === 0 &&
    rec.burstCount === 0 && rec.tables.length === 0 &&
    rec.ctxErrors.length === 0 && rec.toolErrors.length === 0
  ) {
    return;
  }
  sqlStats.totalCalls += rec.sqlCalls;
  sqlStats.errorCalls += rec.sqlErrors;
  sqlStats.schemaDiscoveryCount += rec.schemaDiscovery;
  sqlStats.burstCount += rec.burstCount;
  if (rec.maxBurstLen > sqlStats.maxBurstLen) sqlStats.maxBurstLen = rec.maxBurstLen;
  for (const tbl of rec.tables) {
    let acc = sqlTableMap.get(tbl);
    if (!acc) sqlTableMap.set(tbl, (acc = { count: 0, turns: new Set(), actors: new Set() }));
    acc.count += 1;
    acc.turns.add(rowId);
    acc.actors.add(actorId);
  }
  for (const [target, signature] of rec.ctxErrors) {
    addCluster(ctxErrMap, target, signature, rowId, actorId, isRecent48h);
  }
  for (const [target, signature] of rec.toolErrors) {
    addCluster(toolErrMap, target, signature, rowId, actorId, isRecent48h);
  }
}

function hydrateCasStepFriction(tracesDir: string, sha256: string): StepFrictionRecord {
  try {
    const buf = readTraceBlob(tracesDir, sha256);
    if (!buf) return EMPTY_STEP_FRICTION_RECORD;
    const parsed = JSON.parse(buf.toString('utf8')) as unknown;
    return Array.isArray(parsed) && parsed.length > 0
      ? extractStepFrictionRecord(parsed)
      : EMPTY_STEP_FRICTION_RECORD;
  } catch {
    return EMPTY_STEP_FRICTION_RECORD;
  }
}

export function evaluateFrictionDigest(
  db: DatabaseSync,
  scope: FrictionScope,
  now: number = Date.now(),
  opts?: FrictionDigestOptions,
): FrictionDigestReport {
  const isGlobal = scope.actorKind === 'root';
  const scopeProjectId = scope.projectId ?? null;
  const scopeLabel = isGlobal ? 'global' : `project:${scopeProjectId ?? scope.actorId}`;
  const cutoff7d = now - DIGEST_WINDOW_MS;
  const cutoff48h = now - RECENT_WINDOW_MS;
  const ctePrefix = isGlobal ? '' : `${SUBTREE_CTE}\n`;
  const runScoped = <T>(sql: string, ...args: Array<string | number>): T[] =>
    (isGlobal ? db.prepare(sql).all(...args) : db.prepare(sql).all(scope.actorId, ...args)) as T[];

  const tracesDir =
    typeof opts?.tracesDir === 'string' && opts.tracesDir.trim().length > 0 ? opts.tracesDir.trim() : null;
  const maxCasHydrations =
    typeof opts?.maxCasHydrationsPerCall === 'number' &&
    Number.isFinite(opts.maxCasHydrationsPerCall) &&
    opts.maxCasHydrationsPerCall >= 0
      ? Math.floor(opts.maxCasHydrationsPerCall)
      : DEFAULT_MAX_CAS_HYDRATIONS_PER_CALL;

  const ctxErrMap = new Map<string, ClusterAcc>();
  const toolErrMap = new Map<string, ClusterAcc>();
  const sqlTableMap = new Map<string, TableAcc>();
  const sqlStats = { totalCalls: 0, errorCalls: 0, burstCount: 0, maxBurstLen: 0, schemaDiscoveryCount: 0 };
  const oversizedMap = new Map<string, OversizedAcc>();
  const cacheBucket = getFrictionCacheBucket(db);
  const rowCache = cacheBucket.rows;
  const casCache = cacheBucket.casBySha;
  let scannedRows = 0;
  let casHydrations = 0;

  try {
    const sync = syncMessagesMetaRowCache(
      db,
      cacheBucket.delta,
      rowCache,
      opts?.syncHint,
      opts?.allowReadOnlySnapshotTx === true,
    );
    const inTx = sync.kind === 'invalidated' && sync.inTransaction === true;
    const maybeStoreRow = (rid: number, entry: CachedFrictionEntry) => {
      if (!inTx) storeCachedRow(rowCache, rid, entry);
    };
    const touchLruOnHit = !inTx && rowCache.size >= MAX_CACHED_ROWS - 512;
    const missedRows: FrictionHeaderRow[] = [];
    const visitHeader = (
      rid: number,
      id: string,
      actorId: string,
      kind: string,
      createdAt: number,
      metaBytes: number,
    ) => {
      scannedRows += 1;
      if (metaBytes <= 0) return;
      if (metaBytes > LARGE_META_BYTES) {
        recordOversized(oversizedMap, actorId, kind, metaBytes);
      }
      if ((kind !== 'assistant' && kind !== 'delegate') || metaBytes <= 2) return;

      const hit = rowCache.get(rid);
      if (
        hit !== undefined &&
        hit.metaBytes === metaBytes &&
        hit.id === id &&
        hit.kind === kind
      ) {
        if (touchLruOnHit) {
          rowCache.delete(rid);
          rowCache.set(rid, hit);
        }
        foldStepFriction(
          hit.friction, id, actorId, createdAt >= cutoff48h,
          sqlStats, sqlTableMap, ctxErrMap, toolErrMap,
        );
      } else {
        missedRows.push({ rid, id, actorId, kind, createdAt, metaBytes });
      }
    };

    if (isGlobal && opts?.preloadedGlobalHeaders !== undefined) {
      if (opts.preloadedGlobalHeaders !== null) {
        const limit = Math.min(TAIL_SCAN_LIMIT, opts.preloadedGlobalHeaders.length);
        for (let i = 0; i < limit; i += 1) {
          const t = opts.preloadedGlobalHeaders[i]!;
          const createdAt = Number(t[5]);
          if (createdAt < cutoff7d || t[2] === RELEASE_CANARY_ACTOR_ID) continue;
          visitHeader(Number(t[0]), t[1], t[2], t[4], createdAt, Number(t[6] ?? 0));
        }
      }
    } else {
      const sql = isGlobal
        ? `SELECT rid, id, actor_id, kind, created_at, meta_bytes
           FROM (
             SELECT rowid AS rid, id, actor_id, kind, created_at, COALESCE(octet_length(meta), 0) AS meta_bytes
             FROM messages_meta
             ORDER BY rowid DESC
             LIMIT ${TAIL_SCAN_LIMIT}
           ) m
           WHERE m.created_at >= ? AND m.actor_id != ?`
        : `${ctePrefix}SELECT m.rowid AS rid, m.id, m.actor_id, m.kind, m.created_at, COALESCE(octet_length(m.meta), 0) AS meta_bytes
           FROM (
             SELECT m2.rowid AS rid
             FROM messages_meta m2
             WHERE m2.actor_id IN (SELECT id FROM subtree) AND m2.created_at >= ? AND m2.actor_id != ?
             ORDER BY m2.created_at DESC
             LIMIT ${TAIL_SCAN_LIMIT}
           ) top
           JOIN messages_meta m ON m.rowid = top.rid`;
      const headerRows = queryFrictionHeaders(db, isGlobal, sql, scope.actorId, cutoff7d, RELEASE_CANARY_ACTOR_ID);
      for (const row of headerRows) {
        visitHeader(row.rid, row.id, row.actorId, row.kind, row.createdAt, row.metaBytes);
      }
    }

    if (missedRows.length > 0) {
      const metaByRid = fetchFrictionMetaByRowIds(db, missedRows.map((m) => m.rid));
      for (const row of missedRows) {
        const rawMeta = metaByRid.get(row.rid);
        if (!rawMeta) {
          maybeStoreRow(row.rid, { id: row.id, kind: row.kind, metaBytes: row.metaBytes, friction: EMPTY_STEP_FRICTION_RECORD });
          continue;
        }
        const mayHaveFriction =
          rawMeta.includes('"stepFriction"') ||
          rawMeta.includes('"stepsCasSha256"') ||
          (rawMeta.includes('"steps"') && hasFastStepFrictionSignal(rawMeta));
        if (!mayHaveFriction) {
          maybeStoreRow(row.rid, { id: row.id, kind: row.kind, metaBytes: row.metaBytes, friction: EMPTY_STEP_FRICTION_RECORD });
          continue;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawMeta);
        } catch {
          maybeStoreRow(row.rid, { id: row.id, kind: row.kind, metaBytes: row.metaBytes, friction: EMPTY_STEP_FRICTION_RECORD });
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          maybeStoreRow(row.rid, { id: row.id, kind: row.kind, metaBytes: row.metaBytes, friction: EMPTY_STEP_FRICTION_RECORD });
          continue;
        }

        const obj = parsed as { stepFriction?: unknown; steps?: unknown; stepsCasSha256?: unknown };
        let friction: StepFrictionRecord = EMPTY_STEP_FRICTION_RECORD;
        let shouldCache = !inTx;

        if (isStepFrictionRecord(obj.stepFriction)) {
          friction = obj.stepFriction;
        } else if (Array.isArray(obj.steps)) {
          if (obj.steps.length > 0) friction = extractStepFrictionRecord(obj.steps);
        } else if (typeof obj.stepsCasSha256 === 'string') {
          const sha = obj.stepsCasSha256.trim();
          if (SHA256_HEX_RE.test(sha)) {
            if (!tracesDir) {
              shouldCache = false;
            } else {
              const casKey = `${tracesDir}:${sha}`;
              const casHit = casCache.get(casKey);
              if (casHit !== undefined) {
                if (casCache.size >= MAX_CACHED_ROWS - 512) {
                  casCache.delete(casKey);
                  casCache.set(casKey, casHit);
                }
                friction = casHit;
              } else if (casHydrations >= maxCasHydrations) {
                shouldCache = false;
              } else {
                casHydrations += 1;
                friction = hydrateCasStepFriction(tracesDir, sha);
                storeBoundedEntry(casCache, casKey, friction, MAX_CACHED_ROWS);
                opts?.onCasHydrated?.(sha, friction);
              }
            }
          }
        }

        if (shouldCache) {
          maybeStoreRow(row.rid, { id: row.id, kind: row.kind, metaBytes: row.metaBytes, friction });
        }
        foldStepFriction(
          friction, row.id, row.actorId, row.createdAt >= cutoff48h,
          sqlStats, sqlTableMap, ctxErrMap, toolErrMap,
        );
      }
    }
  } catch { /* legacy/missing table guard */ }

  let highCompacts: ContextBloatSummary['highCompacts'] = [];
  try {
    const rows = runScoped<{ actor_id: string; cnt_7d: number; cnt_48h: number }>(
      `${ctePrefix}SELECT actor_id, COUNT(*) AS cnt_7d, SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS cnt_48h
       FROM messages_meta
       WHERE ${isGlobal ? '' : 'actor_id IN (SELECT id FROM subtree) AND '}kind = 'compact' AND created_at >= ? AND actor_id != ?
       GROUP BY actor_id HAVING COUNT(*) >= ${HIGH_COMPACT_COUNT}
       ORDER BY cnt_7d DESC, actor_id ASC LIMIT ${MAX_ITEMS}`,
      cutoff48h, cutoff7d, RELEASE_CANARY_ACTOR_ID,
    );
    highCompacts = rows.map((r) => ({ actorId: r.actor_id, count7d: Number(r.cnt_7d ?? 0), count48h: Number(r.cnt_48h ?? 0) }));
  } catch { /* legacy guard */ }

  let largeActiveViews: ContextBloatSummary['largeActiveViews'] = [];
  const buildLargeViewsSql = (workerFilterSql: string): string => {
    return isGlobal
      ? `SELECT v.actor_id, COUNT(*) AS entry_cnt, MAX(v.token_count) AS max_tok, SUM(v.token_count) AS sum_tok
         FROM view_entries v
         CROSS JOIN actors a ON a.id = v.actor_id
         WHERE v.active = 1 AND v.token_count > ${LARGE_VIEW_TOKENS} AND +v.actor_id != ?
           AND a.status NOT IN ('closed', 'killed', 'exited')
           ${workerFilterSql}
         GROUP BY +v.actor_id ORDER BY max_tok DESC, v.actor_id ASC LIMIT ${MAX_ITEMS}`
      : `${ctePrefix}SELECT v.actor_id, COUNT(*) AS entry_cnt, MAX(v.token_count) AS max_tok, SUM(v.token_count) AS sum_tok
         FROM view_entries v
         JOIN actors a ON a.id = v.actor_id
         WHERE v.actor_id IN (SELECT id FROM subtree) AND v.active = 1 AND v.token_count > ${LARGE_VIEW_TOKENS} AND v.actor_id != ?
           AND a.status NOT IN ('closed', 'killed', 'exited')
           ${workerFilterSql}
         GROUP BY v.actor_id ORDER BY max_tok DESC, v.actor_id ASC LIMIT ${MAX_ITEMS}`;
  };
  try {
    let rows: Array<{
      actor_id: string;
      entry_cnt: number;
      max_tok: number;
      sum_tok: number;
    }>;
    try {
      rows = runScoped(buildLargeViewsSql(IDLE_COMPLETED_WORKER_EXCLUDE_SQL), RELEASE_CANARY_ACTOR_ID);
    } catch {
      rows = runScoped(buildLargeViewsSql(''), RELEASE_CANARY_ACTOR_ID);
    }
    largeActiveViews = rows.map((r) => {
      return {
        actorId: r.actor_id, entryCount: Number(r.entry_cnt ?? 0),
        maxTokens: Number(r.max_tok ?? 0), totalTokens: Number(r.sum_tok ?? 0),
      };
    });
  } catch { /* legacy guard */ }

  const topTables: SqlTableHotspot[] = [...sqlTableMap.entries()]
    .map(([table, acc]) => ({ table, count: acc.count, distinctTurns: acc.turns.size, distinctActors: acc.actors.size }))
    .sort((a, b) => b.count - a.count || b.distinctTurns - a.distinctTurns || a.table.localeCompare(b.table))
    .slice(0, MAX_ITEMS);
  const oversizedMeta = [...oversizedMap.values()]
    .sort((a, b) => b.maxBytes - a.maxBytes || b.rowCount - a.rowCount || a.actorId.localeCompare(b.actorId))
    .slice(0, MAX_ITEMS);

  return {
    scopeLabel, generatedAt: now, scannedRows,
    ctxErrorClusters: finalizeClusters(ctxErrMap),
    ctxSql: { ...sqlStats, topTables },
    toolErrorClusters: finalizeClusters(toolErrMap),
    contextBloat: { highCompacts, largeActiveViews, oversizedMeta },
  };
}
