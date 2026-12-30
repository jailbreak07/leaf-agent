// Connection-local TEMP mutation tracker (`__leaf_mm_mut`) and write-delta cache validator
// for `messages_meta` caches, including cross-thread WAL read-snapshot sync hints.

import type { DatabaseSync } from 'node:sqlite';
import {
  TEMP_MUT_TRACKER_SQL,
  getDbStmts,
  isDbInTransaction,
  prepareTupleStmt,
  readIntTuple,
  readSingleInt,
  type CachedDbStmts,
} from './sql-and-statements.ts';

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
