import type { DatabaseSync } from 'node:sqlite';
import { forEachChunk } from '../db.ts';
import {
  MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS,
  POST_COMPACT_EXCLUDED_KINDS_SQL,
  SQL_VALUES_CHUNK_SIZE,
  type BatchedLatestCompactBoundary,
  type ExactViewEntryProbe,
  type ParsedPostCompactCandidate,
  type RawPostCompactCandidateRow,
  type ViewEntryProbePair,
} from './types.ts';

const ASCII_WS_TRIM_RE = /^[ \t\r\n]+|[ \t\r\n]+$/g;

const META_PREFILTER_M_SQL = `(
  instr(m.meta, 'contextTokens') > 0
  OR instr(m.meta, 'contextWindowTokens') > 0
  OR instr(m.meta, 'essionId') > 0
  OR instr(m.meta, 'conversationId') > 0
  OR instr(m.meta, '\\u') > 0
)`;

const META_PREFILTER_M2_SQL = `(
  instr(m2.meta, 'contextTokens') > 0
  OR instr(m2.meta, 'contextWindowTokens') > 0
  OR instr(m2.meta, 'essionId') > 0
  OR instr(m2.meta, 'conversationId') > 0
  OR instr(m2.meta, '\\u') > 0
)`;

export function queryExactViewEntries(
  db: DatabaseSync,
  pairs: readonly ViewEntryProbePair[],
  active: boolean,
): Map<string, Map<string, ExactViewEntryProbe>> {
  const out = new Map<string, Map<string, ExactViewEntryProbe>>();
  if (pairs.length === 0) return out;

  const deduped: ViewEntryProbePair[] = [];
  const seen = new Set<string>();
  for (const pair of pairs) {
    if (!pair.actorId || !pair.entryId) continue;
    const key = `${pair.actorId}\u0000${pair.entryId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(pair);
  }

  const activeSql = active ? 'active = 1' : 'active = 0';
  const tableSql = active ? 'view_entries INDEXED BY idx_view_entries_active_entry' : 'view_entries';
  forEachChunk(deduped, SQL_VALUES_CHUNK_SIZE, (chunk) => {
    const pairSql = chunk.map(() => '(entry_id = ? AND actor_id = ?)').join(' OR ');
    const params: string[] = [];
    for (const pair of chunk) params.push(pair.entryId, pair.actorId);
    const sql = `SELECT actor_id, entry_id, MAX(position) AS position, MAX(token_count) AS token_count
                 FROM ${tableSql}
                 WHERE ${activeSql} AND (${pairSql})
                 GROUP BY actor_id, entry_id`;
    let rows: unknown[];
    try {
      rows = db.prepare(sql).all(...params) as unknown[];
    } catch {
      // Minimal/legacy databases may not have the partial active-entry index yet.
      try {
        rows = db
          .prepare(
            `SELECT actor_id, entry_id, MAX(position) AS position, MAX(token_count) AS token_count
             FROM view_entries
             WHERE ${activeSql} AND (${pairSql})
             GROUP BY actor_id, entry_id`,
          )
          .all(...params) as unknown[];
      } catch {
        return;
      }
    }
    for (const raw of rows) {
      const row = raw as {
        actor_id?: unknown;
        entry_id?: unknown;
        position?: unknown;
        token_count?: unknown;
      };
      if (typeof row.actor_id !== 'string' || typeof row.entry_id !== 'string') continue;
      let byEntry = out.get(row.actor_id);
      if (!byEntry) {
        byEntry = new Map<string, ExactViewEntryProbe>();
        out.set(row.actor_id, byEntry);
      }
      byEntry.set(row.entry_id, {
        actorId: row.actor_id,
        entryId: row.entry_id,
        position: Number.isFinite(Number(row.position)) ? Number(row.position) : null,
        tokenCount: Number.isFinite(Number(row.token_count)) ? Number(row.token_count) : null,
      });
    }
  });
  return out;
}

function isSqlTruthyJsonFlag(value: unknown): boolean {
  return value === true || value === 1 || value === 'true';
}

function extractCliSessionIdFromParsedMeta(meta: Record<string, unknown>): string | null {
  for (const key of ['agySessionId', 'externalSessionId', 'conversationId'] as const) {
    const raw = meta[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.replace(ASCII_WS_TRIM_RE, '');
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

export function extractExtSessionIdFromParsedMeta(meta: Record<string, unknown>): string | null {
  const cliSid = extractCliSessionIdFromParsedMeta(meta);
  if (cliSid !== null) return cliSid;
  const raw = meta.sessionId;
  if (typeof raw === 'string') return raw.length > 0 ? raw : null;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  return null;
}

function extractPositiveIntFromJsonValue(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : null;
}

export function parsePostCompactCandidateRow(
  row: RawPostCompactCandidateRow,
  latestCompact: BatchedLatestCompactBoundary | undefined,
  compactCount: number,
): ParsedPostCompactCandidate | null {
  if (typeof row.meta !== 'string' || row.meta.length === 0) return null;
  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(row.meta);
  } catch {
    return null;
  }
  if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
    return null;
  }
  const meta = parsedUnknown as Record<string, unknown>;
  if (
    isSqlTruthyJsonFlag(meta.compactedInTurn) ||
    isSqlTruthyJsonFlag(meta.compactConflict) ||
    isSqlTruthyJsonFlag(meta.staleContextConflict) ||
    isSqlTruthyJsonFlag(meta.failed) ||
    isSqlTruthyJsonFlag(meta.timedOut)
  ) {
    return null;
  }
  if (meta.turnRetry !== undefined && meta.turnRetry !== null) return null;
  if (meta.accountFatal !== undefined && meta.accountFatal !== null) return null;

  const cliSid = extractCliSessionIdFromParsedMeta(meta);
  if (isSqlTruthyJsonFlag(meta.aborted)) {
    if ((row.kind !== 'assistant' && row.kind !== 'delegate') || cliSid === null) {
      return null;
    }
  }

  if (latestCompact) {
    if (row.seq <= latestCompact.seq || row.created_at < latestCompact.created_at) {
      return null;
    }
    const compactBoundaryId =
      typeof meta.compactBoundaryId === 'string'
        ? meta.compactBoundaryId
        : typeof meta.compactBoundaryId === 'number' || typeof meta.compactBoundaryId === 'boolean'
          ? String(meta.compactBoundaryId)
          : '';
    if (compactBoundaryId === latestCompact.id) return null;
  }

  let ctxTokens = extractPositiveIntFromJsonValue(meta.contextTokens);
  if (ctxTokens === null && meta.usage && typeof meta.usage === 'object' && !Array.isArray(meta.usage)) {
    ctxTokens = extractPositiveIntFromJsonValue((meta.usage as Record<string, unknown>).contextTokens);
  }
  const modelWindowTokens = extractPositiveIntFromJsonValue(meta.contextWindowTokens);
  const extSid = extractExtSessionIdFromParsedMeta(meta);
  if (ctxTokens === null && modelWindowTokens === null && extSid === null) {
    return null;
  }

  const rawSid = extSid ? extSid.trim() || null : null;
  if (rawSid) {
    const boundary = typeof meta.sessionCompactBoundary === 'string' ? meta.sessionCompactBoundary.trim() : '';
    if (boundary && boundary !== (latestCompact?.id ?? 'genesis')) return null;
    if (typeof meta.sessionCompactSeq === 'number' && Math.floor(meta.sessionCompactSeq) !== compactCount) {
      return null;
    }
  }

  const rawTurnId =
    typeof row.turn_id === 'string' && row.turn_id.length > 0
      ? row.turn_id
      : typeof meta.turnId === 'string' && meta.turnId.length > 0
        ? meta.turnId
        : null;
  const turnId = rawTurnId ? rawTurnId.trim() || null : null;

  return {
    id: row.id,
    turnId,
    createdAt: Number(row.created_at),
    ctxTokens,
    modelWindowTokens,
    sid: rawSid,
  };
}

function normalizeRawCandidateRow(r: RawPostCompactCandidateRow): RawPostCompactCandidateRow {
  return {
    actor_id: r.actor_id,
    id: r.id,
    seq: Number(r.seq),
    turn_id: r.turn_id ?? null,
    created_at: Number(r.created_at),
    kind: r.kind,
    meta: r.meta ?? null,
  };
}

export function queryTop1UncompactedRows(
  db: DatabaseSync,
  uncompactedIds: readonly string[],
): Map<string, RawPostCompactCandidateRow> {
  const out = new Map<string, RawPostCompactCandidateRow>();
  forEachChunk(uncompactedIds, SQL_VALUES_CHUNK_SIZE, (chunk) => {
    const valuesSql = chunk.map(() => '(?)').join(', ');
    const rows = db
      .prepare(
        `SELECT m.actor_id, m.id, m.rowid AS seq, m.turn_id, m.created_at, m.kind, m.meta
         FROM (VALUES ${valuesSql}) AS a
         JOIN messages_meta m ON m.rowid = (
           SELECT m2.rowid
           FROM messages_meta m2
           WHERE m2.actor_id = a.column1
             AND m2.role = 'assistant'
             AND m2.kind NOT IN (${POST_COMPACT_EXCLUDED_KINDS_SQL})
             AND ${META_PREFILTER_M2_SQL}
           ORDER BY m2.created_at DESC, m2.rowid DESC
           LIMIT 1
         )`,
      )
      .all(...chunk) as unknown as RawPostCompactCandidateRow[];
    for (const r of rows) {
      out.set(r.actor_id, normalizeRawCandidateRow(r));
    }
  });
  return out;
}

export function queryTop1ModelWindowRows(
  db: DatabaseSync,
  actorIds: readonly string[],
): Map<string, RawPostCompactCandidateRow> {
  const out = new Map<string, RawPostCompactCandidateRow>();
  forEachChunk(actorIds, SQL_VALUES_CHUNK_SIZE, (chunk) => {
    const valuesSql = chunk.map(() => '(?)').join(', ');
    const rows = db
      .prepare(
        `SELECT m.actor_id, m.id, m.rowid AS seq, m.turn_id, m.created_at, m.kind, m.meta
         FROM (VALUES ${valuesSql}) AS a
         JOIN messages_meta m ON m.rowid = (
           SELECT m2.rowid
           FROM messages_meta m2
           WHERE m2.actor_id = a.column1
             AND m2.role = 'assistant'
             AND m2.kind NOT IN (${POST_COMPACT_EXCLUDED_KINDS_SQL})
             AND (instr(m2.meta, 'contextWindowTokens') > 0 OR instr(m2.meta, '\\u') > 0)
           ORDER BY m2.created_at DESC, m2.rowid DESC
           LIMIT 1
         )`,
      )
      .all(...chunk) as unknown as RawPostCompactCandidateRow[];
    for (const r of rows) {
      out.set(r.actor_id, normalizeRawCandidateRow(r));
    }
  });
  return out;
}

export function queryFallbackCompactedRows(
  db: DatabaseSync,
  actorIds: readonly string[],
  latestCompactByActor: ReadonlyMap<string, BatchedLatestCompactBoundary>,
  onRow: (row: RawPostCompactCandidateRow) => void,
): void {
  forEachChunk(actorIds, SQL_VALUES_CHUNK_SIZE, (chunk) => {
    const params: Array<string | number> = [];
    const branches = chunk
      .map((actorId, branchIndex) => {
        const c = latestCompactByActor.get(actorId)!;
        params.push(actorId, c.seq, c.created_at);
        return `SELECT * FROM (
                  SELECT m.actor_id, m.id, m.rowid AS seq, m.turn_id, m.created_at, m.kind, m.meta
                  FROM messages_meta m
                  WHERE m.actor_id = ? AND m.rowid > ? AND m.created_at >= ?
                    AND +m.role = 'assistant'
                    AND m.kind NOT IN (${POST_COMPACT_EXCLUDED_KINDS_SQL})
                    AND ${META_PREFILTER_M_SQL}
                  ORDER BY m.created_at DESC, m.rowid DESC
                  LIMIT ${MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS}
                ) AS bounded_${branchIndex}`;
      })
      .join(' UNION ALL ');
    const rows = db.prepare(branches).all(...params) as unknown as RawPostCompactCandidateRow[];
    for (const r of rows) onRow(normalizeRawCandidateRow(r));
  });
}

export function queryFallbackUncompactedRows(
  db: DatabaseSync,
  actorIds: readonly string[],
  onRow: (row: RawPostCompactCandidateRow) => void,
): void {
  forEachChunk(actorIds, SQL_VALUES_CHUNK_SIZE, (chunk) => {
    const params: string[] = [];
    const branches = chunk
      .map((actorId, branchIndex) => {
        params.push(actorId);
        return `SELECT * FROM (
                  SELECT m.actor_id, m.id, m.rowid AS seq, m.turn_id, m.created_at, m.kind, m.meta
                  FROM messages_meta m
                  WHERE m.actor_id = ?
                    AND m.role = 'assistant'
                    AND m.kind NOT IN (${POST_COMPACT_EXCLUDED_KINDS_SQL})
                    AND ${META_PREFILTER_M_SQL}
                  ORDER BY m.created_at DESC, m.rowid DESC
                  LIMIT ${MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS}
                ) AS bounded_${branchIndex}`;
      })
      .join(' UNION ALL ');
    const rows = db.prepare(branches).all(...params) as unknown as RawPostCompactCandidateRow[];
    for (const r of rows) onRow(normalizeRawCandidateRow(r));
  });
}

export function queryPreCompactSessionIds(
  db: DatabaseSync,
  actorsNeedingPreCompactSids: readonly string[],
  latestCompactByActor: ReadonlyMap<string, BatchedLatestCompactBoundary>,
): Map<string, Set<string>> {
  const preCompactSidsByActor = new Map<string, Set<string>>();
  if (actorsNeedingPreCompactSids.length === 0) return preCompactSidsByActor;
  try {
    forEachChunk(actorsNeedingPreCompactSids, SQL_VALUES_CHUNK_SIZE, (chunk) => {
      const valuesSql = chunk.map(() => '(?, ?)').join(', ');
      const params: Array<string | number> = [];
      for (const actorId of chunk) {
        params.push(actorId, latestCompactByActor.get(actorId)!.seq);
      }
      const rows = db
        .prepare(
          `SELECT pre.actor_id, pre.meta
           FROM (VALUES ${valuesSql}) AS c
           JOIN messages_meta pre ON pre.actor_id = CAST(c.column1 AS TEXT)
           WHERE +pre.rowid < CAST(c.column2 AS INTEGER)
             AND (
               instr(pre.meta, 'essionId') > 0
               OR instr(pre.meta, 'conversationId') > 0
               OR instr(pre.meta, '\\u') > 0
             )`,
        )
        .all(...params) as Array<{ actor_id: string; meta: string | null }>;
      for (const r of rows) {
        if (typeof r.meta !== 'string' || r.meta.length === 0) continue;
        let parsedUnknown: unknown;
        try {
          parsedUnknown = JSON.parse(r.meta);
        } catch {
          continue;
        }
        if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) continue;
        const sid = extractExtSessionIdFromParsedMeta(parsedUnknown as Record<string, unknown>);
        if (!sid) continue;
        let set = preCompactSidsByActor.get(r.actor_id);
        if (!set) {
          set = new Set<string>();
          preCompactSidsByActor.set(r.actor_id, set);
        }
        set.add(sid);
      }
    });
  } catch {
    // ignore if older schema
  }
  return preCompactSidsByActor;
}
