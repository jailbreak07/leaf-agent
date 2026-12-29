import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  forEachChunk,
  getCachedPreparedStatement,
  getTableIndexes,
  hasTableColumn,
  readDbVersionSnapshot,
} from './db.ts';
import {
  basenameCrossPlatform,
  canonicalizeDeliverablePath,
  checkSecretRelativePath,
  type DeliverablePathNormOptions,
} from './deliverable-links.ts';
import type { ReadOnlyStoreContext } from './watermarks.ts';

export const MARKDOWN_CODE_FENCES_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
export const MARKDOWN_INLINE_CODE_RE = /`([^`\n]*)`/g;

/**
 * Strips fenced code blocks (triple backticks / tildes) and inline backtick code spans
 * so example `![[/path/to/file.html]]` or `![[I42]]` snippets inside instructions/prompts
 * are never indexed or projected as real deliverables or human exposures.
 */
export function stripCodeFromMarkdown(text: string): string {
  if (!text || (!text.includes('`') && !text.includes('~'))) return text;
  return text.replace(MARKDOWN_CODE_FENCES_RE, ' ').replace(MARKDOWN_INLINE_CODE_RE, ' ');
}

export interface ActiveDeliverableRow {
  source_kind: string;
  source_id: string;
  file_n: number;
  file_path: string;
  file_name: string;
  file_format: string;
  file_role: string;
  message_id: string;
  from_actor: string;
  at: number;
  from_feed: number;
  title: string;
  human_exposed_at: number | null;
  removed_from_source: number;
  content_excerpt?: string | null;
}

export interface ActiveDeliverablesQueryOptions {
  sourceKind?: string;
  sourceId?: string;
  order?: 'asc' | 'desc';
  limit?: number;
}

export interface DeliverableDedupCandidate {
  source_kind: string;
  source_id: string;
  file_n: number;
  file_path: string;
  file_role: string;
  message_id: string;
  at: number;
  from_feed: number;
  human_exposed_at?: number | null;
  removed_from_source?: number;
  content_excerpt?: string | null;
  snippet?: string | null;
}

function minPositiveTimestamp(...vals: Array<number | null | undefined>): number | null {
  let best: number | null = null;
  for (const v of vals) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      const n = Math.trunc(v);
      best = best === null ? n : Math.min(best, n);
    }
  }
  return best;
}

function isFrontStageBodyRow(row: Pick<DeliverableDedupCandidate, 'source_kind' | 'message_id'>): boolean {
  return row.source_kind === 'issue' && !row.message_id.startsWith('inbox:');
}

function compareDeliverablePriority(a: DeliverableDedupCandidate, b: DeliverableDedupCandidate): number {
  const aRemoved = Number(a.removed_from_source ?? 0) === 0 ? 0 : 1;
  const bRemoved = Number(b.removed_from_source ?? 0) === 0 ? 0 : 1;
  if (aRemoved !== bRemoved) return aRemoved - bRemoved;

  const aBody = isFrontStageBodyRow(a) ? 0 : 1;
  const bBody = isFrontStageBodyRow(b) ? 0 : 1;
  if (aBody !== bBody) return aBody - bBody;

  const aEmbed = a.file_role === 'embed' ? 0 : 1;
  const bEmbed = b.file_role === 'embed' ? 0 : 1;
  if (aEmbed !== bEmbed) return aEmbed - bEmbed;

  const aExp = minPositiveTimestamp(a.human_exposed_at);
  const bExp = minPositiveTimestamp(b.human_exposed_at);
  if ((aExp !== null) !== (bExp !== null)) return aExp !== null ? -1 : 1;
  if (aExp !== null && bExp !== null && aExp !== bExp) return aExp - bExp;

  return Number(a.file_n ?? 0) - Number(b.file_n ?? 0);
}

/**
 * Projection-layer deduplication of active (`removed_from_source = 0`) deliverables by
 * `(source_kind, source_id, file_path)`.
 *
 * Storage remains source-faithful (one row per `(source, message_id, file_path)` so dropping
 * an issue body link never destroys or hides a comment-referenced deliverable); this read
 * projection collapses duplicate active rows into one canonical card, preferring front-stage
 * `body:*` over `inbox:%`, `'embed'` over `'link'`, earliest `human_exposed_at`, and merging
 * `file_role`, `MAX(at)`, `MAX(from_feed)`, and earliest non-null `human_exposed_at`.
 */
interface RawActiveDeliverableScanRow {
  rowid: number;
  source_kind: string;
  source_id: string;
  file_n: number;
  file_path: string;
  file_name: string;
  file_format: string;
  file_role: string;
  message_id: string;
  from_actor: string;
  at: number;
  from_feed: number;
  title: string;
  human_exposed_at?: number | null;
  removed_from_source?: number;
  content_excerpt?: string | null;
}

interface DedupGroupAccum {
  winner: RawActiveDeliverableScanRow;
  winnerBodyRank: number;
  winnerEmbedRank: number;
  winnerHasExpRank: number;
  winnerExpVal: number;
  winnerFileN: number;
  winnerRowid: number;
  hasEmbed: boolean;
  maxAt: number;
  maxFromFeed: number;
  minPositiveExposedAt: number | null;
}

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
const FRONT_STAGE_INBOX_PREFIX_RE = /^inbox:/i;

function compareStrBinary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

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

function buildActiveDeliverablesScanSql(
  legacy: boolean,
  hasSourceKind: boolean,
  hasSourceId: boolean,
): string {
  const extraCols = legacy
    ? ''
    : `, human_exposed_at, removed_from_source, content_excerpt`;
  const whereParts: string[] = [];
  if (!legacy) whereParts.push('removed_from_source = 0');
  if (hasSourceKind) whereParts.push('source_kind = ?');
  if (hasSourceId) whereParts.push('source_id = ?');
  const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
  return `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title${extraCols}
FROM deliverables
${whereSql}`;
}

export const ACTIVE_DELIVERABLES_TOP_GROUPS_SQL = `SELECT at, source_kind, source_id, file_path
FROM deliverables INDEXED BY idx_deliverables_active_group
WHERE removed_from_source = 0
ORDER BY at DESC`;

export function buildActiveDeliverablesBySourcePairsSql(pairCount: number): string {
  const tuples = Array.from({ length: pairCount }, () => '(?, ?)').join(', ');
  return `SELECT d.rowid, d.source_kind, d.source_id, d.file_n, d.file_path, d.file_name, d.file_format,
                 d.file_role, d.message_id, d.from_actor, d.at, d.from_feed, d.title,
                 d.human_exposed_at, d.removed_from_source, d.content_excerpt
FROM (VALUES ${tuples}) AS p
CROSS JOIN deliverables d ON d.source_kind = p.column1 AND d.source_id = p.column2
WHERE d.removed_from_source = 0`;
}

function foldScanRowIntoGroups(
  groups: Map<string, DedupGroupAccum>,
  r: RawActiveDeliverableScanRow,
  legacy: boolean,
): void {
  const key = `${r.source_kind}\0${r.source_id}\0${r.file_path}`;
  const rowid = Number(r.rowid);
  const fileN = Number(r.file_n);
  const at = Number(r.at);
  const fromFeed = Number(r.from_feed);
  const isEmbed = r.file_role === 'embed';
  const bodyRank = r.source_kind === 'issue' && !FRONT_STAGE_INBOX_PREFIX_RE.test(r.message_id) ? 0 : 1;
  const embedRank = isEmbed ? 0 : 1;
  const rawExp = !legacy && r.human_exposed_at !== null && r.human_exposed_at !== undefined ? Number(r.human_exposed_at) : null;
  const hasExpRank = rawExp !== null ? 0 : 1;
  const expVal = rawExp ?? 0;
  const posExp = rawExp !== null && rawExp > 0 ? rawExp : null;

  const existing = groups.get(key);
  if (!existing) {
    groups.set(key, {
      winner: r,
      winnerBodyRank: bodyRank,
      winnerEmbedRank: embedRank,
      winnerHasExpRank: hasExpRank,
      winnerExpVal: expVal,
      winnerFileN: fileN,
      winnerRowid: rowid,
      hasEmbed: isEmbed,
      maxAt: at,
      maxFromFeed: fromFeed,
      minPositiveExposedAt: posExp,
    });
    return;
  }

  if (isEmbed) existing.hasEmbed = true;
  if (at > existing.maxAt) existing.maxAt = at;
  if (fromFeed > existing.maxFromFeed) existing.maxFromFeed = fromFeed;
  if (posExp !== null && (existing.minPositiveExposedAt === null || posExp < existing.minPositiveExposedAt)) {
    existing.minPositiveExposedAt = posExp;
  }

  const cmp =
    bodyRank - existing.winnerBodyRank ||
    embedRank - existing.winnerEmbedRank ||
    hasExpRank - existing.winnerHasExpRank ||
    expVal - existing.winnerExpVal ||
    fileN - existing.winnerFileN ||
    rowid - existing.winnerRowid;
  if (cmp < 0) {
    existing.winner = r;
    existing.winnerBodyRank = bodyRank;
    existing.winnerEmbedRank = embedRank;
    existing.winnerHasExpRank = hasExpRank;
    existing.winnerExpVal = expVal;
    existing.winnerFileN = fileN;
    existing.winnerRowid = rowid;
  }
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
  entries.sort(
    (a, b) =>
      b.maxAt - a.maxAt ||
      a.winnerFileN - b.winnerFileN ||
      compareStrBinary(a.winner.source_kind, b.winner.source_kind) ||
      compareStrBinary(a.winner.source_id, b.winner.source_id) ||
      compareStrBinary(a.winner.file_path, b.winner.file_path),
  );
  const kept = entries.length > limit ? entries.slice(0, limit) : entries;
  return kept.map((g) => materializeDedupGroup(g, false));
}

function materializeDedupGroup(g: DedupGroupAccum, usedLegacy: boolean): ActiveDeliverableRow {
  const w = g.winner;
  return {
    source_kind: w.source_kind,
    source_id: w.source_id,
    file_n: g.winnerFileN,
    file_path: w.file_path,
    file_name: w.file_name,
    file_format: w.file_format,
    file_role: g.hasEmbed ? 'embed' : w.file_role,
    message_id: w.message_id,
    from_actor: w.from_actor,
    at: g.maxAt,
    from_feed: g.maxFromFeed,
    title: w.title,
    human_exposed_at: usedLegacy ? null : g.minPositiveExposedAt,
    removed_from_source: usedLegacy ? 0 : Number(w.removed_from_source ?? 0),
    content_excerpt: usedLegacy ? null : (w.content_excerpt ?? null),
  };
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
  entries.sort((a, b) =>
    (asc ? a.maxAt - b.maxAt : b.maxAt - a.maxAt) ||
    a.winnerFileN - b.winnerFileN ||
    compareStrBinary(a.winner.source_kind, b.winner.source_kind) ||
    compareStrBinary(a.winner.source_id, b.winner.source_id) ||
    compareStrBinary(a.winner.file_path, b.winner.file_path),
  );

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

/**
 * Deduplicates deliverable rows (e.g. search results) by `(source_kind, source_id, file_path)`
 * while preserving first-seen relevance order. Prefers active rows over soft-retired rows,
 * front-stage `body:*` over `inbox:%`, `'embed'` over `'link'`, and merges earliest
 * `human_exposed_at`, `MAX(at)`, `MAX(from_feed)`, and `'embed'` role onto the winner.
 */
export function dedupeDeliverableRowsBySourcePath<T extends DeliverableDedupCandidate>(
  rows: readonly T[],
): T[] {
  if (rows.length <= 1) return [...rows];
  const groups = new Map<string, T[]>();
  const order: string[] = [];
  for (const row of rows) {
    const key = `${row.source_kind}\0${row.source_id}\0${row.file_path}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
      order.push(key);
    }
    list.push(row);
  }

  const out: T[] = [];
  for (const key of order) {
    const list = groups.get(key)!;
    if (list.length === 1) {
      out.push(list[0]!);
      continue;
    }
    const sorted = [...list].sort(compareDeliverablePriority);
    const winner = sorted[0]!;
    const winnerRemoved = Number(winner.removed_from_source ?? 0);
    const sameTier = sorted.filter((r) => Number(r.removed_from_source ?? 0) === winnerRemoved);
    const mergedRole = sameTier.some((r) => r.file_role === 'embed') ? 'embed' : winner.file_role;
    const mergedAt = Math.max(...sameTier.map((r) => Number(r.at ?? 0)));
    const mergedFromFeed = Math.max(...sameTier.map((r) => Number(r.from_feed ?? 0)));
    const mergedExposedAt = minPositiveTimestamp(...sorted.map((r) => r.human_exposed_at));
    const mergedExcerpt =
      winner.content_excerpt ?? sorted.find((r) => Boolean(r.content_excerpt))?.content_excerpt;
    const mergedSnippet = winner.snippet ?? sorted.find((r) => Boolean(r.snippet))?.snippet;
    out.push({
      ...winner,
      file_role: mergedRole,
      at: mergedAt,
      from_feed: mergedFromFeed,
      ...(winner.human_exposed_at !== undefined || mergedExposedAt !== null
        ? { human_exposed_at: mergedExposedAt }
        : {}),
      ...(mergedExcerpt !== undefined ? { content_excerpt: mergedExcerpt } : {}),
      ...(mergedSnippet !== undefined ? { snippet: mergedSnippet } : {}),
    });
  }
  return out;
}

export interface DeliverableOriginResult {
  target: string;
  /** Active issue references to this exact path, including comment-only origins. */
  issueMessages?: ReadonlyMap<string, string>;
  message?: string;
  from?: string;
  at?: number;
  versions?: number;
  origin?: { message: string; agent: string; project?: string };
}

interface DeliverableOriginRow extends DeliverableDedupCandidate {
  from_actor: string;
  rowid?: number;
}

const ORIGIN_WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const originStmtCache = new WeakMap<DatabaseSync, { stmt: StatementSync }>();

function getOriginQueryStmt(db: DatabaseSync): StatementSync {
  let cached = originStmtCache.get(db);
  if (!cached) {
    const hasRemovedCol = hasTableColumn(db, 'deliverables', 'removed_from_source');
    const hasExposedCol = hasTableColumn(db, 'deliverables', 'human_exposed_at');
    const exposedSelect = hasExposedCol ? 'human_exposed_at' : 'NULL AS human_exposed_at';
    const removedSelect = hasRemovedCol ? 'removed_from_source' : '0 AS removed_from_source';
    const removedWhere = hasRemovedCol ? 'removed_from_source = 0 AND ' : '';
    const stmt = db.prepare(
      `SELECT rowid, source_kind, source_id, file_n, file_path, file_role, message_id, from_actor, at, from_feed,
              ${exposedSelect}, ${removedSelect}
       FROM deliverables
       WHERE ${removedWhere}(file_path IN (?, ?) OR file_name IN (?, ?))`,
    );
    cached = { stmt };
    originStmtCache.set(db, cached);
  }
  return cached.stmt;
}

function findAliasFilenameRewriteCandidates(
  targetBase: string,
  askedBase: string,
  aliases: Readonly<Record<string, string>>,
): { indexed: Array<{ filePath: string; fileName: string }>; needsCaseInsensitiveFallback: boolean } {
  const indexed: Array<{ filePath: string; fileName: string }> = [];
  const seen = new Set<string>();
  let needsCaseInsensitiveFallback = false;
  const targetBaseLower = targetBase.toLowerCase();
  for (const [fromRaw, toRaw] of Object.entries(aliases)) {
    const from = fromRaw.replace(/\\/g, '/').replace(/\/+$/, '');
    const to = toRaw.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!from || !to) continue;
    const fromBase = basenameCrossPlatform(from);
    const toBase = basenameCrossPlatform(to);
    if (!fromBase || !toBase) continue;
    const isWinDrive = ORIGIN_WINDOWS_DRIVE_PATH_RE.test(from);
    const matchesTargetBase = isWinDrive ? toBase.toLowerCase() === targetBaseLower : toBase === targetBase;
    if (!matchesTargetBase) continue;
    if (fromBase === targetBase || fromBase === askedBase) continue;
    const key = `${from}\0${fromBase}`;
    if (!seen.has(key)) {
      seen.add(key);
      indexed.push({ filePath: from, fileName: fromBase });
    }
    if (isWinDrive) needsCaseInsensitiveFallback = true;
  }
  return { indexed, needsCaseInsensitiveFallback };
}

/**
 * Direct stateless origin lookup against the authoritative Kernel-maintained `deliverables` table.
 */
export function queryDeliverableOrigin(
  ctx: ReadOnlyStoreContext,
  askedPath: string,
  opts: { aliases?: Readonly<Record<string, string>>; workFileRoots?: readonly string[] } = {},
): DeliverableOriginResult {
  const normOpts: DeliverablePathNormOptions = { aliases: opts.aliases };
  const target = canonicalizeDeliverablePath(askedPath, normOpts);
  if (!target || checkSecretRelativePath(askedPath) || checkSecretRelativePath(target)) {
    return { target };
  }

  let candidateRows: DeliverableOriginRow[];
  try {
    const targetBase = basenameCrossPlatform(target);
    const askedBase = basenameCrossPlatform(askedPath);
    const stmt = getOriginQueryStmt(ctx.db);
    const rawRows = stmt.all(askedPath, target, targetBase, askedBase) as unknown as DeliverableOriginRow[];
    candidateRows = dedupeDeliverableRowsBySourcePath(rawRows);
    if (candidateRows.length === 0 && opts.aliases && Object.keys(opts.aliases).length > 0) {
      // Only aliases whose `to` basename matches `targetBase` while rewriting `from`'s basename
      // can produce a match not already covered by `file_name IN (targetBase, askedBase)`.
      const aliasCandidates = findAliasFilenameRewriteCandidates(targetBase, askedBase, opts.aliases);
      if (aliasCandidates.indexed.length > 0) {
        const extraRows: DeliverableOriginRow[] = [];
        for (const cand of aliasCandidates.indexed) {
          const rows = stmt.all(cand.filePath, cand.filePath, cand.fileName, cand.fileName) as unknown as DeliverableOriginRow[];
          for (const r of rows) extraRows.push(r);
        }
        if (extraRows.length > 0) {
          candidateRows = dedupeDeliverableRowsBySourcePath(extraRows);
        } else if (aliasCandidates.needsCaseInsensitiveFallback) {
          candidateRows = queryActiveDeliverables(ctx.db, { order: 'asc' });
        }
      }
    }
  } catch {
    return { target };
  }

  if (candidateRows.length === 0) return { target };

  candidateRows.sort(
    (a, b) => Number(a.at) - Number(b.at) || Number(a.file_n) - Number(b.file_n) || Number(a.rowid ?? 0) - Number(b.rowid ?? 0),
  );

  const rootId = ctx.getRootActorId();
  const issueMessages = new Map<string, string>();
  let versions = 0;
  let latest: { message: string; from: string; at: number } | null = null;

  for (const r of candidateRows) {
    if (checkSecretRelativePath(r.file_path)) continue;
    const canonical = canonicalizeDeliverablePath(r.file_path, normOpts);
    if (r.file_path !== askedPath && canonical !== target) continue;
    const from = r.from_actor && r.from_actor !== 'root' ? r.from_actor : rootId;
    const message = r.message_id || `deliverable:${target.split('/').pop() ?? target}`;
    if (r.source_kind === 'issue') issueMessages.set(r.source_id, message);
    const at = Number(r.at);
    const sameOwner = latest !== null && latest.message === message && latest.from === from;
    if (!sameOwner) versions += 1;
    if (!latest || at >= latest.at) {
      latest = { message, from, at };
    }
  }

  if (!latest) return { target };

  const actor = ctx.getActorRow(latest.from);
  const project =
    actor?.project_id ??
    (actor && actor.kind === 'root' ? actor.id : undefined);

  return {
    target,
    ...(issueMessages.size ? { issueMessages } : {}),
    message: latest.message,
    from: latest.from,
    at: latest.at,
    versions,
    origin: {
      message: latest.message,
      agent: latest.from,
      ...(project ? { project } : {}),
    },
  };
}
