// Bounded per-DB B-tree header-index & sparse C-bitmask cache for diagnostic invariants & friction.
// - Uses connection-local TEMP triggers (`__leaf_mm_mut`) + `PRAGMA data_version` + `total_changes()` +
//   tail `MAX(rowid)` tracking (with graceful read-only fallback) so cross-table writes (`inbox`, `actors`,
//   `sync_actions`, `view_entries`, `issues`) never thrash `messages_meta` caches while every UPDATE/DELETE/
//   REPLACE/gap-fill/rollback/external write deterministically invalidates.
// - Evaluates `telemetry_conservation` and `restart_failure_storm` source #2 in a SINGLE SQLite C-side
//   bitmask pass returning ONLY non-zero/error rows; provides lightweight `octet_length(meta)` header scans.

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { SHUTDOWN_INTERRUPTION_REASONS } from '../../scheduler/turn-attempts.ts';

const META_FETCH_CHUNK_SIZE = 500;
const FULL_CHUNK_PLACEHOLDERS = Array.from({ length: META_FETCH_CHUNK_SIZE }, () => '?').join(', ');

export const MAX_OWNERSHIP_HOPS = 16;

export const SUBTREE_CTE = `WITH RECURSIVE subtree(id, depth) AS (
  SELECT ? AS id, 0 AS depth
  UNION
  SELECT a.id, s.depth + 1 FROM actors a
  JOIN subtree s ON (a.parent_id = s.id OR a.project_id = s.id)
  WHERE s.depth < ${MAX_OWNERSHIP_HOPS} AND a.id != s.id
)`;

export const NON_FAULT_ABORT_REASONS = new Set([
  ...SHUTDOWN_INTERRUPTION_REASONS,
  'user_abort', 'user_input_interrupt', 'inbox_interrupt', 'drain',
  'actor_killed', 'actor_closed', 'actor_held', 'killed', 'stopped',
]);

export const NON_FAULT_ABORT_REASONS_SQL =
  [...NON_FAULT_ABORT_REASONS].map(reason => `'${reason}'`).join(', ');

const INVARIANT_MASK_SQL = `CASE WHEN octet_length(meta) > 2 AND json_valid(meta) = 1 AND json_type(meta) = 'object' THEN
  (CASE WHEN
    COALESCE(
      CASE WHEN json_type(meta, '$.usage.inputTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.usage.inputTokens') AS REAL) END,
      CASE WHEN json_type(meta, '$.inputTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.inputTokens') AS REAL) END,
      0
    ) > 0
    AND COALESCE(
      CASE
        WHEN json_type(meta, '$.usage.contextTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.usage.contextTokens') AS REAL)
        WHEN json_type(meta, '$.usage.contextTokens') IS NOT NULL AND json_type(meta, '$.usage.contextTokens') != 'null' THEN 0.0
      END,
      CASE
        WHEN json_type(meta, '$.contextTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.contextTokens') AS REAL)
        ELSE 0.0
      END
    ) <= 0
    AND (CASE WHEN
      COALESCE(json_extract(meta, '$.aborted'), 0) = 1
      AND COALESCE(json_extract(meta, '$.timedOut'), 0) = 0
      AND COALESCE(json_extract(meta, '$.failed'), 0) = 0
      AND COALESCE(json_type(meta, '$.usage.contextTokens'), 'null') = 'null'
      AND COALESCE(json_type(meta, '$.contextTokens'), 'null') = 'null'
      AND (
        COALESCE(json_extract(meta, '$.errorCode'), '') = 'user_abort'
        OR COALESCE(
          NULLIF(json_extract(meta, '$.abortReason'), ''),
          NULLIF(json_extract(meta, '$.turnRetry.reason'), ''),
          ''
        ) IN (${NON_FAULT_ABORT_REASONS_SQL})
      )
      AND COALESCE(json_type(meta, '$.timing.toolCallCount'), '') IN ('integer', 'real')
      AND CAST(json_extract(meta, '$.timing.toolCallCount') AS REAL) = 0
      AND COALESCE(json_type(meta, '$.sessionCumulativeUsage'), '') = 'object'
    THEN 1 ELSE 0 END) = 0
  THEN 1 ELSE 0 END)
  + (CASE WHEN
    (json_extract(meta, '$.failed') = 1 OR json_extract(meta, '$.turnRetry') IS NOT NULL)
    AND (
      COALESCE(json_extract(meta, '$.turnRetry.exhausted'), 0) = 1
      OR COALESCE(
        NULLIF(json_extract(meta, '$.abortReason'), ''),
        NULLIF(json_extract(meta, '$.turnRetry.reason'), ''),
        ''
      ) NOT IN (${NON_FAULT_ABORT_REASONS_SQL})
    )
  THEN 2 ELSE 0 END)
  + (CASE WHEN json_extract(meta, '$.turnRetry.exhausted') = 1 THEN 4 ELSE 0 END)
ELSE 0 END`;

const FRICTION_MISS_FILTER_SQL =
  `kind IN ('assistant', 'delegate') AND (instr(meta, '"stepFriction"') > 0 OR instr(meta, '"stepsCasSha256"') > 0 OR instr(meta, '"steps"') > 0)`;

export type MessageMetaHeaderTuple = readonly [
  rid: number, id: string, actorId: string, role: string, kind: string, createdAt: number, metaBytes: number,
];

export type InvariantSignalTuple = readonly [
  rid: number, actorId: string, role: string, kind: string, createdAt: number, mask: number,
];

export interface MessagesMetaWriteDeltaState {
  initialized: boolean; lastDataVersion: number; lastRoDataVersion: number; lastTotalChanges: number; lastMaxRowid: number;
  lastRowCount: number; lastMutGen: number; lastInsGen: number; lastTrackerEpoch: number; mutTrackerActive: boolean;
}

export function createWriteDeltaState(): MessagesMetaWriteDeltaState {
  return {
    initialized: false, lastDataVersion: -1, lastRoDataVersion: -1, lastTotalChanges: -1, lastMaxRowid: 0,
    lastRowCount: 0, lastMutGen: -1, lastInsGen: -1, lastTrackerEpoch: -1, mutTrackerActive: false,
  };
}

export function isDbInTransaction(db: DatabaseSync): boolean {
  return Boolean((db as { isTransaction?: boolean }).isTransaction);
}

type ArrayCapableStmt = StatementSync & { setReturnArrays?: (enabled: boolean) => void };
function prepareTupleStmt(db: DatabaseSync, sql: string): ArrayCapableStmt {
  const stmt = db.prepare(sql) as ArrayCapableStmt;
  if (typeof stmt.setReturnArrays === 'function') stmt.setReturnArrays(true);
  return stmt;
}

const TEMP_MUT_TRACKER_SQL = `
  CREATE TEMP TABLE IF NOT EXISTS __leaf_mm_mut (id INTEGER PRIMARY KEY CHECK (id = 1), gen INTEGER NOT NULL DEFAULT 0, ins_gen INTEGER NOT NULL DEFAULT 0);
  INSERT OR IGNORE INTO temp.__leaf_mm_mut(id, gen, ins_gen) VALUES (1, 0, 0);
  CREATE TEMP TRIGGER IF NOT EXISTS __leaf_mm_au AFTER UPDATE ON main.messages_meta BEGIN UPDATE temp.__leaf_mm_mut SET gen = gen + 1 WHERE id = 1; END;
  CREATE TEMP TRIGGER IF NOT EXISTS __leaf_mm_ad AFTER DELETE ON main.messages_meta BEGIN UPDATE temp.__leaf_mm_mut SET gen = gen + 1 WHERE id = 1; END;
  CREATE TEMP TRIGGER IF NOT EXISTS __leaf_mm_ai AFTER INSERT ON main.messages_meta BEGIN UPDATE temp.__leaf_mm_mut SET ins_gen = ins_gen + 1 WHERE id = 1; END;
`;

interface CachedDbStmts {
  dataVersion?: ArrayCapableStmt; totalChanges?: ArrayCapableStmt; maxRowid?: ArrayCapableStmt;
  countAndMaxRowid?: ArrayCapableStmt; queryOnly?: ArrayCapableStmt; isQueryOnly?: boolean;
  newTailSince?: ArrayCapableStmt; newTailSinceFast?: ArrayCapableStmt; mutGens?: ArrayCapableStmt;
  mutTrackerStatus?: 'active' | 'unsupported'; mutTrackerEpoch?: number;
  nthHeadRowidBounded?: ArrayCapableStmt; nthNextWindowRowid?: ArrayCapableStmt; nthTailRowidBounded?: ArrayCapableStmt;
  globalHeaders?: ArrayCapableStmt; globalHeadersBounded?: ArrayCapableStmt; globalHeadersAfter?: ArrayCapableStmt;
  globalSignals?: ArrayCapableStmt; globalSignalsBounded?: ArrayCapableStmt; globalSignalsAfter?: ArrayCapableStmt;
  frictionMetaSingle?: ArrayCapableStmt; frictionMetaRange?: ArrayCapableStmt; frictionMetaFullChunk?: ArrayCapableStmt;
}

const dbStmtsCache = new WeakMap<object, CachedDbStmts>();
function getDbStmts(db: DatabaseSync): CachedDbStmts {
  let entry = dbStmtsCache.get(db);
  if (!entry) dbStmtsCache.set(db, (entry = {}));
  return entry;
}

export function isReadOnlyQueryOnlyDb(db: DatabaseSync): boolean {
  const stmts = getDbStmts(db);
  if (stmts.isQueryOnly !== undefined) return stmts.isQueryOnly;
  try {
    stmts.queryOnly ??= prepareTupleStmt(db, `PRAGMA query_only`);
    stmts.isQueryOnly = readSingleInt(stmts.queryOnly) === 1;
  } catch {
    stmts.isQueryOnly = false;
  }
  return stmts.isQueryOnly;
}

function readSingleInt(stmt: ArrayCapableStmt, ...args: number[]): number {
  const row = (args.length > 0 ? stmt.get(...args) : stmt.get()) as unknown;
  if (Array.isArray(row)) return Number(row[0] ?? 0);
  return row && typeof row === 'object' ? Number(Object.values(row as Record<string, unknown>)[0] ?? 0) : 0;
}

function readIntTuple(stmt: ArrayCapableStmt, ...args: number[]): number[] {
  const row = (args.length > 0 ? stmt.get(...args) : stmt.get()) as unknown;
  if (Array.isArray(row)) return row.map((v) => Number(v ?? 0));
  if (row && typeof row === 'object') return Object.values(row as Record<string, unknown>).map((v) => Number(v ?? 0));
  return [];
}

function installMutTracker(db: DatabaseSync, stmts: CachedDbStmts): boolean {
  if (isDbInTransaction(db)) return false;
  try {
    db.exec(TEMP_MUT_TRACKER_SQL);
    stmts.mutGens = prepareTupleStmt(db, `SELECT gen, ins_gen FROM temp.__leaf_mm_mut WHERE id = 1`);
    stmts.mutTrackerEpoch = (stmts.mutTrackerEpoch ?? 0) + 1;
    stmts.mutTrackerStatus = 'active';
    return true;
  } catch {
    stmts.mutTrackerStatus = 'unsupported';
    stmts.mutGens = undefined;
    return false;
  }
}

function readMutTracker(
  db: DatabaseSync,
  stmts: CachedDbStmts,
): { mutGen: number; insGen: number; epoch: number } | null {
  if (stmts.mutTrackerStatus === 'unsupported') return null;
  if (stmts.mutTrackerStatus !== 'active' && !installMutTracker(db, stmts)) return null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const row = readIntTuple(stmts.mutGens!);
      if (row.length >= 2) return { mutGen: row[0]!, insGen: row[1]!, epoch: stmts.mutTrackerEpoch ?? 0 };
      return null;
    } catch {
      // TEMP objects may have been dropped/reset; reinstall with a new monotonic epoch so ALL sibling buckets invalidate.
      stmts.mutTrackerStatus = undefined;
      stmts.mutGens = undefined;
      if (attempt === 1 || !installMutTracker(db, stmts)) break;
    }
  }
  stmts.mutTrackerStatus = 'unsupported';
  stmts.mutGens = undefined;
  return null;
}

export interface MessagesMetaSyncHint {
  readonly dataVersion: number;
  readonly mutGen: number;
  readonly insGen: number;
  readonly trackerEpoch: number;
  readonly maxRowid?: number;
  /** Per-evaluation scratch caches (only populated inside a single atomic WAL read snapshot). */
  batchTotalCount?: number;
  batchMaxRowid?: number;
}

export type WriteDeltaSyncResult =
  | { kind: 'unchanged'; maxRowid: number }
  | { kind: 'appended'; prevMaxRowid: number; maxRowid: number; newCount: number }
  | { kind: 'invalidated'; maxRowid: number; inTransaction?: boolean };

/**
 * Captures the Kernel writer connection's lightweight `messages_meta` mutation watermark
 * (`PRAGMA data_version` + connection-local TEMP trigger counters + O(log N) `MAX(rowid)`)
 * so an off-thread read-only SQLite connection can deterministically validate its caches
 * inside a `BEGIN DEFERRED` snapshot without `t0 != t1` skew.
 * Returns `null` inside active transactions or when TEMP mutation tracking is unavailable.
 */
export function captureMessagesMetaSyncHint(db: DatabaseSync): MessagesMetaSyncHint | null {
  if (isDbInTransaction(db)) return null;
  try {
    const stmts = getDbStmts(db);
    stmts.dataVersion ??= prepareTupleStmt(db, `PRAGMA data_version`);
    stmts.maxRowid ??= prepareTupleStmt(db, `SELECT COALESCE(MAX(rowid), 0) FROM messages_meta`);
    const tracker = readMutTracker(db, stmts);
    if (!tracker) return null;
    const dv = readSingleInt(stmts.dataVersion);
    const maxRowid = readSingleInt(stmts.maxRowid);
    return {
      dataVersion: dv,
      mutGen: tracker.mutGen,
      insGen: tracker.insGen,
      trackerEpoch: tracker.epoch,
      maxRowid,
    };
  } catch {
    return null;
  }
}

/**
 * Deterministic zero-schema-change write-delta cache validator for `messages_meta` caches.
 * Uses connection-local TEMP triggers (`__leaf_mm_mut`) with a monotonic tracker epoch across sibling
 * buckets, skips TEMP installation and caching inside active writer transactions/savepoints, and validates
 * cross-thread hints against the worker's `BEGIN DEFERRED` WAL read snapshot (`allowReadOnlySnapshotTx`).
 */
export function syncMessagesMetaRowCache(
  db: DatabaseSync,
  state: MessagesMetaWriteDeltaState,
  rowCache?: Map<number, unknown>,
  externalHint?: MessagesMetaSyncHint | null,
  allowReadOnlySnapshotTx = false,
): WriteDeltaSyncResult {
  if (isDbInTransaction(db) && !allowReadOnlySnapshotTx) {
    rowCache?.clear();
    Object.assign(state, createWriteDeltaState());
    return { kind: 'invalidated', maxRowid: 0, inTransaction: true };
  }

  const stmts = getDbStmts(db);
  stmts.dataVersion ??= prepareTupleStmt(db, `PRAGMA data_version`);
  stmts.totalChanges ??= prepareTupleStmt(db, `SELECT total_changes()`);
  stmts.maxRowid ??= prepareTupleStmt(db, `SELECT COALESCE(MAX(rowid), 0) FROM messages_meta`);
  stmts.countAndMaxRowid ??= prepareTupleStmt(db, `SELECT COUNT(*), COALESCE(MAX(rowid), 0) FROM messages_meta`);

  const localTracker = allowReadOnlySnapshotTx ? null : readMutTracker(db, stmts);
  const localDv = readSingleInt(stmts.dataVersion);
  const tc = readSingleInt(stmts.totalChanges);

  const canShareBatchSnapshot = allowReadOnlySnapshotTx === true;
  const readSnapshotMaxRowid = (): number => {
    if (canShareBatchSnapshot && externalHint && externalHint.batchMaxRowid !== undefined) {
      return externalHint.batchMaxRowid;
    }
    const maxRid = readSingleInt(stmts.maxRowid!);
    if (canShareBatchSnapshot && externalHint) externalHint.batchMaxRowid = maxRid;
    return maxRid;
  };

  const hasExternalHint = !localTracker && externalHint != null;
  let snapshotMaxRowid: number | undefined;
  let hintMatchesSnapshot = false;
  if (hasExternalHint) {
    snapshotMaxRowid = readSnapshotMaxRowid();
    hintMatchesSnapshot =
      externalHint.maxRowid === undefined || externalHint.maxRowid === snapshotMaxRowid;
  }

  const useExternalHint = hasExternalHint && hintMatchesSnapshot;
  const tracker = localTracker ?? (useExternalHint
    ? { mutGen: externalHint.mutGen, insGen: externalHint.insGen, epoch: externalHint.trackerEpoch }
    : null);
  const dv = useExternalHint ? externalHint.dataVersion : localDv;

  const commitRefresh = (): WriteDeltaSyncResult => {
    let rowCount: number;
    let maxRowid: number;
    if (canShareBatchSnapshot && externalHint && externalHint.batchTotalCount !== undefined && snapshotMaxRowid !== undefined) {
      rowCount = externalHint.batchTotalCount;
      maxRowid = snapshotMaxRowid;
    } else {
      const [rc = 0, mr = 0] = readIntTuple(stmts.countAndMaxRowid!);
      rowCount = rc;
      maxRowid = mr;
      if (canShareBatchSnapshot && externalHint) {
        externalHint.batchTotalCount = rowCount;
        externalHint.batchMaxRowid = maxRowid;
      }
    }
    state.initialized = true;
    state.lastDataVersion = dv;
    state.lastRoDataVersion = localDv;
    state.lastTotalChanges = tc;
    state.lastMaxRowid = maxRowid;
    state.lastRowCount = rowCount;
    state.mutTrackerActive = tracker !== null;
    state.lastMutGen = tracker ? tracker.mutGen : -1;
    state.lastInsGen = tracker ? tracker.insGen : -1;
    state.lastTrackerEpoch = tracker ? tracker.epoch : -1;
    return { kind: 'invalidated', maxRowid };
  };

  if (!state.initialized) {
    rowCache?.clear();
    return commitRefresh();
  }

  // O(1) snapshot-exact proof for read-only connections: valid only against a genuinely full-scanned
  // lastRoDataVersion and never allowed to bypass a mismatched externalHint or overwrite active mutGen/insGen.
  const hintMatchesState =
    useExternalHint && tracker !== null && dv === state.lastDataVersion &&
    tracker.mutGen === state.lastMutGen && tracker.insGen === state.lastInsGen &&
    tracker.epoch === state.lastTrackerEpoch && snapshotMaxRowid === state.lastMaxRowid;
  if (
    !localTracker && state.lastRoDataVersion > 0 && localDv === state.lastRoDataVersion &&
    tc === state.lastTotalChanges && (!hasExternalHint || !state.mutTrackerActive || hintMatchesState)
  ) {
    if (!state.mutTrackerActive && useExternalHint && tracker && snapshotMaxRowid === state.lastMaxRowid) {
      state.lastDataVersion = dv;
      state.mutTrackerActive = true;
      state.lastMutGen = tracker.mutGen;
      state.lastInsGen = tracker.insGen;
      state.lastTrackerEpoch = tracker.epoch;
    }
    return { kind: 'unchanged', maxRowid: state.lastMaxRowid };
  }

  const tryTailAppend = (expectedInserts: number, nextInsGen: number): WriteDeltaSyncResult | null => {
    let totalCount: number;
    let newCount: number;
    let newMax: number;
    if (canShareBatchSnapshot && externalHint && externalHint.batchTotalCount !== undefined) {
      stmts.newTailSinceFast ??= prepareTupleStmt(
        db,
        `SELECT COUNT(*), COALESCE(MAX(rowid), ?) FROM messages_meta WHERE rowid > ?`,
      );
      const [nc = 0, nm = state.lastMaxRowid] = readIntTuple(
        stmts.newTailSinceFast, state.lastMaxRowid, state.lastMaxRowid,
      );
      totalCount = externalHint.batchTotalCount;
      newCount = nc;
      newMax = nm;
    } else {
      stmts.newTailSince ??= prepareTupleStmt(
        db,
        `SELECT (SELECT COUNT(*) FROM messages_meta), COUNT(*), COALESCE(MAX(rowid), ?) FROM messages_meta WHERE rowid > ?`,
      );
      const [tcAll = 0, nc = 0, nm = state.lastMaxRowid] = readIntTuple(
        stmts.newTailSince, state.lastMaxRowid, state.lastMaxRowid,
      );
      totalCount = tcAll;
      newCount = nc;
      newMax = nm;
      if (canShareBatchSnapshot && externalHint) {
        externalHint.batchTotalCount = totalCount;
        externalHint.batchMaxRowid = newMax;
      }
    }
    if (
      newCount > 0 &&
      newCount === expectedInserts &&
      totalCount === state.lastRowCount + newCount &&
      (snapshotMaxRowid === undefined || newMax === snapshotMaxRowid)
    ) {
      const prevMaxRowid = state.lastMaxRowid;
      if (!useExternalHint) state.lastRoDataVersion = localDv;
      state.lastTotalChanges = tc;
      state.lastInsGen = nextInsGen;
      state.lastRowCount = totalCount;
      if (newMax > state.lastMaxRowid) state.lastMaxRowid = newMax;
      return { kind: 'appended', prevMaxRowid, maxRowid: state.lastMaxRowid, newCount };
    }
    return null;
  };

  if (tracker && state.mutTrackerActive && tracker.epoch === state.lastTrackerEpoch) {
    if (dv === state.lastDataVersion && tracker.mutGen === state.lastMutGen) {
      if (
        tracker.insGen === state.lastInsGen &&
        (snapshotMaxRowid === undefined || snapshotMaxRowid === state.lastMaxRowid)
      ) {
        if (!useExternalHint) state.lastRoDataVersion = localDv;
        state.lastTotalChanges = tc;
        return { kind: 'unchanged', maxRowid: state.lastMaxRowid };
      }
      if (tracker.insGen > state.lastInsGen) {
        const appended = tryTailAppend(tracker.insGen - state.lastInsGen, tracker.insGen);
        if (appended) return appended;
      }
    }
  } else if (!tracker && !state.mutTrackerActive) {
    if (dv === state.lastDataVersion && tc === state.lastTotalChanges) {
      state.lastRoDataVersion = localDv;
      return { kind: 'unchanged', maxRowid: state.lastMaxRowid };
    }
    if (dv === state.lastDataVersion && tc > state.lastTotalChanges) {
      const appended = tryTailAppend(tc - state.lastTotalChanges, -1);
      if (appended) return appended;
    }
  }

  rowCache?.clear();
  return commitRefresh();
}

function mergeUniqueByRid<T extends readonly [number, ...unknown[]]>(
  added: readonly T[],
  retained: readonly T[],
  limit?: number,
): T[] {
  if (added.length === 0) return limit !== undefined ? retained.slice(0, limit) : [...retained];
  if (retained.length > 0) {
    let strictlyDescAdded = true;
    for (let i = 1; i < added.length; i += 1) {
      if (Number(added[i - 1]![0]) <= Number(added[i]![0])) {
        strictlyDescAdded = false;
        break;
      }
    }
    if (strictlyDescAdded && Number(added[added.length - 1]![0]) > Number(retained[0]![0])) {
      if (limit !== undefined) {
        if (added.length >= limit) return added.slice(0, limit);
        const keep = limit - added.length;
        return keep >= retained.length ? [...added, ...retained] : [...added, ...retained.slice(0, keep)];
      }
      return [...added, ...retained];
    }
  }
  const seen = new Set<number>();
  const merged: T[] = [];
  for (let i = 0; i < added.length; i += 1) {
    const row = added[i]!;
    const rid = Number(row[0]);
    if (seen.has(rid)) continue;
    seen.add(rid);
    merged.push(row);
    if (limit !== undefined && merged.length >= limit) return merged;
  }
  for (let i = 0; i < retained.length; i += 1) {
    const row = retained[i]!;
    const rid = Number(row[0]);
    if (seen.has(rid)) continue;
    seen.add(rid);
    merged.push(row);
    if (limit !== undefined && merged.length >= limit) return merged;
  }
  return merged;
}

function execHeaderTupleStmt(stmt: ArrayCapableStmt, args: ReadonlyArray<string | number>): MessageMetaHeaderTuple[] {
  if (typeof stmt.setReturnArrays === 'function') return stmt.all(...args) as unknown as MessageMetaHeaderTuple[];
  const rows = stmt.all(...args) as Array<{ rid: number; id: string; actor_id: string; role: string; kind: string; created_at: number; meta_bytes: number }>;
  return rows.map((r) => [Number(r.rid), String(r.id), String(r.actor_id), String(r.role), String(r.kind), Number(r.created_at), Number(r.meta_bytes ?? 0)]);
}

function execSignalTupleStmt(stmt: ArrayCapableStmt, args: ReadonlyArray<string | number>): InvariantSignalTuple[] {
  if (typeof stmt.setReturnArrays === 'function') return stmt.all(...args) as unknown as InvariantSignalTuple[];
  const rows = stmt.all(...args) as Array<{ rid: number; actor_id: string; role: string; kind: string; created_at: number; mask: number }>;
  return rows.map((r) => [Number(r.rid), String(r.actor_id), String(r.role), String(r.kind), Number(r.created_at), Number(r.mask ?? 0)]);
}

interface GlobalHeadersCacheBucket {
  headers: MessageMetaHeaderTuple[] | null;
  limit: number;
  readonly delta: MessagesMetaWriteDeltaState;
}

const globalHeadersCacheByDb = new WeakMap<object, GlobalHeadersCacheBucket>();

export function scanGlobalMessageMetaHeaders(
  db: DatabaseSync,
  limit: number,
  syncHint?: MessagesMetaSyncHint | null,
  allowReadOnlySnapshotTx = false,
): MessageMetaHeaderTuple[] | null {
  try {
    let bucket = globalHeadersCacheByDb.get(db);
    if (!bucket) {
      bucket = { headers: null, limit: 0, delta: createWriteDeltaState() };
      globalHeadersCacheByDb.set(db, bucket);
    }
    const sync = syncMessagesMetaRowCache(db, bucket.delta, undefined, syncHint, allowReadOnlySnapshotTx);
    const stmts = getDbStmts(db);
    const inTx = sync.kind === 'invalidated' && sync.inTransaction === true;
    if (!inTx && bucket.headers !== null && limit <= bucket.limit) {
      if (sync.kind === 'unchanged') {
        return limit === bucket.limit ? bucket.headers : bucket.headers.slice(0, limit);
      }
      if (sync.kind === 'appended' && sync.newCount < bucket.limit) {
        stmts.globalHeadersAfter ??= prepareTupleStmt(
          db,
          `SELECT rowid AS rid, id, actor_id, role, kind, created_at, COALESCE(octet_length(meta), 0) AS meta_bytes
           FROM messages_meta WHERE rowid > ? AND rowid <= ? ORDER BY rowid DESC LIMIT ?`,
        );
        const added = execHeaderTupleStmt(stmts.globalHeadersAfter, [sync.prevMaxRowid, sync.maxRowid, bucket.limit]);
        const merged = added.length > 0 ? mergeUniqueByRid(added, bucket.headers, bucket.limit) : bucket.headers;
        bucket.headers = merged;
        return limit === bucket.limit ? merged : merged.slice(0, limit);
      }
    }
    let fresh: MessageMetaHeaderTuple[];
    if (!inTx) {
      stmts.globalHeadersBounded ??= prepareTupleStmt(
        db,
        `SELECT rowid AS rid, id, actor_id, role, kind, created_at, COALESCE(octet_length(meta), 0) AS meta_bytes
         FROM messages_meta WHERE rowid <= ? ORDER BY rowid DESC LIMIT ?`,
      );
      fresh = execHeaderTupleStmt(stmts.globalHeadersBounded, [sync.maxRowid, limit]);
    } else {
      stmts.globalHeaders ??= prepareTupleStmt(
        db,
        `SELECT rowid AS rid, id, actor_id, role, kind, created_at, COALESCE(octet_length(meta), 0) AS meta_bytes
         FROM messages_meta ORDER BY rowid DESC LIMIT ?`,
      );
      fresh = execHeaderTupleStmt(stmts.globalHeaders, [limit]);
    }
    bucket.headers = inTx ? null : fresh;
    bucket.limit = inTx ? 0 : limit;
    return fresh;
  } catch {
    return null;
  }
}

interface GlobalSignalsCacheBucket {
  signals: InvariantSignalTuple[] | null;
  limit: number;
  windowMinRid: number | null;
  readonly delta: MessagesMetaWriteDeltaState;
}

const globalSignalsCacheByDb = new WeakMap<object, GlobalSignalsCacheBucket>();

const GLOBAL_SIGNALS_INNER_COLS = `rowid AS rid, actor_id, role, kind, created_at, ${INVARIANT_MASK_SQL} AS mask`;

/**
 * Single-pass SQLite C-side bitmask scan for `telemetry_conservation` & `restart_failure_storm` source #2.
 * Returns ONLY sparse rows where `kind = 'error'` or `mask != 0` (typically 0-20 rows out of 5,000),
 * with deterministic write-delta caching (O(1) warm hits, incremental append-only tail scans, and
 * airtight invalidation on any same-byte-length UPDATE/REPLACE/DELETE/external write).
 */
export function scanInvariantSignalRows(
  db: DatabaseSync,
  subtreeCte: string,
  actorId: string,
  isGlobal: boolean,
  cutoff7d: number,
  tailLimit: number,
  syncHint?: MessagesMetaSyncHint | null,
  allowReadOnlySnapshotTx = false,
): InvariantSignalTuple[] | null {
  try {
    if (!isGlobal) {
      const stmt = prepareTupleStmt(
        db,
        `${subtreeCte}
         SELECT rid, actor_id, role, kind, created_at, mask
         FROM (
           SELECT m.rowid AS rid, m.actor_id, m.role, m.kind, m.created_at, ${INVARIANT_MASK_SQL} AS mask
           FROM messages_meta m
           WHERE m.actor_id IN (SELECT id FROM subtree)
             AND m.created_at >= ?
             AND (m.role = 'assistant' OR m.kind IN ('turn_interrupted', 'assistant', 'delegate', 'error'))
         )
         WHERE kind = 'error' OR mask != 0`,
      );
      return execSignalTupleStmt(stmt, [actorId, cutoff7d]);
    }

    let bucket = globalSignalsCacheByDb.get(db);
    if (!bucket) {
      bucket = { signals: null, limit: 0, windowMinRid: null, delta: createWriteDeltaState() };
      globalSignalsCacheByDb.set(db, bucket);
    }
    const sync = syncMessagesMetaRowCache(db, bucket.delta, undefined, syncHint, allowReadOnlySnapshotTx);
    const stmts = getDbStmts(db);
    const inTx = sync.kind === 'invalidated' && sync.inTransaction === true;
    if (!inTx && bucket.signals !== null && bucket.limit === tailLimit) {
      if (sync.kind === 'unchanged') return bucket.signals;
      if (sync.kind === 'appended' && sync.newCount < tailLimit) {
        stmts.globalSignalsAfter ??= prepareTupleStmt(
          db,
          `SELECT rid, actor_id, role, kind, created_at, mask
           FROM (
             SELECT ${GLOBAL_SIGNALS_INNER_COLS}
             FROM messages_meta
             WHERE rowid > ? AND rowid <= ?
               AND (role = 'assistant' OR kind IN ('turn_interrupted', 'assistant', 'delegate', 'error'))
             ORDER BY rowid DESC
             LIMIT ?
           )
           WHERE kind = 'error' OR mask != 0`,
        );
        const added = execSignalTupleStmt(stmts.globalSignalsAfter, [sync.prevMaxRowid, sync.maxRowid, tailLimit]);
        let retained = bucket.signals;
        if (bucket.delta.lastRowCount <= tailLimit) {
          bucket.windowMinRid = 0;
        } else if (retained.length === 0) {
          bucket.windowMinRid = null;
        } else {
          let minRetainedRid = Number.POSITIVE_INFINITY;
          for (let i = 0; i < retained.length; i += 1) {
            const rid = Number(retained[i]![0]);
            if (rid < minRetainedRid) minRetainedRid = rid;
          }
          // Rowids are distinct integers, so [minRetainedRid, maxRowid] contains at most
          // (maxRowid - minRetainedRid + 1) rows. When strictly within tailLimit, no retained
          // signal can fall out of the window — skip scanning 5,000 table pages on every append.
          const ridSpan = sync.maxRowid - minRetainedRid;
          if (ridSpan < tailLimit && (bucket.windowMinRid === null || ridSpan < tailLimit - 128)) {
            bucket.windowMinRid = null;
          } else {
            let minWindowRid: number;
            if (bucket.windowMinRid === 0) {
              const overflow = bucket.delta.lastRowCount - tailLimit;
              stmts.nthHeadRowidBounded ??= prepareTupleStmt(
                db,
                `SELECT rowid FROM messages_meta WHERE rowid <= ? ORDER BY rowid ASC LIMIT 1 OFFSET ?`,
              );
              minWindowRid = readSingleInt(stmts.nthHeadRowidBounded, sync.maxRowid, overflow);
            } else if (bucket.windowMinRid !== null && bucket.windowMinRid > 0) {
              stmts.nthNextWindowRowid ??= prepareTupleStmt(
                db,
                `SELECT rowid FROM messages_meta WHERE rowid > ? AND rowid <= ? ORDER BY rowid ASC LIMIT 1 OFFSET ?`,
              );
              minWindowRid = readSingleInt(
                stmts.nthNextWindowRowid,
                bucket.windowMinRid,
                sync.maxRowid,
                sync.newCount - 1,
              );
            } else {
              stmts.nthTailRowidBounded ??= prepareTupleStmt(
                db,
                `SELECT rowid FROM messages_meta WHERE rowid <= ? ORDER BY rowid DESC LIMIT 1 OFFSET ?`,
              );
              minWindowRid = readSingleInt(stmts.nthTailRowidBounded, sync.maxRowid, tailLimit - 1);
            }
            bucket.windowMinRid = minWindowRid > 0 ? minWindowRid : null;
            if (minWindowRid > 0) {
              retained = retained.filter((r) => Number(r[0]) >= minWindowRid);
            }
          }
        }
        const merged = added.length > 0 ? mergeUniqueByRid(added, retained) : retained;
        bucket.signals = merged;
        return merged;
      }
    }

    let fresh: InvariantSignalTuple[];
    if (!inTx) {
      stmts.globalSignalsBounded ??= prepareTupleStmt(
        db,
        `SELECT rid, actor_id, role, kind, created_at, mask
         FROM (
           SELECT m.rowid AS rid, m.actor_id, m.role, m.kind, m.created_at, ${INVARIANT_MASK_SQL} AS mask
           FROM (SELECT rowid AS rid FROM messages_meta WHERE rowid <= ? ORDER BY rowid DESC LIMIT ?) top
           JOIN messages_meta m ON m.rowid = top.rid
           WHERE m.role = 'assistant' OR m.kind IN ('turn_interrupted', 'assistant', 'delegate', 'error')
         )
         WHERE kind = 'error' OR mask != 0`,
      );
      fresh = execSignalTupleStmt(stmts.globalSignalsBounded, [sync.maxRowid, tailLimit]);
    } else {
      stmts.globalSignals ??= prepareTupleStmt(
        db,
        `SELECT rid, actor_id, role, kind, created_at, mask
         FROM (
           SELECT m.rowid AS rid, m.actor_id, m.role, m.kind, m.created_at, ${INVARIANT_MASK_SQL} AS mask
           FROM (SELECT rowid AS rid FROM messages_meta ORDER BY rowid DESC LIMIT ?) top
           JOIN messages_meta m ON m.rowid = top.rid
           WHERE m.role = 'assistant' OR m.kind IN ('turn_interrupted', 'assistant', 'delegate', 'error')
         )
         WHERE kind = 'error' OR mask != 0`,
      );
      fresh = execSignalTupleStmt(stmts.globalSignals, [tailLimit]);
    }
    bucket.signals = inTx ? null : fresh;
    bucket.limit = inTx ? 0 : tailLimit;
    if (inTx) {
      bucket.windowMinRid = null;
    } else if (bucket.delta.lastRowCount <= tailLimit) {
      bucket.windowMinRid = 0;
    } else if (fresh.length > 0 && tailLimit > 0) {
      stmts.nthTailRowidBounded ??= prepareTupleStmt(
        db,
        `SELECT rowid FROM messages_meta WHERE rowid <= ? ORDER BY rowid DESC LIMIT 1 OFFSET ?`,
      );
      const minWindowRid = readSingleInt(stmts.nthTailRowidBounded, sync.maxRowid, tailLimit - 1);
      bucket.windowMinRid = minWindowRid > 0 ? minWindowRid : null;
    } else {
      bucket.windowMinRid = null;
    }
    return fresh;
  } catch {
    return null;
  }
}

function forEachMetaRow(stmt: ArrayCapableStmt, args: readonly number[], ridSet: ReadonlySet<number>, out: Map<number, string>): void {
  if (typeof stmt.setReturnArrays === 'function') {
    for (const r of stmt.all(...args) as unknown as Array<[number, string | null]>) {
      const rid = Number(r[0]);
      if (ridSet.has(rid) && typeof r[1] === 'string') out.set(rid, r[1]);
    }
    return;
  }
  for (const r of stmt.all(...args) as Array<{ rid: number; meta: string | null }>) {
    const rid = Number(r.rid);
    if (ridSet.has(rid) && typeof r.meta === 'string') out.set(rid, r.meta);
  }
}

/**
 * Fetches `meta` for missed step rows in `friction-digest.ts`, filtering in C to only rows
 * that contain friction JSON keys and using cached range/chunk prepared statements.
 */
export function fetchFrictionMetaByRowIds(db: DatabaseSync, rids: readonly number[]): Map<number, string> {
  const out = new Map<number, string>();
  const count = rids.length;
  if (count === 0) return out;
  const stmts = getDbStmts(db);
  const ridSet = new Set<number>(rids);
  if (count === 1) {
    stmts.frictionMetaSingle ??= prepareTupleStmt(
      db,
      `SELECT rowid AS rid, meta FROM messages_meta WHERE rowid = ? AND ${FRICTION_MISS_FILTER_SQL}`,
    );
    forEachMetaRow(stmts.frictionMetaSingle, [rids[0]!], ridSet, out);
    return out;
  }
  let minRid = Number.POSITIVE_INFINITY;
  let maxRid = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i += 1) {
    const rid = rids[i]!;
    if (rid < minRid) minRid = rid;
    if (rid > maxRid) maxRid = rid;
  }
  if (count >= 256 && maxRid - minRid + 1 <= count * 2) {
    stmts.frictionMetaRange ??= prepareTupleStmt(
      db,
      `SELECT rowid AS rid, meta FROM messages_meta WHERE rowid BETWEEN ? AND ? AND ${FRICTION_MISS_FILTER_SQL}`,
    );
    forEachMetaRow(stmts.frictionMetaRange, [minRid, maxRid], ridSet, out);
    return out;
  }
  for (let offset = 0; offset < count; offset += META_FETCH_CHUNK_SIZE) {
    const end = Math.min(count, offset + META_FETCH_CHUNK_SIZE);
    const len = end - offset;
    const chunk = rids.slice(offset, end);
    const stmt =
      len === META_FETCH_CHUNK_SIZE
        ? (stmts.frictionMetaFullChunk ??= prepareTupleStmt(
            db,
            `SELECT rowid AS rid, meta FROM messages_meta WHERE rowid IN (${FULL_CHUNK_PLACEHOLDERS}) AND ${FRICTION_MISS_FILTER_SQL}`,
          ))
        : prepareTupleStmt(
            db,
            `SELECT rowid AS rid, meta FROM messages_meta WHERE rowid IN (${Array.from({ length: len }, () => '?').join(', ')}) AND ${FRICTION_MISS_FILTER_SQL}`,
          );
    forEachMetaRow(stmt, chunk, ridSet, out);
  }
  return out;
}

export interface TelemetryActorSummary { actorId: string; cnt48h: number; cnt7d: number; latestAt: number; }

export function aggregateTelemetryFromSignals(
  signals: readonly InvariantSignalTuple[],
  cutoff48h: number,
  cutoff7d: number,
  excludedActorId: string,
): TelemetryActorSummary[] {
  const byActor = new Map<string, TelemetryActorSummary>();
  for (let i = 0; i < signals.length; i += 1) {
    const row = signals[i]!;
    const actorId = row[1];
    if (actorId === excludedActorId || row[2] !== 'assistant' || (Number(row[5]) & 1) === 0) continue;
    const createdAt = Number(row[4]);
    if (createdAt < cutoff7d) continue;
    let acc = byActor.get(actorId);
    if (!acc) byActor.set(actorId, (acc = { actorId, cnt48h: 0, cnt7d: 0, latestAt: createdAt }));
    acc.cnt7d += 1;
    if (createdAt >= cutoff48h) acc.cnt48h += 1;
    if (createdAt > acc.latestAt) acc.latestAt = createdAt;
  }
  return [...byActor.values()].sort(
    (a, b) => b.cnt48h - a.cnt48h || b.cnt7d - a.cnt7d || b.latestAt - a.latestAt || (a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0),
  );
}

export interface StormActorSummary { cnt: number; hasExhausted: boolean; lastAt: number; recentCnt: number; }

export function aggregateStormFromSignals(
  signals: readonly InvariantSignalTuple[],
  cutoff24h: number,
  excludedActorId: string,
  recentCutoff?: number,
): Map<string, StormActorSummary> {
  const byActor = new Map<string, StormActorSummary>();
  for (let i = 0; i < signals.length; i += 1) {
    const row = signals[i]!;
    const actorId = row[1];
    if (actorId === excludedActorId) continue;
    const createdAt = Number(row[4]);
    if (createdAt < cutoff24h) continue;
    const kind = row[3];
    const mask = Number(row[5]);
    const isErrorKind = kind === 'error';
    const isFault =
      isErrorKind ||
      ((kind === 'turn_interrupted' || kind === 'assistant' || kind === 'delegate') && (mask & 2) !== 0);
    if (!isFault) continue;
    const exhausted = (mask & 4) !== 0;
    let acc = byActor.get(actorId);
    if (!acc) byActor.set(actorId, (acc = { cnt: 0, hasExhausted: false, lastAt: createdAt, recentCnt: 0 }));
    acc.cnt += 1;
    if (recentCutoff !== undefined && createdAt >= recentCutoff) acc.recentCnt += 1;
    if (exhausted) acc.hasExhausted = true;
    if (createdAt > acc.lastAt) acc.lastAt = createdAt;
  }
  return byActor;
}
