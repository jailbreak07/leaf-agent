import type { ActiveDeliverableRow } from './dedup-and-markdown.ts';

/**
 * Projection-layer deduplication helpers for active (`removed_from_source = 0`) deliverables by
 * `(source_kind, source_id, file_path)`.
 *
 * Storage remains source-faithful (one row per `(source, message_id, file_path)` so dropping
 * an issue body link never destroys or hides a comment-referenced deliverable); this read
 * projection collapses duplicate active rows into one canonical card, preferring front-stage
 * `body:*` over `inbox:%`, `'embed'` over `'link'`, earliest `human_exposed_at`, and merging
 * `file_role`, `MAX(at)`, `MAX(from_feed)`, and earliest non-null `human_exposed_at`.
 */
export interface RawActiveDeliverableScanRow {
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

export interface DedupGroupAccum {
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

const FRONT_STAGE_INBOX_PREFIX_RE = /^inbox:/i;

export function compareStrBinary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildActiveDeliverablesScanSql(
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

export function foldScanRowIntoGroups(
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

export function sortDedupGroups(entries: DedupGroupAccum[], asc: boolean): void {
  entries.sort(
    (a, b) =>
      (asc ? a.maxAt - b.maxAt : b.maxAt - a.maxAt) ||
      a.winnerFileN - b.winnerFileN ||
      compareStrBinary(a.winner.source_kind, b.winner.source_kind) ||
      compareStrBinary(a.winner.source_id, b.winner.source_id) ||
      compareStrBinary(a.winner.file_path, b.winner.file_path),
  );
}

export function materializeDedupGroup(g: DedupGroupAccum, usedLegacy: boolean): ActiveDeliverableRow {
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
