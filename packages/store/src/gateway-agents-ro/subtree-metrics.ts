import type { DatabaseSync } from 'node:sqlite';
import {
  forEachChunk,
  getCachedPreparedStatement,
  hasTable,
  readDbVersionSnapshot,
  sqlPlaceholders,
} from '../db.ts';
import type { ActorSubtreeAggregate, SubtreeTargetActor } from './types.ts';

const SUBTREE_ID_CHUNK_SIZE = 400;
const MAX_SUBTREE_EXPAND_NODES = 1000;
const SUBTREE_CACHE_MAX_ENTRIES = 2048;
const FAILED_ACTOR_STATUSES = new Set(['failed', 'error', 'crashed']);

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

export function loadSubtreeAgentMetrics(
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
