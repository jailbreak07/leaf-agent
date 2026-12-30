import type { DatabaseSync } from 'node:sqlite';
import {
  extractNoteTemporalInterval,
  isInvalidatedAtTimestamp,
  type RrfCandidateList,
} from '../../../platform/src/index.ts';
import { getCachedPreparedStatement, sqlPlaceholders } from '../db.ts';
import type { RoFindHit } from '../gateway-search/types.ts';
import { safeParseJsonOrEmpty } from '../record-helpers.ts';

export interface ResolvedTemporalState {
  readonly validAt: number;
  readonly invalidAt: number | null;
  readonly invalidatedAtQueryTime: boolean;
}

interface SearchTemporalRow {
  entity_kind: string;
  entity_id: string;
  valid_at: number;
  invalid_at: number | null;
}

function hitToTemporalKey(hit: RoFindHit): { kind: string; id: string } | null {
  if (hit.kind === 'issue') return { kind: 'issue', id: hit.id };
  if (hit.kind === 'message' && (hit.message_kind === 'note' || hit.message_kind === 'compact')) {
    return { kind: 'note', id: hit.id };
  }
  if (hit.kind === 'deliverable' && hit.file_path) return { kind: 'deliverable', id: hit.file_path };
  if (hit.kind === 'memory') return { kind: 'memory', id: hit.id };
  return null;
}

/**
 * Batch-loads bitemporal `[valid_at, invalid_at)` intervals for candidate hits from
 * `search_temporal` (falling back cleanly to base table metadata on unmigrated RO DBs)
 * and evaluates each hit against `asOfTs` (or `refNowMs` for live queries).
 */
export function loadBitemporalStatesForHits(
  db: DatabaseSync,
  hits: readonly RoFindHit[],
  refNowMs: number,
  asOfTs?: number,
): Map<string, ResolvedTemporalState> {
  const out = new Map<string, ResolvedTemporalState>();
  if (hits.length === 0) return out;

  // Live queries evaluate against current wall-clock time (`Date.now()`) rather than `+Infinity`
  // so future-scheduled `invalid_at` timestamps never prematurely hide currently-valid notes.
  const evalTs = asOfTs !== undefined ? asOfTs : Date.now();
  const idsByKind = new Map<string, Set<string>>();
  for (const hit of hits) {
    const tk = hitToTemporalKey(hit);
    if (!tk) continue;
    let set = idsByKind.get(tk.kind);
    if (!set) {
      set = new Set<string>();
      idsByKind.set(tk.kind, set);
    }
    set.add(tk.id);
  }

  const rawIntervals = new Map<string, { validAt: number; invalidAt: number | null }>();
  let hasTemporalTable = true;
  for (const [kind, idSet] of idsByKind) {
    const ids = [...idSet];
    if (ids.length === 0) continue;
    const ph = sqlPlaceholders(ids.length);
    const stmt = getCachedPreparedStatement(
      db,
      `SELECT entity_kind, entity_id, valid_at, invalid_at
       FROM search_temporal
       WHERE entity_kind = ? AND entity_id IN (${ph})`,
    );
    if (!stmt) {
      hasTemporalTable = false;
      break;
    }
    const rows = stmt.all(kind, ...ids) as unknown as SearchTemporalRow[];
    for (const r of rows) {
      rawIntervals.set(`${r.entity_kind}:${r.entity_id}`, {
        validAt: Number(r.valid_at ?? 0),
        invalidAt: r.invalid_at !== null && r.invalid_at !== undefined ? Number(r.invalid_at) : null,
      });
    }
  }

  // Fallback for notes/issues without search_temporal rows (e.g. unmigrated RO DB)
  const missingNoteIds: string[] = [];
  const missingIssueIds: string[] = [];
  for (const hit of hits) {
    const tk = hitToTemporalKey(hit);
    if (!tk) continue;
    if (rawIntervals.has(`${tk.kind}:${tk.id}`)) continue;
    if (tk.kind === 'note') missingNoteIds.push(tk.id);
    else if (tk.kind === 'issue' && (asOfTs !== undefined || !hasTemporalTable)) missingIssueIds.push(tk.id);
  }

  if (missingNoteIds.length > 0) {
    const uniq = [...new Set(missingNoteIds)];
    const ph = sqlPlaceholders(uniq.length);
    const stmt = getCachedPreparedStatement(
      db,
      `SELECT id, created_at, meta FROM messages_meta WHERE id IN (${ph})`,
    );
    if (stmt) {
      const rows = stmt.all(...uniq) as Array<{ id: string; created_at: number; meta: string }>;
      for (const r of rows) {
        const metaObj = safeParseJsonOrEmpty(r.meta) as Record<string, unknown>;
        const interval = extractNoteTemporalInterval(Number(r.created_at ?? 0), metaObj);
        rawIntervals.set(`note:${r.id}`, {
          validAt: interval.validAt,
          invalidAt: interval.invalidAt,
        });
      }
    }
  }

  if (missingIssueIds.length > 0) {
    const uniq = [...new Set(missingIssueIds)];
    const ph = sqlPlaceholders(uniq.length);
    const stmt = getCachedPreparedStatement(
      db,
      `SELECT id, status, created_at, updated_at FROM issues WHERE id IN (${ph})`,
    );
    if (stmt) {
      const rows = stmt.all(...uniq) as Array<{
        id: string;
        status: string;
        created_at: number;
        updated_at: number;
      }>;
      for (const r of rows) {
        const createdAt = Number(r.created_at ?? 0);
        const updatedAt = Number(r.updated_at ?? createdAt);
        rawIntervals.set(`issue:${r.id}`, {
          validAt: createdAt,
          invalidAt: r.status === 'cancelled' ? updatedAt : null,
        });
      }
    }
  }

  // LKG rollback/roll-forward safety: if a note is currently actively pinned in L0
  // (`systemPin = true`), never let a stale `invalid_at` left behind by an older binary's
  // `note.pin` hide the pinned note from live search.
  const activelyPinnedNoteIds = new Set<string>();
  if (asOfTs === undefined) {
    const invalidatedNoteIds: string[] = [];
    for (const hit of hits) {
      if (hit.kind === 'message' && hit.message_kind === 'note') {
        const interval = rawIntervals.get(`note:${hit.id}`);
        if (interval && interval.invalidAt !== null) {
          invalidatedNoteIds.push(hit.id);
        }
      }
    }
    if (invalidatedNoteIds.length > 0) {
      const uniq = [...new Set(invalidatedNoteIds)];
      const ph = sqlPlaceholders(uniq.length);
      const pinStmt = getCachedPreparedStatement(
        db,
        `SELECT id FROM messages_meta
         WHERE id IN (${ph})
           AND kind = 'note'
           AND json_valid(meta) = 1
           AND json_extract(meta, '$.systemPin') = 1`,
      );
      if (pinStmt) {
        const rows = pinStmt.all(...uniq) as Array<{ id: string }>;
        for (const r of rows) activelyPinnedNoteIds.add(r.id);
      }
    }
  }

  for (const hit of hits) {
    const hitKey = `${hit.kind}:${hit.id}`;
    const tk = hitToTemporalKey(hit);
    const interval = tk ? rawIntervals.get(`${tk.kind}:${tk.id}`) : undefined;
    if (interval) {
      // Defensive self-heal:
      // 1. If a note is currently actively pinned in L0 during a live query, ignore stale `invalid_at`.
      // 2. If an issue is cancelled in the authoritative `issues` table while a stale
      //    `search_temporal` row still has `invalid_at = null`, synthesize the invalidation
      //    timestamp from `updated_at` so cancelled issues are never left unpenalized.
      let effectiveInvalidAt = interval.invalidAt;
      if (
        asOfTs === undefined &&
        hit.kind === 'message' &&
        hit.message_kind === 'note' &&
        activelyPinnedNoteIds.has(hit.id)
      ) {
        effectiveInvalidAt = null;
      } else if (hit.kind === 'issue' && hit.status === 'cancelled' && interval.invalidAt === null) {
        effectiveInvalidAt = hit.updated_at || hit.at || interval.validAt;
      }
      const effectiveInterval =
        effectiveInvalidAt === interval.invalidAt
          ? interval
          : { validAt: interval.validAt, invalidAt: effectiveInvalidAt };
      out.set(hitKey, {
        validAt: effectiveInterval.validAt,
        invalidAt: effectiveInterval.invalidAt,
        invalidatedAtQueryTime: isInvalidatedAtTimestamp(effectiveInterval, evalTs),
      });
    } else {
      const fallbackTs = hit.at || hit.updated_at || 0;
      const fallbackInvalid =
        hit.kind === 'issue' && hit.status === 'cancelled' ? fallbackTs : null;
      out.set(hitKey, {
        validAt: fallbackTs,
        invalidAt: fallbackInvalid,
        invalidatedAtQueryTime:
          fallbackInvalid !== null && fallbackInvalid <= evalTs,
      });
    }
  }

  return out;
}

/**
 * Filters candidate lists to exclude entities whose `valid_at > asOfTs` BEFORE graph expansion,
 * preventing future entities from acting as graph seeds and leaking 1-hop neighbors into `--as-of`.
 */
export function filterCandidateListsForAsOf(
  db: DatabaseSync,
  lists: readonly RrfCandidateList<RoFindHit>[],
  asOfTs: number,
): RrfCandidateList<RoFindHit>[] {
  const allHits: RoFindHit[] = [];
  for (const list of lists) {
    for (const item of list.items) allHits.push(item);
  }
  if (allHits.length === 0) return [...lists];
  const states = loadBitemporalStatesForHits(db, allHits, asOfTs, asOfTs);
  const filtered: RrfCandidateList<RoFindHit>[] = [];
  for (const list of lists) {
    const kept = list.items.filter((item) => {
      const st = states.get(`${item.kind}:${item.id}`);
      return !st || st.validAt <= asOfTs;
    });
    if (kept.length > 0) {
      filtered.push({ ...list, items: kept });
    }
  }
  return filtered;
}
