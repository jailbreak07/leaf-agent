// Shared SQL expressions, tuple types, and per-connection prepared statement cache
// for diagnostic invariants & friction scans.

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { SHUTDOWN_INTERRUPTION_REASONS } from '../../../scheduler/turn-attempts.ts';

export const META_FETCH_CHUNK_SIZE = 500;
export const FULL_CHUNK_PLACEHOLDERS = Array.from({ length: META_FETCH_CHUNK_SIZE }, () => '?').join(', ');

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

export const INVARIANT_MASK_SQL = `CASE WHEN octet_length(meta) > 2 AND json_valid(meta) = 1 AND json_type(meta) = 'object' THEN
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
  + (CASE WHEN
    (instr(meta, '"toolCallCount"') > 0 OR instr(meta, '"toolCallsCount"') > 0 OR instr(meta, '"toolCalls"') > 0)
    AND COALESCE(
      CASE WHEN json_type(meta, '$.timing.toolCallCount') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.timing.toolCallCount') AS REAL) END,
      CASE WHEN json_type(meta, '$.toolCallCount') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.toolCallCount') AS REAL) END,
      CASE WHEN json_type(meta, '$.toolCallsCount') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.toolCallsCount') AS REAL) END,
      CASE WHEN json_type(meta, '$.toolCalls') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.toolCalls') AS REAL) END,
      CASE WHEN json_type(meta, '$.toolCalls') = 'array' THEN json_array_length(meta, '$.toolCalls') END,
      0
    ) > 0
    AND COALESCE(CASE WHEN json_type(meta, '$.usage.inputTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.usage.inputTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.inputTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.inputTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.usage.outputTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.usage.outputTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.outputTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.outputTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.usage.cacheReadTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.usage.cacheReadTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.cacheReadTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.cacheReadTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.usage.cacheWriteTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.usage.cacheWriteTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.cacheWriteTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.cacheWriteTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.usage.thinkingTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.usage.thinkingTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.thinkingTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.thinkingTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.usage.totalTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.usage.totalTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.totalTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.totalTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.usage.contextTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.usage.contextTokens') AS REAL) END, 0) <= 0
    AND COALESCE(CASE WHEN json_type(meta, '$.contextTokens') IN ('integer', 'real') THEN CAST(json_extract(meta, '$.contextTokens') AS REAL) END, 0) <= 0
    AND COALESCE(json_extract(meta, '$.mock'), 0) != 1
    AND lower(COALESCE(json_extract(meta, '$.driverId'), '')) NOT IN ('mock', 'mock-cli', 'mock-driver')
    AND lower(COALESCE(json_extract(meta, '$.driverId'), '')) NOT LIKE 'mock:%'
    AND lower(COALESCE(json_extract(meta, '$.driverId'), '')) NOT LIKE 'mock/%'
    AND lower(COALESCE(json_extract(meta, '$.continuationKey'), '')) != 'mock'
    AND lower(COALESCE(json_extract(meta, '$.runtimeMode'), '')) NOT IN ('mock', 'mock-cli')
    AND lower(COALESCE(json_extract(meta, '$.delegateProvider'), '')) != 'mock'
    AND lower(COALESCE(json_extract(meta, '$.engine'), '')) NOT IN ('mock', 'pool:mock', 'delegate:mock')
    AND lower(COALESCE(json_extract(meta, '$.engine'), '')) NOT LIKE 'mock:%'
    AND lower(COALESCE(json_extract(meta, '$.engine'), '')) NOT LIKE 'delegate:mock%'
    AND lower(COALESCE(json_extract(meta, '$.model'), '')) != 'mock'
    AND lower(COALESCE(json_extract(meta, '$.model'), '')) NOT LIKE 'mock/%'
  THEN 8 ELSE 0 END)
ELSE 0 END`;

export const FRICTION_MISS_FILTER_SQL =
  `kind IN ('assistant', 'delegate') AND (instr(meta, '"stepFriction"') > 0 OR instr(meta, '"stepsCasSha256"') > 0 OR instr(meta, '"steps"') > 0)`;

export const GLOBAL_SIGNALS_INNER_COLS = `rowid AS rid, actor_id, role, kind, created_at, ${INVARIANT_MASK_SQL} AS mask`;

export const TEMP_MUT_TRACKER_SQL = `
  CREATE TEMP TABLE IF NOT EXISTS __leaf_mm_mut (id INTEGER PRIMARY KEY CHECK (id = 1), gen INTEGER NOT NULL DEFAULT 0, ins_gen INTEGER NOT NULL DEFAULT 0);
  INSERT OR IGNORE INTO temp.__leaf_mm_mut(id, gen, ins_gen) VALUES (1, 0, 0);
  CREATE TEMP TRIGGER IF NOT EXISTS __leaf_mm_au AFTER UPDATE ON main.messages_meta BEGIN UPDATE temp.__leaf_mm_mut SET gen = gen + 1 WHERE id = 1; END;
  CREATE TEMP TRIGGER IF NOT EXISTS __leaf_mm_ad AFTER DELETE ON main.messages_meta BEGIN UPDATE temp.__leaf_mm_mut SET gen = gen + 1 WHERE id = 1; END;
  CREATE TEMP TRIGGER IF NOT EXISTS __leaf_mm_ai AFTER INSERT ON main.messages_meta BEGIN UPDATE temp.__leaf_mm_mut SET ins_gen = ins_gen + 1 WHERE id = 1; END;
`;

export type MessageMetaHeaderTuple = readonly [
  rid: number, id: string, actorId: string, role: string, kind: string, createdAt: number, metaBytes: number,
];

export type InvariantSignalTuple = readonly [
  rid: number, actorId: string, role: string, kind: string, createdAt: number, mask: number,
];

export function isDbInTransaction(db: DatabaseSync): boolean {
  return Boolean((db as { isTransaction?: boolean }).isTransaction);
}

export type ArrayCapableStmt = StatementSync & { setReturnArrays?: (enabled: boolean) => void };

export function prepareTupleStmt(db: DatabaseSync, sql: string): ArrayCapableStmt {
  const stmt = db.prepare(sql) as ArrayCapableStmt;
  if (typeof stmt.setReturnArrays === 'function') stmt.setReturnArrays(true);
  return stmt;
}

export interface CachedDbStmts {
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

export function getDbStmts(db: DatabaseSync): CachedDbStmts {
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

export function readSingleInt(stmt: ArrayCapableStmt, ...args: number[]): number {
  const row = (args.length > 0 ? stmt.get(...args) : stmt.get()) as unknown;
  if (Array.isArray(row)) return Number(row[0] ?? 0);
  return row && typeof row === 'object' ? Number(Object.values(row as Record<string, unknown>)[0] ?? 0) : 0;
}

export function readIntTuple(stmt: ArrayCapableStmt, ...args: number[]): number[] {
  const row = (args.length > 0 ? stmt.get(...args) : stmt.get()) as unknown;
  if (Array.isArray(row)) return row.map((v) => Number(v ?? 0));
  if (row && typeof row === 'object') return Object.values(row as Record<string, unknown>).map((v) => Number(v ?? 0));
  return [];
}

export function mergeUniqueByRid<T extends readonly [number, ...unknown[]]>(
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

export function execHeaderTupleStmt(
  stmt: ArrayCapableStmt,
  args: ReadonlyArray<string | number>,
): MessageMetaHeaderTuple[] {
  if (typeof stmt.setReturnArrays === 'function') return stmt.all(...args) as unknown as MessageMetaHeaderTuple[];
  const rows = stmt.all(...args) as Array<{
    rid: number; id: string; actor_id: string; role: string; kind: string; created_at: number; meta_bytes: number;
  }>;
  return rows.map((r) => [
    Number(r.rid), String(r.id), String(r.actor_id), String(r.role), String(r.kind), Number(r.created_at), Number(r.meta_bytes ?? 0),
  ]);
}

export function execSignalTupleStmt(
  stmt: ArrayCapableStmt,
  args: ReadonlyArray<string | number>,
): InvariantSignalTuple[] {
  if (typeof stmt.setReturnArrays === 'function') return stmt.all(...args) as unknown as InvariantSignalTuple[];
  const rows = stmt.all(...args) as Array<{
    rid: number; actor_id: string; role: string; kind: string; created_at: number; mask: number;
  }>;
  return rows.map((r) => [
    Number(r.rid), String(r.actor_id), String(r.role), String(r.kind), Number(r.created_at), Number(r.mask ?? 0),
  ]);
}
