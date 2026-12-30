import type { DatabaseSync } from 'node:sqlite';
import {
  forEachChunk,
  getCachedPreparedStatement,
  getTableIndexes,
  hasTableColumn,
  readDbVersionSnapshot,
} from '../db.ts';
import type { ActiveDeliverableRow, ActiveDeliverablesQueryOptions } from './dedup-and-markdown.ts';
import {
  ACTIVE_DELIVERABLES_TOP_GROUPS_SQL,
  buildActiveDeliverablesBySourcePairsSql,
  buildActiveDeliverablesScanSql,
  foldScanRowIntoGroups,
  materializeDedupGroup,
  sortDedupGroups,
  type DedupGroupAccum,
  type RawActiveDeliverableScanRow,
} from './active-fold.ts';

interface ActiveDeliverablesDbCache {
  dv: number;
  sv: number;
  tc: number;
  hasRemovedFromSource: boolean | null;
  hasActiveGroupIdx: boolean | null;
  fullAllDesc: ActiveDeliverableRow[] | null;
  results: Map<string, ActiveDeliverableRow[]>;
}

const MAX_CACHED_DELIVERABLE_QUERIES = 16;
const TOP_K_COVERING_EARLY_STOP_MAX_LIMIT = 250;
const activeDeliverablesCacheByDb = new WeakMap<DatabaseSync, ActiveDeliverablesDbCache>();

function getOrInitDeliverablesDbCache(db: DatabaseSync, sv: number): ActiveDeliverablesDbCache {
  let state = activeDeliverablesCacheByDb.get(db);
  if (!state) {
    state = {
      dv: -1,
      sv: -1,
      tc: -1,
      hasRemovedFromSource: null,
      hasActiveGroupIdx: null,
      fullAllDesc: null,
      results: new Map(),
    };
    activeDeliverablesCacheByDb.set(db, state);
  }
  if (state.sv !== sv) {
    state.hasRemovedFromSource = null;
    state.hasActiveGroupIdx = null;
    state.fullAllDesc = null;
    state.results.clear();
  }
  return state;
}

function cloneDeliverableRows(rows: readonly ActiveDeliverableRow[], limit = 0): ActiveDeliverableRow[] {
  const end = limit > 0 && limit < rows.length ? limit : rows.length;
  const out = new Array<ActiveDeliverableRow>(end);
  for (let i = 0; i < end; i += 1) {
    out[i] = { ...rows[i]! };
  }
  return out;
}

function queryTopDescDeliverableGroups(
  db: DatabaseSync,
  limit: number,
): ActiveDeliverableRow[] {
  const topStmt =
    getCachedPreparedStatement(db, ACTIVE_DELIVERABLES_TOP_GROUPS_SQL) ??
    db.prepare(ACTIVE_DELIVERABLES_TOP_GROUPS_SQL);
  const seenGroups = new Set<string>();
  const pairParams: string[] = [];
  const seenPairs = new Set<string>();
  let cutoffAt: number | null = null;

  for (const raw of topStmt.iterate()) {
    const r = raw as unknown as {
      at: number;
      source_kind: string;
      source_id: string;
      file_path: string;
    };
    const rowAt = Number(r.at);
    if (cutoffAt !== null && rowAt < cutoffAt) {
      break;
    }
    const gKey = `${r.source_kind}\0${r.source_id}\0${r.file_path}`;
    if (!seenGroups.has(gKey)) {
      seenGroups.add(gKey);
      const pKey = `${r.source_kind}\0${r.source_id}`;
      if (!seenPairs.has(pKey)) {
        seenPairs.add(pKey);
        pairParams.push(r.source_kind, r.source_id);
      }
      if (seenGroups.size === limit) {
        cutoffAt = rowAt;
      }
    }
  }

  if (seenGroups.size === 0) return [];

  const groups = new Map<string, DedupGroupAccum>();
  const totalPairs = pairParams.length / 2;
  const pairIndices = Array.from({ length: totalPairs }, (_, idx) => idx);
  forEachChunk(pairIndices, 250, (chunk) => {
    const sql = buildActiveDeliverablesBySourcePairsSql(chunk.length);
    const stmt = getCachedPreparedStatement(db, sql) ?? db.prepare(sql);
    const chunkParams: string[] = [];
    for (const idx of chunk) {
      chunkParams.push(pairParams[idx * 2]!, pairParams[idx * 2 + 1]!);
    }
    const rows = stmt.all(...chunkParams) as unknown as RawActiveDeliverableScanRow[];
    for (const r of rows) {
      const gKey = `${r.source_kind}\0${r.source_id}\0${r.file_path}`;
      if (seenGroups.has(gKey)) {
        foldScanRowIntoGroups(groups, r, false);
      }
    }
  });

  const entries = [...groups.values()];
  sortDedupGroups(entries, false);
  const kept = entries.length > limit ? entries.slice(0, limit) : entries;
  return kept.map((g) => materializeDedupGroup(g, false));
}

export function queryActiveDeliverables(
  db: DatabaseSync,
  opts: ActiveDeliverablesQueryOptions = {},
): ActiveDeliverableRow[] {
  const asc = opts.order === 'asc';
  const hasSourceKind = Boolean(opts.sourceKind);
  const hasSourceId = Boolean(opts.sourceId);
  const hasLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0;
  const limit = hasLimit ? Math.trunc(opts.limit!) : 0;

  const inTx = Boolean((db as unknown as { isTransaction?: boolean }).isTransaction);
  const snap = !inTx ? readDbVersionSnapshot(db) : null;
  const cacheKey = `${asc ? 'A' : 'D'}|${opts.sourceKind ?? ''}|${opts.sourceId ?? ''}|${limit}`;
  const state = getOrInitDeliverablesDbCache(db, snap?.schemaVersion ?? -1);

  if (
    snap &&
    state.dv === snap.dataVersion &&
    state.sv === snap.schemaVersion &&
    state.tc === snap.totalChanges
  ) {
    const hit = state.results.get(cacheKey);
    if (hit) return cloneDeliverableRows(hit);
    if (!asc && !hasSourceKind && !hasSourceId && state.fullAllDesc) {
      return cloneDeliverableRows(state.fullAllDesc, limit);
    }
  } else if (snap) {
    state.fullAllDesc = null;
    state.results.clear();
  }

  if (state.hasRemovedFromSource === null) {
    state.hasRemovedFromSource = hasTableColumn(db, 'deliverables', 'removed_from_source');
  }
  const legacy = !state.hasRemovedFromSource;
  if (!legacy && state.hasActiveGroupIdx === null) {
    state.hasActiveGroupIdx = getTableIndexes(db, 'deliverables').has('idx_deliverables_active_group');
  }

  if (
    !legacy &&
    state.hasActiveGroupIdx &&
    !asc &&
    !hasSourceKind &&
    !hasSourceId &&
    hasLimit &&
    limit <= TOP_K_COVERING_EARLY_STOP_MAX_LIMIT
  ) {
    try {
      const topOut = queryTopDescDeliverableGroups(db, limit);
      if (snap) {
        state.dv = snap.dataVersion;
        state.sv = snap.schemaVersion;
        state.tc = snap.totalChanges;
        if (state.results.size >= MAX_CACHED_DELIVERABLE_QUERIES) {
          const oldest = state.results.keys().next().value;
          if (oldest !== undefined) state.results.delete(oldest);
        }
        state.results.set(cacheKey, cloneDeliverableRows(topOut));
      }
      return topOut;
    } catch {
      state.hasActiveGroupIdx = false;
    }
  }

  const params: string[] = [];
  if (hasSourceKind) params.push(opts.sourceKind!);
  if (hasSourceId) params.push(opts.sourceId!);

  let scanRows: RawActiveDeliverableScanRow[];
  let usedLegacy = legacy;
  if (!legacy) {
    try {
      const sql = buildActiveDeliverablesScanSql(false, hasSourceKind, hasSourceId);
      const stmt = getCachedPreparedStatement(db, sql) ?? db.prepare(sql);
      scanRows = stmt.all(...params) as unknown as RawActiveDeliverableScanRow[];
    } catch {
      state.hasRemovedFromSource = false;
      usedLegacy = true;
      const legacySql = buildActiveDeliverablesScanSql(true, hasSourceKind, hasSourceId);
      const stmt = getCachedPreparedStatement(db, legacySql) ?? db.prepare(legacySql);
      scanRows = stmt.all(...params) as unknown as RawActiveDeliverableScanRow[];
    }
  } else {
    const legacySql = buildActiveDeliverablesScanSql(true, hasSourceKind, hasSourceId);
    const stmt = getCachedPreparedStatement(db, legacySql) ?? db.prepare(legacySql);
    scanRows = stmt.all(...params) as unknown as RawActiveDeliverableScanRow[];
  }

  const groups = new Map<string, DedupGroupAccum>();
  for (const r of scanRows) {
    foldScanRowIntoGroups(groups, r, usedLegacy);
  }

  const entries = [...groups.values()];
  sortDedupGroups(entries, asc);

  const fullMaterialized =
    !asc && !hasSourceKind && !hasSourceId && snap
      ? entries.map((g) => materializeDedupGroup(g, usedLegacy))
      : null;
  const out = fullMaterialized
    ? cloneDeliverableRows(fullMaterialized, limit)
    : (hasLimit && entries.length > limit ? entries.slice(0, limit) : entries).map((g) =>
        materializeDedupGroup(g, usedLegacy),
      );
  if (snap) {
    state.dv = snap.dataVersion;
    state.sv = snap.schemaVersion;
    state.tc = snap.totalChanges;
    if (fullMaterialized) {
      state.fullAllDesc = fullMaterialized;
    }
    if (state.results.size >= MAX_CACHED_DELIVERABLE_QUERIES) {
      const oldest = state.results.keys().next().value;
      if (oldest !== undefined) state.results.delete(oldest);
    }
    state.results.set(cacheKey, cloneDeliverableRows(out));
  }
  return out;
}
