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
