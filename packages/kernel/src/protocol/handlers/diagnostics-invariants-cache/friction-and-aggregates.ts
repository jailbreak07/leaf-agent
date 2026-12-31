// Friction metadata batch fetcher and sparse invariant signal aggregators.

import type { DatabaseSync } from 'node:sqlite';
import {
  FRICTION_MISS_FILTER_SQL,
  FULL_CHUNK_PLACEHOLDERS,
  META_FETCH_CHUNK_SIZE,
  getDbStmts,
  prepareTupleStmt,
  type ArrayCapableStmt,
  type InvariantSignalTuple,
} from './sql-and-statements.ts';

function forEachMetaRow(
  stmt: ArrayCapableStmt,
  args: readonly number[],
  ridSet: ReadonlySet<number>,
  out: Map<number, string>,
): void {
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

export interface TelemetryActorSummary {
  actorId: string;
  cnt48h: number;
  cnt7d: number;
  missingCtx48h: number;
  missingCtx7d: number;
  zeroUsageTools48h: number;
  zeroUsageTools7d: number;
  latestAt: number;
}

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
    const mask = Number(row[5]);
    const isMissingCtx = (mask & 1) !== 0;
    const isZeroUsageTools = (mask & 8) !== 0;
    if (actorId === excludedActorId || row[2] !== 'assistant' || (!isMissingCtx && !isZeroUsageTools)) continue;
    const createdAt = Number(row[4]);
    if (createdAt < cutoff7d) continue;
    let acc = byActor.get(actorId);
    if (!acc) {
      byActor.set(
        actorId,
        (acc = {
          actorId,
          cnt48h: 0,
          cnt7d: 0,
          missingCtx48h: 0,
          missingCtx7d: 0,
          zeroUsageTools48h: 0,
          zeroUsageTools7d: 0,
          latestAt: createdAt,
        }),
      );
    }
    acc.cnt7d += 1;
    if (isMissingCtx) acc.missingCtx7d += 1;
    if (isZeroUsageTools) acc.zeroUsageTools7d += 1;
    if (createdAt >= cutoff48h) {
      acc.cnt48h += 1;
      if (isMissingCtx) acc.missingCtx48h += 1;
      if (isZeroUsageTools) acc.zeroUsageTools48h += 1;
    }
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
