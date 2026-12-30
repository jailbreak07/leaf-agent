import type { DatabaseSync } from 'node:sqlite';
import {
  forEachChunk,
  getCachedPreparedStatement,
  getTableIndexes,
  readDbVersionSnapshot,
  sqlPlaceholders,
} from '../db.ts';
import {
  ID_CHUNK_SIZE,
  MAX_ACTOR_MSG_CACHE_ENTRIES,
  NON_FAILED_RETRY_MSG_SQL,
  PAIR_CHUNK_SIZE,
  applyCachedBundleToMaps,
  buildAgentMessagesFingerprintSql,
  buildColdCoverMissSql,
  extendMessageStats,
  getDbActorMsgState,
  resolveGlobalDirtyActors,
  setBoundedCacheEntry,
  type FingerprintSnapshot,
} from './agent-msg-cache.ts';
import type {
  BatchedActorFirstInput,
  BatchedActorKidsStats,
  BatchedActorLastMsg,
  BatchedActorMsgStats,
  BatchedAgentsStats,
} from './types.ts';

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
