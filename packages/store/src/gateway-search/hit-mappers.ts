import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  makeSnippet,
  redactSecrets,
  type RrfCandidateList,
} from '../../../platform/src/index.ts';
import { forEachChunk, getCachedPreparedStatement, sqlPlaceholders } from '../db.ts';
import {
  buildDeliverableSnippet,
  buildDeliverableSnippetAsync,
  excerptMatchesQuery,
} from '../deliverable-snippet.ts';
import {
  extractFeedText,
  firstLineTitle,
  safeParseJsonOrEmpty,
  type RawIssueProjectionRow,
} from '../record-helpers.ts';
import type { RgFileHit } from '../rg-search.ts';
import { FEED_HIST_WHERE, FEED_INBOX_WHERE, INBOX_SEQ_BASE, type ReadOnlyStoreContext } from '../watermarks.ts';
import { DELIV_COLS, ISSUE_COLS } from './sql-and-statements.ts';
import type {
  DeferSnippetFn,
  RawDeliverableSearchRow,
  RawInboxSearchRow,
  RawMessageSearchRow,
  RoFindHit,
} from './types.ts';

export function extractMessageDisplayText(row: RawMessageSearchRow): string {
  const meta = safeParseJsonOrEmpty(row.meta) as Record<string, unknown>;
  const content =
    typeof meta.content === 'string' && meta.content.trim().length > 0
      ? meta.content
      : typeof meta.text === 'string' && meta.text.trim().length > 0
        ? meta.text
        : '';
  if (content && (!row.summary || content.length > row.summary.length)) {
    return content;
  }
  return row.summary || content;
}

/**
 * Evaluates whether a `messages_meta` note row belongs to `--scope memories` (active or
 * historical `systemPin` decision/memory notes) under live, `--include-invalidated`, or `--as-of`.
 */
export function isSystemPinMemoryNoteRow(
  row: { kind: string; created_at: number; meta: string },
  opts: { asOfTs?: number; includeInvalidated?: boolean },
  nowMs = Date.now(),
): boolean {
  if (row.kind !== 'note') return false;
  const meta = safeParseJsonOrEmpty(row.meta) as Record<string, unknown>;
  const isPinned = meta.systemPin === true || meta.systemPin === 1;
  const isExplicitlyUnpinned = meta.systemPin === false || meta.systemPin === 0;
  const rawUnpinnedAt =
    typeof meta.unpinnedAt === 'number' && Number.isFinite(meta.unpinnedAt) && meta.unpinnedAt > 0
      ? Math.trunc(meta.unpinnedAt)
      : null;
  const wasEverPinned = isPinned || (isExplicitlyUnpinned && rawUnpinnedAt !== null);
  if (!wasEverPinned) return false;

  const rawValidAt =
    typeof meta.validAt === 'number' && Number.isFinite(meta.validAt) && meta.validAt > 0
      ? Math.trunc(meta.validAt)
      : null;
  const rawPinnedAt =
    typeof meta.pinnedAt === 'number' && Number.isFinite(meta.pinnedAt) && meta.pinnedAt > 0
      ? Math.trunc(meta.pinnedAt)
      : null;
  const createdAt = Math.max(0, Math.trunc(Number(row.created_at) || 0));
  const validAt =
    rawValidAt ?? (rawPinnedAt !== null ? Math.min(createdAt || rawPinnedAt, rawPinnedAt) : createdAt);

  const rawInvalidAt =
    typeof meta.invalidAt === 'number' && Number.isFinite(meta.invalidAt) && meta.invalidAt > 0
      ? Math.trunc(meta.invalidAt)
      : typeof meta.supersededAt === 'number' &&
          Number.isFinite(meta.supersededAt) &&
          meta.supersededAt > 0
        ? Math.trunc(meta.supersededAt)
        : null;
  const effectiveEndAt =
    rawUnpinnedAt !== null && rawInvalidAt !== null
      ? Math.min(rawUnpinnedAt, rawInvalidAt)
      : (rawUnpinnedAt ?? (isPinned ? null : rawInvalidAt));

  if (opts.asOfTs !== undefined) {
    if (validAt > opts.asOfTs) return false;
    if (opts.includeInvalidated) return true;
    return effectiveEndAt === null || effectiveEndAt > opts.asOfTs;
  }

  if (opts.includeInvalidated) return true;
  return isPinned && (effectiveEndAt === null || effectiveEndAt > nowMs);
}

export function createDeferredSnippet(
  snippetSources?: Map<string, string>,
  overwrite = false,
): DeferSnippetFn {
  return (kind, id, rawText) => {
    if (snippetSources) {
      const key = `${kind}:${id}`;
      if (overwrite || !snippetSources.has(key)) snippetSources.set(key, rawText);
    }
    return '';
  };
}

export function mapInboxSearchHit(
  ib: RawInboxSearchRow,
  rootId: string,
  deferSnippet: DeferSnippetFn,
  precomputedText?: string,
): RoFindHit {
  const text = precomputedText ?? (extractFeedText(safeParseJsonOrEmpty(ib.payload)) || '');
  const id = `inbox:${ib.seq}`;
  const label = ib.ref_id ? `${ib.kind} ${ib.ref_id}` : ib.kind;
  return {
    kind: 'inbox',
    id,
    name: id,
    title: firstLineTitle(text, 80) || label,
    snippet: deferSnippet('inbox', id, text || label),
    message_kind: ib.kind,
    sender_id: ib.sender_id,
    target_actor_id: ib.target_actor_id,
    ref_id: ib.ref_id,
    from: ib.sender_id || rootId,
    at: Number(ib.created_at),
    updated_at: Number(ib.created_at),
  };
}

export function mapIssueSearchHit(
  r: RawIssueProjectionRow,
  rootId: string,
  deferSnippet: DeferSnippetFn,
): RoFindHit {
  return {
    kind: 'issue',
    id: r.id,
    name: r.id,
    num: Number(r.num),
    title: r.title,
    snippet: deferSnippet('issue', r.id, r.body || r.title),
    status: r.status,
    priority: Number(r.priority),
    from: rootId,
    at: Number(r.updated_at),
    updated_at: Number(r.updated_at),
  };
}

export function mapMessageSearchHit(
  m: RawMessageSearchRow,
  rootId: string,
  deferSnippet: DeferSnippetFn,
): RoFindHit {
  const displayText = extractMessageDisplayText(m);
  const cliMeta = m.kind === 'cli_history' ? (safeParseJsonOrEmpty(m.meta) as Record<string, unknown>) : null;
  const cliSource = typeof cliMeta?.source === 'string' && cliMeta.source.trim() ? cliMeta.source.trim() : undefined;
  const cliProjectPath =
    typeof cliMeta?.projectPath === 'string' && cliMeta.projectPath.trim() ? cliMeta.projectPath.trim() : undefined;
  return {
    kind: 'message',
    id: m.id,
    name: m.id,
    title: firstLineTitle(displayText, 80) || m.id,
    snippet: deferSnippet('message', m.id, displayText),
    message_kind: m.kind,
    ...(cliSource ? { source_kind: cliSource } : {}),
    ...(cliProjectPath ? { source_id: cliProjectPath } : {}),
    actor_id: m.actor_id,
    from: m.kind === 'cli_history' ? (cliSource || 'cli_history') : m.actor_id || rootId,
    at: Number(m.created_at),
    updated_at: Number(m.created_at),
  };
}

export function mapDeliverableSearchHit(
  d: RawDeliverableSearchRow,
  rootId: string,
  deferSnippet: DeferSnippetFn,
): RoFindHit {
  const delivId = `${d.source_kind}:${d.source_id}:${d.file_n}`;
  return {
    kind: 'deliverable',
    id: delivId,
    name: d.file_name,
    title: d.title || d.file_name,
    snippet: deferSnippet('deliverable', delivId, d.title || d.file_path),
    file_path: d.file_path,
    file_name: d.file_name,
    file_format: d.file_format,
    file_role: d.file_role,
    source_kind: d.source_kind,
    source_id: d.source_id,
    message_id: d.message_id,
    from: d.from_actor || rootId,
    at: Number(d.at),
    updated_at: Number(d.at),
  };
}

// Page hits are already deduplicated by path, but a path may have several
// revisions or belong to more than one issue. Resolve the original tuple
// and preference order for every key in a single statement.
export function loadDeliverableExcerpts<T extends Pick<RoFindHit, 'source_kind' | 'source_id' | 'file_path'>>(
  db: DatabaseSync,
  items: readonly T[],
): Map<T, string | null> {
  const excerpts = new Map<T, string | null>();
  if (!items.length) return excerpts;
  const sql = (order: string) => `SELECT k.key AS idx, (
    SELECT d.content_excerpt FROM deliverables d
    WHERE d.source_kind = json_extract(k.value, '$[0]')
      AND d.source_id = json_extract(k.value, '$[1]')
      AND d.file_path = json_extract(k.value, '$[2]')
    ${order} LIMIT 1
  ) AS content_excerpt FROM json_each(?) k`;
  const stmt = getCachedPreparedStatement(db, sql('ORDER BY d.removed_from_source, (d.content_excerpt IS NULL), d.rowid'))
    ?? getCachedPreparedStatement(db, sql(''));
  if (!stmt) return excerpts;
  try {
    const keys = items.map(item => [item.source_kind, item.source_id, item.file_path]);
    for (const row of stmt.iterate(JSON.stringify(keys))) {
      excerpts.set(items[Number(row.idx)]!, row.content_excerpt as string | null);
    }
  } catch {
    // Excerpts are optional on older schemas.
  }
  return excerpts;
}

export function loadIssueCloseSummaries(db: DatabaseSync, page: readonly RoFindHit[]): Map<string, string> {
  const out = new Map<string, string>();
  const ids = page.filter(h => h.kind === 'issue' && (h.status === 'done' || h.status === 'cancelled')).map(h => h.id);
  if (ids.length === 0) return out;
  const stmt = getCachedPreparedStatement(db,
    `SELECT ids.value AS id, (
       SELECT summary FROM issue_close_events
       WHERE issue_id = ids.value AND summary != ''
       ORDER BY created_at DESC, id DESC LIMIT 1
     ) AS summary FROM json_each(?) ids`,
  );
  if (!stmt) return out;
  try {
    for (const row of stmt.iterate(JSON.stringify(ids))) {
      if (typeof row.summary === 'string' && row.summary.trim()) out.set(String(row.id), row.summary.trim());
    }
  } catch {
    // A missing optional summary never hides a matching issue.
  }
  return out;
}

// Graph and semantic expansion can add inbox rows outside the lexical SQL.
// Resolve feed identities in batches before fusion, retaining normal navigation
// for branch conversations and non-feed records such as notes.
export function projectConsoleSearchLists(
  ctx: ReadOnlyStoreContext,
  lists: readonly RrfCandidateList<RoFindHit>[],
): RrfCandidateList<RoFindHit>[] {
  const seqs = new Set<number>(), ids = new Set<string>();
  for (const { items } of lists) {
    for (const hit of items) {
      if (hit.kind === 'inbox') seqs.add(Number(hit.id.slice(6)));
      if (hit.kind === 'message' && hit.message_kind !== 'note' && hit.message_kind !== 'compact') ids.add(hit.id);
    }
  }
  const rootId = ctx.getRootActorId();
  const inbox = new Map<string, Partial<RoFindHit>>();
  const history = new Map<string, Partial<RoFindHit>>();
  forEachChunk([...seqs], 500, (chunk) => {
    const rows = ctx.db.prepare(
      `SELECT seq, target_actor_id, COALESCE(ref_id, CASE WHEN json_valid(payload) THEN json_extract(payload, '$.about') END) AS about
       FROM inbox WHERE seq IN (${sqlPlaceholders(chunk.length)}) AND ${FEED_INBOX_WHERE}`,
    ).all(...chunk);
    for (const row of rows) {
      const ref = typeof row.about === 'string' && row.about.trim();
      const main = row.target_actor_id === 'user' || row.target_actor_id === 'root' || row.target_actor_id === rootId;
      inbox.set(`inbox:${row.seq}`, ref ? { ref_id: ref } : main ? { feed_seq: INBOX_SEQ_BASE + Number(row.seq) } : {});
    }
  });
  forEachChunk([...ids], 500, (chunk) => {
    const rows = ctx.db.prepare(
      `SELECT id, rowid, CASE WHEN json_valid(meta) THEN json_extract(meta, '$.about') END AS about
       FROM messages_meta WHERE id IN (${sqlPlaceholders(chunk.length)}) AND ${FEED_HIST_WHERE}`,
    ).all(...chunk);
    for (const row of rows) {
      const ref = typeof row.about === 'string' && row.about.trim();
      history.set(String(row.id), ref ? { ref_id: ref } : { feed_seq: Number(row.rowid) });
    }
  });
  return lists.map(list => ({
    ...list,
    items: list.items.flatMap((hit): RoFindHit[] => {
      const projection = hit.kind === 'inbox' ? inbox.get(hit.id) : hit.kind === 'message' ? history.get(hit.id) : undefined;
      if (hit.kind === 'inbox' && !projection) return [];
      return [projection ? { ...hit, ...projection } : hit];
    }),
  }));
}

// A comment can be the only hit for its issue on this page. Keep its own
// title and anchor intact, and fetch the issue labels in one bounded query.
export function attachConsoleIssueTitles(db: DatabaseSync, hits: RoFindHit[]): void {
  const ids = new Set<string>();
  for (const hit of hits) {
    if (hit.ref_id && /^I\d+$/.test(hit.ref_id)) ids.add(hit.ref_id);
  }
  if (!ids.size) return;
  const stmt = getCachedPreparedStatement(
    db, `SELECT id, title FROM issues WHERE id IN (${sqlPlaceholders(ids.size)})`,
  );
  if (!stmt) return;
  const rows = stmt.all(...ids) as Array<{ id: string; title: string }>;
  const titles = new Map(rows.map(row => [row.id, row.title]));
  for (const hit of hits) {
    const title = hit.ref_id && titles.get(hit.ref_id);
    if (title) hit.issue_title = title;
  }
}

export function hydrateIssueSearchHits(
  db: DatabaseSync,
  issueIds: readonly string[],
  rootId: string,
  deferSnippet: DeferSnippetFn,
  out: Map<string, RoFindHit>,
  asOfTs?: number,
): void {
  if (issueIds.length === 0) return;
  const stmt = getCachedPreparedStatement(
    db,
    `SELECT ${ISSUE_COLS}, created_at FROM issues WHERE id IN (${sqlPlaceholders(issueIds.length)})`,
  );
  if (!stmt) return;
  const rows = stmt.all(...issueIds) as unknown as Array<RawIssueProjectionRow & { created_at: number }>;
  for (const r of rows) {
    if (asOfTs !== undefined && Number(r.created_at ?? 0) > asOfTs) continue;
    out.set(`issue:${r.id}`, mapIssueSearchHit(r, rootId, deferSnippet));
  }
}

export function hydrateDeliverableSearchHits(
  db: DatabaseSync,
  filePaths: readonly string[],
  rootId: string,
  deferSnippet: DeferSnippetFn,
  out: Map<string, RoFindHit>,
  opts: { asOfTs?: number; includeInvalidated?: boolean },
): void {
  if (filePaths.length === 0) return;
  const ph = sqlPlaceholders(filePaths.length);
  const includeRemoved = Boolean(opts.includeInvalidated || opts.asOfTs !== undefined);
  const stmt =
    (!includeRemoved
      ? getCachedPreparedStatement(
          db,
          `SELECT ${DELIV_COLS} FROM deliverables WHERE file_path IN (${ph}) AND removed_from_source = 0 ORDER BY rowid ASC`,
        )
      : null) ??
    getCachedPreparedStatement(
      db,
      `SELECT ${DELIV_COLS} FROM deliverables WHERE file_path IN (${ph}) ORDER BY rowid ASC`,
    );
  if (!stmt) return;
  const rows = stmt.all(...filePaths) as unknown as RawDeliverableSearchRow[];
  const seenPaths = new Set<string>();
  for (const d of rows) {
    if (seenPaths.has(d.file_path)) continue;
    if (opts.asOfTs !== undefined && Number(d.at ?? 0) > opts.asOfTs) continue;
    seenPaths.add(d.file_path);
    out.set(`deliverable:${d.file_path}`, mapDeliverableSearchHit(d, rootId, deferSnippet));
  }
}

export function htmlReport(hit: RoFindHit): boolean {
  return (hit.kind === 'docs' || hit.kind === 'deliverable') && /\.html?$/i.test(hit.file_path ?? '');
}

// CLI indexing intentionally includes literals from data scripts. Console
// results must be locatable in the reader, including for old flattened FTS
// excerpts and raw rg matches. Never fall back to either for an HTML snippet.
export function consoleHtmlSnippet(body: string | null, query: string): string | null {
  const safeBody = body ? redactSecrets(body) : body;
  return safeBody && excerptMatchesQuery(safeBody, query) ? makeSnippet(safeBody, query) : null;
}

export function makeRedactedSnippet(text: string, query: string): string {
  if (!text) return '';
  if (text.length <= 2048 || text.includes('-----BEGIN')) {
    return makeSnippet(redactSecrets(text), query);
  }
  const padded = makeSnippet(text, query, 512);
  const hadPrefix = padded.startsWith('…');
  const hadSuffix = padded.endsWith('…');
  const inner = padded.slice(hadPrefix ? 1 : 0, hadSuffix ? -1 : undefined);
  const clipped = makeSnippet(redactSecrets(inner), query);
  const prefix = hadPrefix && !clipped.startsWith('…') ? '…' : '';
  const suffix = hadSuffix && !clipped.endsWith('…') ? '…' : '';
  return `${prefix}${clipped}${suffix}`;
}

export function mapRgHitsToFindHits(rgHits: readonly RgFileHit[], rootId: string): RoFindHit[] {
  return rgHits.map((h) => ({
    kind: 'docs',
    id: `${h.filePath}:${h.lineNumber}`,
    name: h.fileName,
    title: redactSecrets(h.title || path.basename(h.filePath)),
    snippet: redactSecrets(h.snippet),
    file_path: h.filePath,
    file_name: h.fileName,
    file_format: h.fileFormat,
    line_number: h.lineNumber,
    from: rootId,
    at: h.mtimeMs,
    updated_at: h.mtimeMs,
  }));
}

export function resolveDeliverableBodySnippet(
  item: RoFindHit,
  trimmedQuery: string,
  excerpt: string | null | undefined,
  deliverableRoots?: readonly string[],
): string | null {
  if (excerpt === undefined || !item.file_path) return null;
  try {
    const snippet = buildDeliverableSnippet(
      excerpt,
      item.file_path,
      trimmedQuery,
      '',
      deliverableRoots !== undefined ? { workspaceRoots: deliverableRoots } : undefined,
    );
    if (snippet) return snippet;
  } catch {
    // ignore on older schemas
  }
  return null;
}

export async function resolveDeliverableBodySnippetAsync(
  item: RoFindHit,
  trimmedQuery: string,
  excerpt: string | null | undefined,
  deliverableRoots?: readonly string[],
  signal?: AbortSignal,
  prefetchedDiskBody?: string | null,
): Promise<string | null> {
  if (signal?.aborted) return null;
  if (excerpt === undefined || !item.file_path) return null;
  try {
    const snippet = await buildDeliverableSnippetAsync(
      excerpt,
      item.file_path,
      trimmedQuery,
      '',
      {
        ...(deliverableRoots !== undefined ? { workspaceRoots: deliverableRoots } : {}),
        ...(signal ? { signal } : {}),
        ...(prefetchedDiskBody !== undefined ? { prefetchedDiskBody } : {}),
      },
    );
    if (snippet) return snippet;
  } catch {
    // ignore on older schemas
  }
  return null;
}
