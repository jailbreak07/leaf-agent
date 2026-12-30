import { parseCanonicalCliDriverName } from '../../../platform/src/index.ts';
import { findLatestCompactId } from '../runtime-settings.ts';
import { nonEmpty } from '../harness-turn-helpers.ts';
import type { MessageMetaRecord, ReadOnlyLocalStore } from '../store-ro.ts';

export const RESUME_SESSION_NOT_FOUND_RE = new RegExp(
  [
    /(?:conversation|session|cascade|trajectory|thread)/.source +
      /(?:\s+id)?(?:\s+["'`]?[^"'`\s]+["'`]?)?\s+(?:not\s+found|does\s+not\s+exist|is\s+archived)/.source,
    /no\s+(?:matching\s+)?(?:conversation|session|cascade|trajectory|thread)\s+found/.source,
    /no\s+rollout\s+found(?:\s+for\s+thread(?:\s+id)?)?/.source,
    /(?:unknown|invalid|missing)\s+(?:conversation|session|cascade|trajectory|thread)(?:\s+id)?/.source,
    /(?:could\s+not|cannot|unable\s+to|failed\s+to)/.source +
      /\s+(?:find|load|open|resume)\s+(?:the\s+)?(?:conversation|session|cascade|trajectory|thread)/.source,
    /cannot\s+confirm\s+the\s+saved\s+directory\s+of\s+session\b/.source,
    /\bsession\s+\S+\s+(?:lives\s+in\s+[^\n]+\s+resumes?\s+it\s+only\s+there|belongs\s+to\s+[^\n]+)/.source,
    /failed\s+to\s+rebuild\s+agent/.source,
    /(?<!\d)-32002(?!\d)/.source,
  ].join('|'),
  'i',
);

export const RESUME_SESSION_NOT_FOUND_CODES = new Set([
  'session_not_found',
  'session_resume_unavailable',
]);

export const RESUME_SESSION_NOT_FOUND_REASONS = new Set([
  'archived',
  'not_listed',
  'other_cwd',
  'cwd_unreported',
  'listing_unavailable',
]);

export const SESSION_IN_USE_RE = new RegExp(
  [
    /\bthread\s+\S+\s+already\s+has\s+an?\s+active\s+writer\b/.source,
    /\balready\s+has\s+an?\s+active\s+writer\b/.source,
    /\bSessionUnavailableError\b[^\n]*\bin_use\b/.source,
    /\bsession_in_use\b/.source,
  ].join('|'),
  'i',
);

export function canonicalCliFromName(raw: string | null | undefined): string | null {
  return parseCanonicalCliDriverName(raw);
}

export function inferLegacyContinuationKey(meta: Record<string, unknown> | null | undefined): string | null {
  if (!meta) return null;
  const explicit = nonEmpty(meta.continuationKey);
  if (explicit) return explicit.toLowerCase();
  if (nonEmpty(meta.agySessionId)) return 'agy';
  const del = nonEmpty(meta.delegateProvider);
  if (del) return del.toLowerCase();
  const eng = nonEmpty(meta.engine)?.toLowerCase();
  if (eng?.startsWith('pool:')) return eng.slice(5) || null;
  if (eng?.startsWith('delegate:')) return eng.slice(9).split('/')[0] || null;
  return canonicalCliFromName(nonEmpty(meta.runtimeMode));
}

/** Fail-closed cross-engine continuation check: prevents passing an agy UUID to codex/claude resume. */
export function isContinuationCompatible(
  priorKey: string | null | undefined,
  targetKey: string | null | undefined,
): boolean {
  const target = nonEmpty(targetKey)?.toLowerCase() ?? null;
  if (!target) return true;
  const prior = nonEmpty(priorKey)?.toLowerCase() ?? null;
  if (prior !== null) return prior === target;
  // Un-attributed legacy rows without engine/continuation metadata are only compatible with legacy agy.
  return target === 'agy';
}

// Legacy CLI rows lack workDir. Keep their resume contract until a turn records
// the directory. An explicit null means the actor had no assigned directory.
export function sessionWorkDirMatches(recorded: unknown, expected: string | null | undefined): boolean {
  return expected === undefined || recorded === undefined || recorded === expected;
}

export const RECENT_SESSION_SCAN_LIMIT = 50;
export const RECENT_CONTINUITY_SCAN_LIMIT = 256;
export const SESSION_LOOKUP_KINDS = ['assistant', 'delegate', 'compact', 'error'] as const;
export const CONTINUITY_HISTORY_KINDS = [
  'user', 'assistant', 'delegate', 'note', 'input', 'message', 'say', 'issue_say', 'compact',
] as const;
export const validTs = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function parsePreemptedUnaddressedSeqs(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  if (raw.length === 0) return []; // A failed retry explicitly cleared all earlier obligations.
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (typeof item === 'number' && Number.isFinite(item) && item >= 0) {
      const n = Math.floor(item);
      if (!seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

export function readRecentActorMessagesAsc(
  store: ReadOnlyLocalStore,
  actorId: string,
  limit: number,
  kinds?: readonly string[],
): MessageMetaRecord[] {
  if (typeof store.messages.listRecentByActor === 'function') {
    return store.messages.listRecentByActor(actorId, { limit, ...(kinds ? { kinds } : {}) }).reverse();
  }
  const all = store.messages.listByActor(actorId);
  const filtered = kinds ? all.filter((m) => kinds.includes(m.kind)) : all;
  return filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
}

export { findLatestCompactId };

/**
 * Monotonically increasing compact generation (`compactSeq`) for an actor.
 * Uses an indexed SQL COUNT when `store.db` is available; falls back to scanning `listByActor`.
 */
export function countActorCompacts(store: ReadOnlyLocalStore, actorId: string): number {
  const db = (store as { db?: { prepare?: (sql: string) => { get: (...args: unknown[]) => unknown } } }).db;
  if (db && typeof db.prepare === 'function') {
    try {
      const row = db
        .prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id = ? AND kind = 'compact'`)
        .get(actorId) as { cnt?: unknown } | undefined;
      if (typeof row?.cnt === 'number' && Number.isFinite(row.cnt) && row.cnt >= 0) {
        return Math.floor(row.cnt);
      }
    } catch {
      // Fallback below
    }
  }
  const msgs = store.messages.listByActor(actorId);
  let count = 0;
  for (const m of msgs) {
    if (m?.kind === 'compact') count += 1;
  }
  return count;
}

interface PreCompactSessionCacheEntry {
  compactId: string;
  compactCreatedAt: number;
  compactRowid: number;
  preCompactCount: number;
  preCompactMaxRowid: number;
  dbVersionToken: string | null;
  sessionIds: Set<string>;
}

const PRE_COMPACT_SESSION_CACHE_MAX_ACTORS = 512;
const preCompactSessionCacheByDb = new WeakMap<object, Map<string, PreCompactSessionCacheEntry>>();

type PreparedDbLike = {
  prepare: (sql: string) => {
    get: (...args: unknown[]) => unknown;
    all?: (...args: unknown[]) => unknown[];
  };
};

function readDbVersionToken(db: PreparedDbLike): string | null {
  try {
    const dv = db.prepare(`PRAGMA data_version`).get() as { data_version?: number } | undefined;
    const tc = db.prepare(`SELECT total_changes() AS tc`).get() as { tc?: number } | undefined;
    if (typeof dv?.data_version === 'number' && typeof tc?.tc === 'number') {
      return `${dv.data_version}:${tc.tc}`;
    }
  } catch {
    // Minimal mock DBs may not implement PRAGMA data_version / total_changes()
  }
  return null;
}

function readPreCompactWatermark(
  db: PreparedDbLike,
  actorId: string,
  compactCreatedAt: number,
  compactRowid: number,
): { count: number; maxRowid: number } {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS max_rowid
       FROM messages_meta
       WHERE actor_id = ?
         AND created_at <= ?
         AND (created_at < ? OR rowid < ?)`,
    )
    .get(actorId, compactCreatedAt, compactCreatedAt, compactRowid) as
    | { cnt?: number; max_rowid?: number }
    | undefined;
  return {
    count: typeof row?.cnt === 'number' ? row.cnt : 0,
    maxRowid: typeof row?.max_rowid === 'number' ? row.max_rowid : 0,
  };
}

function collectPreCompactSessionIds(
  db: PreparedDbLike,
  actorId: string,
  upperCreatedAt: number,
  upperRowid: number,
  into: Set<string>,
  lower?: { createdAt: number; rowid: number },
): boolean {
  const sql = lower
    ? `SELECT
         json_extract(meta, '$.agySessionId') AS s1,
         json_extract(meta, '$.externalSessionId') AS s2,
         json_extract(meta, '$.conversationId') AS s3
       FROM messages_meta
       WHERE actor_id = ?
         AND created_at >= ?
         AND created_at <= ?
         AND (created_at > ? OR rowid >= ?)
         AND (created_at < ? OR rowid < ?)
         AND kind != 'compact'
         AND (instr(meta, 'SessionId') > 0 OR instr(meta, 'conversationId') > 0)
         AND json_valid(meta)`
    : `SELECT
         json_extract(meta, '$.agySessionId') AS s1,
         json_extract(meta, '$.externalSessionId') AS s2,
         json_extract(meta, '$.conversationId') AS s3
       FROM messages_meta
       WHERE actor_id = ?
         AND created_at <= ?
         AND (created_at < ? OR rowid < ?)
         AND kind != 'compact'
         AND (instr(meta, 'SessionId') > 0 OR instr(meta, 'conversationId') > 0)
         AND json_valid(meta)`;
  const stmt = db.prepare(sql);
  if (typeof stmt.all !== 'function') return false;
  const rows = (
    lower
      ? stmt.all(
          actorId,
          lower.createdAt,
          upperCreatedAt,
          lower.createdAt,
          lower.rowid,
          upperCreatedAt,
          upperRowid,
        )
      : stmt.all(actorId, upperCreatedAt, upperCreatedAt, upperRowid)
  ) as Array<{ s1?: unknown; s2?: unknown; s3?: unknown }>;
  for (const r of rows) {
    for (const value of [r.s1, r.s2, r.s3]) {
      const sid = nonEmpty(value);
      if (sid) into.add(sid);
    }
  }
  return true;
}

function setPreCompactSessionCacheEntry(
  actorMap: Map<string, PreCompactSessionCacheEntry>,
  actorId: string,
  entry: PreCompactSessionCacheEntry,
): void {
  actorMap.delete(actorId);
  actorMap.set(actorId, entry);
  if (actorMap.size > PRE_COMPACT_SESSION_CACHE_MAX_ACTORS) {
    const oldestKey = actorMap.keys().next().value;
    if (oldestKey !== undefined) actorMap.delete(oldestKey);
  }
}

/**
 * Returns true if `sessionId` was ever recorded on a pre-compact message (before `latestCompactId`)
 * for `actorId`, preventing cross-runner resurrection of a pre-compact CLI session ID after compact.
 *
 * Uses a per-DB deterministic incremental cache validated by `(data_version, total_changes)` and a
 * covering-index watermark on `idx_messages_actor_created` so normal post-compact resume misses
 * avoid repeated full-history `json_extract` scans while preserving 100% RYOW exactness.
 */
export function isPreCompactSessionId(
  store: ReadOnlyLocalStore,
  actorId: string,
  sessionId: string | null | undefined,
  latestCompactId: string,
): boolean {
  const sid = nonEmpty(sessionId);
  if (!sid || !latestCompactId || latestCompactId === 'genesis') return false;
  const db = (store as { db?: PreparedDbLike }).db;
  if (db && typeof db.prepare === 'function') {
    try {
      const cmpRow = db
        .prepare(`SELECT rowid, created_at FROM messages_meta WHERE id = ? AND actor_id = ? LIMIT 1`)
        .get(latestCompactId, actorId) as { rowid?: number; created_at?: number } | undefined;
      if (cmpRow && typeof cmpRow.rowid === 'number' && typeof cmpRow.created_at === 'number') {
        let actorMap = preCompactSessionCacheByDb.get(db);
        if (!actorMap) {
          actorMap = new Map();
          preCompactSessionCacheByDb.set(db, actorMap);
        }
        const dbVersionToken = readDbVersionToken(db);
        const cached = actorMap.get(actorId);

        if (
          cached &&
          cached.compactId === latestCompactId &&
          cached.compactCreatedAt === cmpRow.created_at &&
          cached.compactRowid === cmpRow.rowid
        ) {
          if (dbVersionToken !== null && cached.dbVersionToken === dbVersionToken) {
            setPreCompactSessionCacheEntry(actorMap, actorId, cached);
            return cached.sessionIds.has(sid);
          }
          const wm = readPreCompactWatermark(db, actorId, cmpRow.created_at, cmpRow.rowid);
          if (wm.count === cached.preCompactCount && wm.maxRowid === cached.preCompactMaxRowid) {
            cached.dbVersionToken = dbVersionToken;
            setPreCompactSessionCacheEntry(actorMap, actorId, cached);
            return cached.sessionIds.has(sid);
          }
        } else if (
          cached &&
          (cmpRow.created_at > cached.compactCreatedAt ||
            (cmpRow.created_at === cached.compactCreatedAt && cmpRow.rowid > cached.compactRowid))
        ) {
          const prevWm = readPreCompactWatermark(
            db,
            actorId,
            cached.compactCreatedAt,
            cached.compactRowid,
          );
          if (
            prevWm.count === cached.preCompactCount &&
            prevWm.maxRowid === cached.preCompactMaxRowid &&
            collectPreCompactSessionIds(
              db,
              actorId,
              cmpRow.created_at,
              cmpRow.rowid,
              cached.sessionIds,
              { createdAt: cached.compactCreatedAt, rowid: cached.compactRowid },
            )
          ) {
            const newWm = readPreCompactWatermark(db, actorId, cmpRow.created_at, cmpRow.rowid);
            cached.compactId = latestCompactId;
            cached.compactCreatedAt = cmpRow.created_at;
            cached.compactRowid = cmpRow.rowid;
            cached.preCompactCount = newWm.count;
            cached.preCompactMaxRowid = newWm.maxRowid;
            cached.dbVersionToken = dbVersionToken;
            setPreCompactSessionCacheEntry(actorMap, actorId, cached);
            return cached.sessionIds.has(sid);
          }
        }

        const sessionIds = new Set<string>();
        if (collectPreCompactSessionIds(db, actorId, cmpRow.created_at, cmpRow.rowid, sessionIds)) {
          const wm = readPreCompactWatermark(db, actorId, cmpRow.created_at, cmpRow.rowid);
          setPreCompactSessionCacheEntry(actorMap, actorId, {
            compactId: latestCompactId,
            compactCreatedAt: cmpRow.created_at,
            compactRowid: cmpRow.rowid,
            preCompactCount: wm.count,
            preCompactMaxRowid: wm.maxRowid,
            dbVersionToken,
            sessionIds,
          });
          return sessionIds.has(sid);
        }

        const hit = db
          .prepare(
            `SELECT 1 AS hit FROM messages_meta
             WHERE actor_id = ?
               AND created_at <= ?
               AND (created_at < ? OR rowid < ?)
               AND kind != 'compact'
               AND (instr(meta, 'SessionId') > 0 OR instr(meta, 'conversationId') > 0)
               AND json_valid(meta)
               AND (
                 json_extract(meta, '$.agySessionId') = ?
                 OR json_extract(meta, '$.externalSessionId') = ?
                 OR json_extract(meta, '$.conversationId') = ?
               )
             LIMIT 1`,
          )
          .get(actorId, cmpRow.created_at, cmpRow.created_at, cmpRow.rowid, sid, sid, sid) as
          | { hit?: number }
          | undefined;
        return hit?.hit === 1;
      }
    } catch {
      // Fallback to listByActor scan below
    }
  }
  const msgs = store.messages.listByActor(actorId);
  let compactIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i]?.id === latestCompactId) {
      compactIdx = i;
      break;
    }
  }
  if (compactIdx <= 0) return false;
  for (let i = 0; i < compactIdx; i += 1) {
    const meta = msgs[i]?.meta;
    if (!meta) continue;
    const msgSid =
      nonEmpty(meta.agySessionId) ?? nonEmpty(meta.externalSessionId) ?? nonEmpty(meta.conversationId);
    if (msgSid === sid) return true;
  }
  return false;
}

export function isSessionGenerationStale(
  meta: Record<string, unknown>,
  latestCompactId: string,
  compactSeq: number,
): boolean {
  const stampedBoundary = nonEmpty(meta.sessionCompactBoundary);
  if (stampedBoundary !== null && stampedBoundary !== latestCompactId) return true;
  const rawSeq = meta.sessionCompactSeq;
  if (typeof rawSeq === 'number' && Number.isFinite(rawSeq) && Math.floor(rawSeq) !== compactSeq) return true;
  return false;
}
