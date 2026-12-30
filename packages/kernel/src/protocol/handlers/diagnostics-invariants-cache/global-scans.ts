// Bounded per-DB B-tree header-index & sparse C-bitmask global scans with incremental
// append-only tail caching over `messages_meta`.

import type { DatabaseSync } from 'node:sqlite';
import {
  GLOBAL_SIGNALS_INNER_COLS,
  INVARIANT_MASK_SQL,
  execHeaderTupleStmt,
  execSignalTupleStmt,
  getDbStmts,
  mergeUniqueByRid,
  prepareTupleStmt,
  readSingleInt,
  type InvariantSignalTuple,
  type MessageMetaHeaderTuple,
} from './sql-and-statements.ts';
import {
  createWriteDeltaState,
  syncMessagesMetaRowCache,
  type MessagesMetaSyncHint,
  type MessagesMetaWriteDeltaState,
} from './write-delta-sync.ts';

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
