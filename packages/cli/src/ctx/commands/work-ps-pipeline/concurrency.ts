import type { DatabaseSync } from 'node:sqlite';
import { RELEASE_CANARY_ACTOR_ID } from '../../../../../platform/src/index.ts';
import { parseJsonSafe } from '../../../cli-output.ts';
import { hasTableSafe as hasTable } from '../../env.ts';
import type { ActiveInterval } from './contracts.ts';

export function computePeakConcurrencyFromIntervals(
  intervals: ReadonlyArray<ActiveInterval>,
  windowStart: number,
  windowEnd: number,
): number {
  if (intervals.length === 0 || windowEnd < windowStart) return 0;
  const byActor = new Map<string, Array<{ start: number; end: number }>>();
  for (const iv of intervals) {
    const start = Math.max(iv.start, windowStart);
    const end = Math.min(iv.end, windowEnd);
    if (end < start) continue;
    let list = byActor.get(iv.actorId);
    if (!list) {
      list = [];
      byActor.set(iv.actorId, list);
    }
    list.push({ start, end });
  }
  const events: Array<{ ts: number; delta: number }> = [];
  for (const list of byActor.values()) {
    list.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: Array<{ start: number; end: number }> = [];
    for (const seg of list) {
      const prev = merged[merged.length - 1];
      if (!prev || seg.start > prev.end) merged.push({ start: seg.start, end: seg.end });
      else if (seg.end > prev.end) prev.end = seg.end;
    }
    for (const seg of merged) {
      events.push({ ts: seg.start, delta: 1 });
      events.push({ ts: seg.end === seg.start ? seg.start + 1 : seg.end, delta: -1 });
    }
  }
  events.sort((a, b) => a.ts - b.ts || a.delta - b.delta);
  let cur = 0;
  let peak = 0;
  for (const ev of events) {
    cur += ev.delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}

export function queryTurnAttemptPeak30m(
  db: DatabaseSync,
  directParentIds: readonly string[],
  windowStart: number,
  nowMs: number,
): number {
  if (directParentIds.length === 0 || !hasTable(db, 'turn_attempts')) return 0;
  try {
    const rows = db
      .prepare(
        `SELECT ta.actor_id, ta.started_at, COALESCE(ta.settled_at, ?) AS ended_at
         FROM turn_attempts ta
         JOIN actors a ON a.id = ta.actor_id
         WHERE a.kind = 'worker' AND a.id != ?
           AND a.parent_id IN (SELECT value FROM json_each(?))
           AND ta.started_at <= ? AND COALESCE(ta.settled_at, ?) >= ?`,
      )
      .all(nowMs, RELEASE_CANARY_ACTOR_ID, JSON.stringify(directParentIds), nowMs, nowMs, windowStart) as Array<{
      actor_id: string;
      started_at: number;
      ended_at: number;
    }>;
    return computePeakConcurrencyFromIntervals(
      rows.map((r) => ({ actorId: r.actor_id, start: Number(r.started_at), end: Number(r.ended_at) })),
      windowStart,
      nowMs,
    );
  } catch {
    return 0;
  }
}

export function querySyncActionsPeak30m(
  db: DatabaseSync,
  directParentIds: readonly string[],
  runningStartedAtByDirectId: ReadonlyMap<string, number>,
  windowStart: number,
  nowMs: number,
): number {
  if (directParentIds.length === 0 || !hasTable(db, 'sync_actions')) return 0;
  try {
    const directWorkerRows = db
      .prepare(
        `SELECT id FROM actors
         WHERE kind = 'worker' AND id != ?
           AND parent_id IN (SELECT value FROM json_each(?))`,
      )
      .all(RELEASE_CANARY_ACTOR_ID, JSON.stringify(directParentIds)) as Array<{ id: string }>;
    const directWorkerIds = new Set(directWorkerRows.map((r) => r.id));
    if (directWorkerIds.size === 0) return 0;

    const actions = db
      .prepare(
        `SELECT entity_id, ts, payload FROM sync_actions
         WHERE entity_type = 'actor' AND ts >= ? AND ts <= ?
         ORDER BY ts ASC, seq ASC LIMIT 4000`,
      )
      .all(windowStart, nowMs) as Array<{ entity_id: string; ts: number; payload: string }>;

    const stmtPrev = db.prepare(
      `SELECT payload FROM sync_actions
       WHERE entity_type = 'actor' AND entity_id = ? AND ts < ?
       ORDER BY ts DESC, seq DESC LIMIT 1`,
    );

    const openStartByActor = new Map<string, number>();
    const checkedPrior = new Set<string>();
    const intervals: ActiveInterval[] = [];
    for (const act of actions) {
      if (!directWorkerIds.has(act.entity_id)) continue;
      const parsed = parseJsonSafe<{ status?: unknown }>(act.payload);
      const status = typeof parsed?.status === 'string' ? parsed.status : null;
      if (!status) continue;
      const ts = Number(act.ts);
      if (status === 'running') {
        if (!openStartByActor.has(act.entity_id)) openStartByActor.set(act.entity_id, ts);
      } else {
        const started = openStartByActor.get(act.entity_id);
        if (started !== undefined) {
          intervals.push({ actorId: act.entity_id, start: started, end: ts });
          openStartByActor.delete(act.entity_id);
        } else if (!checkedPrior.has(act.entity_id)) {
          checkedPrior.add(act.entity_id);
          const prev = stmtPrev.get(act.entity_id, windowStart) as { payload?: string } | undefined;
          if (parseJsonSafe<{ status?: unknown }>(prev?.payload)?.status === 'running') {
            intervals.push({ actorId: act.entity_id, start: windowStart, end: ts });
          }
        }
      }
    }
    for (const [actorId, start] of openStartByActor.entries()) {
      intervals.push({ actorId, start, end: nowMs });
    }
    for (const [actorId, startedAt] of runningStartedAtByDirectId.entries()) {
      if (!openStartByActor.has(actorId)) {
        intervals.push({ actorId, start: Math.max(windowStart, startedAt), end: nowMs });
      }
    }
    return computePeakConcurrencyFromIntervals(intervals, windowStart, nowMs);
  } catch {
    return 0;
  }
}
